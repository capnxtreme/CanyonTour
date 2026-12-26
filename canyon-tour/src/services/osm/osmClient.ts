import { Coordinates } from '../../types';
import {
  buildRotatedCorridorPolygon,
  corridorCacheKey,
  CorridorPolygon,
} from './corridorPolygon';
import {
  clearOsmCorridorIdbCache,
  extractLocalElements,
  findCoveringOsmRegion,
  mergeOsmElements,
  OsmCacheData,
  osmTileBBox,
  partitionArterialsIntoTiles,
  readOsmCorridorCache,
  readOsmLocalCache,
  readOsmTiles,
  tilesCoveringBBox,
  tilesCoveringRing,
  writeOsmCorridorCacheWithBBox,
  writeOsmLocalCache,
  writeOsmTiles,
} from './osmCache';

interface OsmData {
  elements: any[];
}

/**
 * Arterials + links queried across the scenic corridor.
 * `unclassified` is intentionally omitted here — rural one-lane lanes would
 * dominate a 70+ km-wide corridor — and re-added only near start/end.
 */
const ARTERIAL_HIGHWAY_REGEX =
  '^(motorway|trunk|primary|secondary|tertiary|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$';

/** Endpoint connectors: suburban cul-de-sacs + unnamed rural feeders. */
const LOCAL_HIGHWAY_REGEX = '^(residential|unclassified)$';

const SURFACE_EXCLUDE =
  'unpaved|gravel|fine_gravel|dirt|sand|ground|mud|earth|compacted|pebblestone|grass|wood|rock|clay|cobblestone';

/** Residential / unclassified only near trip endpoints (meters). */
export const RESIDENTIAL_AROUND_METERS = 2500;

/**
 * Public Overpass mirrors. Hedged requests start #1 immediately and race
 * later mirrors if headers are slow or the attempt fails fast.
 * Prefer mirrors that typically hold a full planet extract; some public
 * hosts answer 200 with an empty database.
 */
export const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
] as const;

/**
 * Per-attempt AbortController budget (ms). Kept above the Overpass server
 * `[timeout:]` so a slow download of an in-flight response is not aborted
 * mid-body on hotel/travel wifi.
 */
export const OVERPASS_ATTEMPT_TIMEOUT_MS = 60_000;

/**
 * Hedge delay (ms): if mirror N has not returned valid response headers
 * (or failed fast), launch mirror N+1 in parallel.
 */
export const OVERPASS_HEDGE_DELAY_MS = 7_000;

/** Server-side Overpass query budget (seconds). */
const SERVER_TIMEOUT_SECONDS = 45;

const MAX_MEMORY_CACHE_ENTRIES = 12;

type CacheEntry = { data: OsmData; fetchedAt: number };

const pavedFilters = `["surface"!~"${SURFACE_EXCLUDE}"]\n     ["tracktype"!~"."]`;

function localAroundClause(coords: Coordinates): string {
  return `way["highway"~"${LOCAL_HIGHWAY_REGEX}"]
     ${pavedFilters}
     (around:${RESIDENTIAL_AROUND_METERS},${coords.lat},${coords.lon});`;
}

function arterialPolyClause(corridor: CorridorPolygon): string {
  return `way["highway"~"${ARTERIAL_HIGHWAY_REGEX}"]
     ${pavedFilters}
     (${corridor.overpassPolyFilter});`;
}

function arterialBBoxClause(bbox: {
  south: number;
  west: number;
  north: number;
  east: number;
}): string {
  // Overpass bbox filter: (south,west,north,east)
  return `way["highway"~"${ARTERIAL_HIGHWAY_REGEX}"]
     ${pavedFilters}
     (${bbox.south},${bbox.west},${bbox.north},${bbox.east});`;
}

function arterialAroundClause(center: Coordinates, radiusMeters: number): string {
  return `way["highway"~"${ARTERIAL_HIGHWAY_REGEX}"]
     ${pavedFilters}
     (around:${Math.round(radiusMeters)},${center.lat},${center.lon});`;
}

/**
 * Border-control / customs features inside the discovery radius.
 * Queried in the same Overpass round-trip (after skel geometry) so node tags
 * survive `out skel qt` overwrites and the discovery graph can sever true
 * international crossings without an extra network hop.
 */
function borderControlAroundClause(center: Coordinates, radiusMeters: number): string {
  const around = `(around:${Math.round(radiusMeters)},${center.lat},${center.lon})`;
  return `node["barrier"="border_control"]${around};
  node["amenity"="customs"]${around};
  way["barrier"="border_control"]${around};
  way["border_type"="nation"]${around};`;
}

/**
 * Lean regional Overpass query for meetup-only discovery cold starts:
 * arterials within `radiusKm` of Start + local residential/unclassified near
 * Start + international border-control features (same round-trip). Same
 * highway filter as corridor routing (no wide unclassified bloat).
 */
export function buildDiscoveryAroundOverpassQuery(
  center: Coordinates,
  radiusKm: number
): string {
  const radiusMeters = Math.max(1_000, Math.round(radiusKm * 1000));
  return `[out:json][timeout:${SERVER_TIMEOUT_SECONDS}];
(
  ${arterialAroundClause(center, radiusMeters)}
  ${localAroundClause(center)}
);
out body;
>;
out skel qt;
(
  ${borderControlAroundClause(center, radiusMeters)}
);
out body;`;
}

/**
 * Builds a scenic-corridor Overpass query:
 * - arterials inside a rotated corridor polygon along start→end
 * - residential + unclassified only within RESIDENTIAL_AROUND_METERS of start/end
 * - slim `out body; >; out skel qt;` geometry (keeps way tags + node lat/lon)
 */
export function buildScenicOverpassQuery(
  startCoords: Coordinates,
  endCoords: Coordinates,
  corridor = buildRotatedCorridorPolygon(startCoords, endCoords)
): string {
  // Fetch paved arterials in the rotated corridor by OSM metadata only (no
  // street names). Include motorway/trunk so the travel-time ("fastest")
  // graph can see real freeways; scenic profiles price them out of the
  // chosen canyon drive.
  // Residential + unclassified are intentionally omitted from the corridor —
  // urban cul-de-sacs and narrow rural lanes otherwise dominate a 30–50+ MB
  // payload — and re-added only near start/end so suburban / rural addresses
  // still connect to the graph.
  return `[out:json][timeout:${SERVER_TIMEOUT_SECONDS}];
(
  ${arterialPolyClause(corridor)}
  ${localAroundClause(startCoords)}
  ${localAroundClause(endCoords)}
);
out body;
>;
out skel qt;`;
}

/**
 * Builds a partial Overpass query for missing regional tiles and/or endpoint
 * local buffers. Used when the reusable tile cache can satisfy most of a
 * corridor and only the gaps need a network fetch.
 *
 * Cold starts pass every corridor tile as "missing" so each 0.5° tile is a
 * complete bbox extract (safe to reuse across nearby Start→End searches).
 */
export function buildPartialOverpassQuery(options: {
  missingTileKeys: string[];
  fetchLocalStart: boolean;
  fetchLocalEnd: boolean;
  startCoords: Coordinates;
  endCoords: Coordinates;
}): string | null {
  const clauses: string[] = [];

  for (const key of options.missingTileKeys) {
    const bbox = osmTileBBox(key);
    if (!bbox) continue;
    clauses.push(arterialBBoxClause(bbox));
  }
  if (options.fetchLocalStart) clauses.push(localAroundClause(options.startCoords));
  if (options.fetchLocalEnd) clauses.push(localAroundClause(options.endCoords));

  if (clauses.length === 0) return null;

  return `[out:json][timeout:${SERVER_TIMEOUT_SECONDS}];
(
  ${clauses.join('\n  ')}
);
out body;
>;
out skel qt;`;
}

const roadDataCache = new Map<string, CacheEntry>();

/** Clears the in-memory Overpass response cache (tests + live benchmarks). */
export function clearOsmRoadCache(): void {
  roadDataCache.clear();
}

/** Clears in-memory + IndexedDB corridor / tile / local caches. */
export async function clearAllOsmCaches(): Promise<void> {
  clearOsmRoadCache();
  await clearOsmCorridorIdbCache();
}

function rememberMemoryCache(key: string, data: OsmData): void {
  if (roadDataCache.size >= MAX_MEMORY_CACHE_ENTRIES) {
    const oldest = roadDataCache.keys().next().value;
    if (oldest !== undefined) roadDataCache.delete(oldest);
  }
  roadDataCache.set(key, { data, fetchedAt: Date.now() });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

function isValidOsmPayload(data: OsmData | null | undefined): data is OsmData {
  return !!data && Array.isArray(data.elements) && data.elements.length > 0;
}

type HedgeAttemptResult =
  | { ok: true; data: OsmData; endpoint: string; elapsedMs: number }
  | { ok: false; endpoint: string; reason: string };

/**
 * Runs a single Overpass mirror attempt. Resolves when headers arrive and the
 * JSON body parses; the caller decides whether to hedge / abort siblings.
 */
async function attemptOverpassMirror(
  endpoint: string,
  body: string,
  signal: AbortSignal
): Promise<HedgeAttemptResult> {
  const started = Date.now();
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      body,
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': 'CanyonTour/1.0 (scenic route planner)',
      },
      signal,
    });

    if (signal.aborted) {
      return { ok: false, endpoint, reason: 'aborted' };
    }

    if (isRetryableStatus(response.status) || !response.ok) {
      return { ok: false, endpoint, reason: `HTTP ${response.status}` };
    }

    const data = (await response.json()) as OsmData;
    if (signal.aborted) {
      return { ok: false, endpoint, reason: 'aborted' };
    }

    const elementCount = data.elements?.length || 0;
    // Some mirrors return HTTP 200 with an empty / stub planet extract.
    if (elementCount === 0) {
      return { ok: false, endpoint, reason: '0 elements' };
    }

    return {
      ok: true,
      data,
      endpoint,
      elapsedMs: Date.now() - started,
    };
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    const message = error instanceof Error ? error.message : String(error);
    if (name === 'AbortError' || signal.aborted) {
      return { ok: false, endpoint, reason: 'aborted' };
    }
    return { ok: false, endpoint, reason: message };
  }
}

/**
 * Hedged multi-mirror Overpass fetch:
 * - Launch mirror #1 immediately.
 * - If it fails fast OR has not returned valid response headers within
 *   OVERPASS_HEDGE_DELAY_MS, launch the next mirror in parallel.
 * - First mirror to yield non-empty Overpass JSON wins; siblings are aborted.
 * - Each attempt still has OVERPASS_ATTEMPT_TIMEOUT_MS so a slow body download
 *   after valid headers is not killed by the hedge timer.
 */
export async function executeHedgedOverpassQuery(
  query: string,
  options?: {
    endpoints?: readonly string[];
    hedgeDelayMs?: number;
    attemptTimeoutMs?: number;
  }
): Promise<OsmData | null> {
  const endpoints = options?.endpoints ?? OVERPASS_ENDPOINTS;
  const hedgeDelayMs = options?.hedgeDelayMs ?? OVERPASS_HEDGE_DELAY_MS;
  const attemptTimeoutMs = options?.attemptTimeoutMs ?? OVERPASS_ATTEMPT_TIMEOUT_MS;
  const body = `data=${encodeURIComponent(query)}`;

  if (endpoints.length === 0) return null;

  return new Promise(resolve => {
    const controllers: AbortController[] = [];
    const launched = new Set<number>();
    const finished = new Set<number>();
    const hedgeTimers = new Map<number, ReturnType<typeof setTimeout>>();
    let settled = false;

    const clearHedgeTimers = () => {
      for (const timer of hedgeTimers.values()) clearTimeout(timer);
      hedgeTimers.clear();
    };

    const finish = (data: OsmData | null) => {
      if (settled) return;
      settled = true;
      clearHedgeTimers();
      for (const controller of controllers) {
        try {
          controller.abort();
        } catch {
          /* ignore */
        }
      }
      resolve(data);
    };

    const maybeExhausted = () => {
      if (settled) return;
      if (finished.size >= launched.size && launched.size >= endpoints.length) {
        console.log('  - Failed to get response from all Overpass mirrors');
        finish(null);
      }
    };

    const launch = (index: number) => {
      if (settled || index < 0 || index >= endpoints.length || launched.has(index)) {
        return;
      }
      launched.add(index);
      const endpoint = endpoints[index];
      const controller = new AbortController();
      controllers[index] = controller;
      const timeoutId = setTimeout(() => controller.abort(), attemptTimeoutMs);

      // Schedule the next hedge in case headers never arrive.
      if (index + 1 < endpoints.length) {
        const hedgeTimer = setTimeout(() => {
          if (settled || finished.has(index)) return;
          console.log(
            `  - Overpass ${endpoint} still waiting for headers after ${hedgeDelayMs}ms; ` +
              `hedging with mirror ${index + 2}/${endpoints.length}...`
          );
          launch(index + 1);
        }, hedgeDelayMs);
        hedgeTimers.set(index, hedgeTimer);
      }

      void attemptOverpassMirror(endpoint, body, controller.signal)
        .then(result => {
          clearTimeout(timeoutId);
          const hedgeTimer = hedgeTimers.get(index);
          if (hedgeTimer) {
            clearTimeout(hedgeTimer);
            hedgeTimers.delete(index);
          }
          finished.add(index);
          if (settled) return;

          if (result.ok) {
            console.log(
              `  - ✅ Overpass query successful via ${result.endpoint} in ` +
                `${(result.elapsedMs / 1000).toFixed(1)}s. ` +
                `Found ${result.data.elements.length} elements.`
            );
            finish(result.data);
            return;
          }

          if (result.reason !== 'aborted') {
            console.log(
              `  - Overpass ${endpoint} failed (${result.reason}); ` +
                `hedging next mirror if needed...`
            );
            // Fail-fast: launch the next mirror immediately.
            launch(index + 1);
          }
          maybeExhausted();
        })
        .catch(() => {
          clearTimeout(timeoutId);
          finished.add(index);
          if (!settled) {
            launch(index + 1);
            maybeExhausted();
          }
        });
    };

    launch(0);
  });
}

/** Axis-aligned bbox around a meetup point for regional discovery fetch. */
export function bboxAroundPoint(
  center: Coordinates,
  radiusKm: number
): { south: number; west: number; north: number; east: number } {
  const latDelta = radiusKm / 111.32;
  const lonDelta = radiusKm / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
  return {
    south: center.lat - latDelta,
    west: center.lon - lonDelta,
    north: center.lat + latDelta,
    east: center.lon + lonDelta,
  };
}

export function aroundCacheKey(center: Coordinates, radiusKm: number): string {
  return `around:${center.lat.toFixed(3)},${center.lon.toFixed(3)},r${Math.round(radiusKm)}`;
}

class OsmClient {
  /**
   * Regional arterial fetch around a meetup point for destination-optional
   * drive discovery. Reuses the same 0.5° IndexedDB tile cache as corridor
   * routing (complete bbox tiles only) plus a local residential/unclassified
   * buffer at Start — no wide unclassified bloat.
   */
  async fetchRoadDataAround(
    center: Coordinates,
    radiusKm: number
  ): Promise<OsmData | null> {
    if (!(radiusKm > 0) || !Number.isFinite(radiusKm)) {
      console.log('  - ❌ Invalid discovery radius. Aborting.');
      return null;
    }

    const key = aroundCacheKey(center, radiusKm);
    const memHit = roadDataCache.get(key);
    if (memHit) {
      console.log(
        `  - ✅ Discovery memory cache hit (${memHit.data.elements?.length || 0} elements, ` +
          `age ${Math.round((Date.now() - memHit.fetchedAt) / 1000)}s).`
      );
      return memHit.data;
    }

    const bbox = bboxAroundPoint(center, radiusKm);
    const tileKeys = tilesCoveringBBox(bbox.south, bbox.west, bbox.north, bbox.east);
    const { hits: tileHits, missing: missingTileKeys } = await readOsmTiles(tileKeys);
    const cachedLocal = await readOsmLocalCache(center);
    const needLocal = !cachedLocal;

    if (missingTileKeys.length === 0 && !needLocal) {
      const mergedElements = mergeOsmElements(
        ...[...tileHits.values()].map(t => t.elements),
        cachedLocal?.elements
      );
      if (mergedElements.length > 0) {
        console.log(
          `  - ✅ Discovery tile cache hit (${tileKeys.length} tiles, ` +
            `${mergedElements.length} elements, 0 network).`
        );
        const data: OsmData = { elements: mergedElements };
        rememberMemoryCache(key, data);
        return data;
      }
    }

    const coldStart = tileHits.size === 0 && missingTileKeys.length === tileKeys.length;

    console.log(
      `  - Discovery radius ${radiusKm.toFixed(0)} km; ` +
        `tiles=${tileKeys.length} cached=${tileHits.size} missing=${missingTileKeys.length}` +
        `${coldStart ? ' (cold around:)' : ''}`
    );

    let fetched: OsmData | null = null;
    if (coldStart) {
      // Prefer a single around: arterial query on true cold starts — much
      // leaner than unioning every 0.5° tile AABB (coastal circles otherwise
      // pull million-element payloads). Partition into tiles afterward so
      // nearby Start→End searches still reuse the cache.
      const aroundQuery = buildDiscoveryAroundOverpassQuery(center, radiusKm);
      console.log('  - Executing discovery Overpass query (around: arterials + start locals)...');
      fetched = await executeHedgedOverpassQuery(aroundQuery);
    } else {
      const partialQuery = buildPartialOverpassQuery({
        missingTileKeys,
        fetchLocalStart: needLocal,
        fetchLocalEnd: false,
        startCoords: center,
        endCoords: center,
      });
      if (partialQuery) {
        console.log(
          `  - Executing discovery Overpass query ` +
            `(${missingTileKeys.length} missing tiles` +
            `${needLocal ? ' + start locals' : ''})...`
        );
        fetched = await executeHedgedOverpassQuery(partialQuery);
      }
    }

    if (isValidOsmPayload(fetched)) {
      const tilesToWrite = coldStart ? tileKeys : missingTileKeys;
      if (tilesToWrite.length > 0) {
        const partitioned = partitionArterialsIntoTiles(fetched.elements, tilesToWrite);
        // around: fills are incomplete relative to each tile AABB; bbox
        // backfills are complete and safe to reuse across corridors.
        await writeOsmTiles(partitioned, Date.now(), !coldStart);
      }
      if (coldStart || needLocal) {
        const locals = extractLocalElements(fetched.elements);
        if (locals.elements.length > 0) {
          await writeOsmLocalCache(center, locals);
        }
      }
    } else if (tileHits.size === 0) {
      return null;
    }

    const tilesForPartition = coldStart ? tileKeys : missingTileKeys;
    const partitionedFresh =
      isValidOsmPayload(fetched) && tilesForPartition.length > 0
        ? partitionArterialsIntoTiles(fetched.elements, tilesForPartition)
        : new Map<string, OsmCacheData>();

    const freshLocals =
      isValidOsmPayload(fetched) && (coldStart || needLocal)
        ? extractLocalElements(fetched.elements)
        : { elements: [] as any[] };

    const mergedElements = mergeOsmElements(
      ...[...tileHits.values()].map(t => t.elements),
      ...[...partitionedFresh.values()].map(t => t.elements),
      cachedLocal?.elements,
      freshLocals.elements,
      isValidOsmPayload(fetched) ? fetched.elements : null
    );

    if (mergedElements.length === 0) return null;

    const data: OsmData = { elements: mergedElements };
    rememberMemoryCache(key, data);
    return data;
  }

  async fetchRoadData(startCoords: Coordinates, endCoords: Coordinates): Promise<OsmData | null> {
    let corridor: CorridorPolygon;
    try {
      corridor = buildRotatedCorridorPolygon(startCoords, endCoords);
    } catch (error) {
      console.log('  - ❌ Could not build corridor polygon. Aborting.', error);
      return null;
    }

    const key = corridorCacheKey(startCoords, endCoords);
    const memHit = roadDataCache.get(key);
    if (memHit) {
      console.log(
        `  - ✅ Overpass memory cache hit (${memHit.data.elements?.length || 0} elements, ` +
          `age ${Math.round((Date.now() - memHit.fetchedAt) / 1000)}s).`
      );
      return memHit.data;
    }

    // Exact corridor IndexedDB hit (same Start→End).
    const idbHit = await readOsmCorridorCache(startCoords, endCoords);
    if (idbHit && Array.isArray(idbHit.elements) && idbHit.elements.length > 0) {
      console.log(
        `  - ✅ Overpass IndexedDB corridor cache hit (${idbHit.elements.length} elements).`
      );
      const data = idbHit as OsmData;
      rememberMemoryCache(key, data);
      return data;
    }

    const coverage = tilesCoveringRing(corridor.ring);
    const cachedLocalStart = await readOsmLocalCache(startCoords);
    const cachedLocalEnd = await readOsmLocalCache(endCoords);
    const needLocalStart = !(cachedLocalStart && cachedLocalStart.elements.length > 0);
    const needLocalEnd = !(cachedLocalEnd && cachedLocalEnd.elements.length > 0);

    // Region coverage: a prior corridor AABB that fully contains this one.
    const coveringRegion = await findCoveringOsmRegion(coverage.bbox);
    if (coveringRegion && !needLocalStart && !needLocalEnd) {
      const mergedElements = mergeOsmElements(
        coveringRegion.elements,
        cachedLocalStart?.elements,
        cachedLocalEnd?.elements
      );
      if (mergedElements.length > 0) {
        console.log(
          `  - ✅ Overpass region cache hit (${mergedElements.length} elements, 0 network).`
        );
        const data: OsmData = { elements: mergedElements };
        rememberMemoryCache(key, data);
        void writeOsmCorridorCacheWithBBox(startCoords, endCoords, data, coverage.bbox);
        return data;
      }
    }

    // Region hit but missing endpoint locals — only fetch the tiny around:* clauses.
    if (coveringRegion && (needLocalStart || needLocalEnd)) {
      const partialQuery = buildPartialOverpassQuery({
        missingTileKeys: [],
        fetchLocalStart: needLocalStart,
        fetchLocalEnd: needLocalEnd,
        startCoords,
        endCoords,
      });
      if (partialQuery) {
        console.log('  - Region cache hit; fetching endpoint locals only...');
        const localsFetched = await executeHedgedOverpassQuery(partialQuery);
        if (localsFetched) {
          await this.persistFetchedPieces({
            fetched: localsFetched,
            tileKeysToFill: [],
            startCoords,
            endCoords,
            writeLocalStart: needLocalStart,
            writeLocalEnd: needLocalEnd,
            tilesComplete: true,
          });
        }
        const freshLocals = extractLocalElements(localsFetched?.elements ?? []);
        const mergedElements = mergeOsmElements(
          coveringRegion.elements,
          cachedLocalStart?.elements,
          cachedLocalEnd?.elements,
          freshLocals.elements
        );
        if (mergedElements.length > 0) {
          const data: OsmData = { elements: mergedElements };
          rememberMemoryCache(key, data);
          void writeOsmCorridorCacheWithBBox(startCoords, endCoords, data, coverage.bbox);
          return data;
        }
      }
    }

    const { hits: tileHits, missing: missingTileKeys } = await readOsmTiles(coverage.tileKeys);

    if (missingTileKeys.length === 0 && !needLocalStart && !needLocalEnd) {
      const mergedElements = mergeOsmElements(
        ...[...tileHits.values()].map(t => t.elements),
        cachedLocalStart?.elements,
        cachedLocalEnd?.elements
      );
      if (mergedElements.length > 0) {
        console.log(
          `  - ✅ Overpass tile cache hit (${coverage.tileKeys.length} tiles, ` +
            `${mergedElements.length} elements, 0 network).`
        );
        const data: OsmData = { elements: mergedElements };
        rememberMemoryCache(key, data);
        void writeOsmCorridorCacheWithBBox(startCoords, endCoords, data, coverage.bbox);
        return data;
      }
    }

    console.log(
      `  - Corridor half-width ${(corridor.halfWidthMeters / 1000).toFixed(1)} km ` +
        `(chord ${(corridor.chordMeters / 1000).toFixed(1)} km); ` +
        `tiles=${coverage.tileKeys.length} cached=${tileHits.size} missing=${missingTileKeys.length}; ` +
        `poly=${corridor.overpassPolyFilter.slice(0, 60)}…`
    );

    // Prefer a single rotated-corridor query on true cold starts (no tiles yet):
    // the polygon payload is much smaller than the AABB tile union. Tile reuse
    // still works for later searches via bbox backfill of only the missing tiles.
    const coldStart =
      tileHits.size === 0 && missingTileKeys.length === coverage.tileKeys.length;

    let fetched: OsmData | null;
    if (coldStart) {
      const overpassQuery = buildScenicOverpassQuery(startCoords, endCoords, corridor);
      console.log(
        '  - Executing Overpass query (rotated corridor + scoped residential/unclassified)...'
      );
      fetched = await executeHedgedOverpassQuery(overpassQuery);
    } else {
      const partialQuery = buildPartialOverpassQuery({
        missingTileKeys,
        fetchLocalStart: needLocalStart,
        fetchLocalEnd: needLocalEnd,
        startCoords,
        endCoords,
      });
      if (!partialQuery) {
        // Nothing to fetch but earlier merge failed — should not happen.
        return null;
      }
      console.log(
        `  - Executing partial Overpass query ` +
          `(${missingTileKeys.length} missing tiles` +
          `${needLocalStart || needLocalEnd ? ' + endpoint locals' : ''})...`
      );
      fetched = await executeHedgedOverpassQuery(partialQuery);
    }

    if (!isValidOsmPayload(fetched)) {
      // Partial network failure: still return whatever cached tiles we have.
      if (tileHits.size > 0) {
        const fallback = mergeOsmElements(
          ...[...tileHits.values()].map(t => t.elements),
          cachedLocalStart?.elements,
          cachedLocalEnd?.elements
        );
        if (fallback.length > 0) {
          const data: OsmData = { elements: fallback };
          rememberMemoryCache(key, data);
          return data;
        }
      }
      return null;
    }

    await this.persistFetchedPieces({
      fetched,
      tileKeysToFill: coldStart ? coverage.tileKeys : missingTileKeys,
      startCoords,
      endCoords,
      writeLocalStart: coldStart || needLocalStart,
      writeLocalEnd: coldStart || needLocalEnd,
      // Polygon cold fills are incomplete; bbox backfills are complete.
      tilesComplete: !coldStart,
    });

    // Assemble the response from cache hits + the fresh fetch (works with or
    // without IndexedDB — Node benchmarks / private browsing get the raw fetch).
    const partitionedFresh =
      (coldStart ? coverage.tileKeys : missingTileKeys).length > 0
        ? partitionArterialsIntoTiles(
            fetched.elements,
            coldStart ? coverage.tileKeys : missingTileKeys
          )
        : new Map<string, OsmCacheData>();

    const freshLocals = extractLocalElements(fetched.elements);
    const mergedElements = mergeOsmElements(
      coveringRegion?.elements,
      ...[...tileHits.values()].map(t => t.elements),
      ...[...partitionedFresh.values()].map(t => t.elements),
      cachedLocalStart?.elements,
      cachedLocalEnd?.elements,
      coldStart || needLocalStart || needLocalEnd ? freshLocals.elements : null,
      // Absolute fallback: never drop a successful Overpass payload in Node.
      fetched.elements
    );

    const data: OsmData = { elements: mergedElements };
    rememberMemoryCache(key, data);
    void writeOsmCorridorCacheWithBBox(startCoords, endCoords, data, coverage.bbox);
    return data;
  }

  private async persistFetchedPieces(options: {
    fetched: OsmData;
    tileKeysToFill: string[];
    startCoords: Coordinates;
    endCoords: Coordinates;
    writeLocalStart: boolean;
    writeLocalEnd: boolean;
    tilesComplete: boolean;
  }): Promise<void> {
    if (options.tileKeysToFill.length > 0) {
      const partitioned = partitionArterialsIntoTiles(
        options.fetched.elements,
        options.tileKeysToFill
      );
      await writeOsmTiles(partitioned, Date.now(), options.tilesComplete);
    }

    const locals = extractLocalElements(options.fetched.elements);
    if (locals.elements.length === 0) return;
    if (options.writeLocalStart) {
      await writeOsmLocalCache(options.startCoords, locals);
    }
    if (options.writeLocalEnd) {
      await writeOsmLocalCache(options.endCoords, locals);
    }
  }
}

export const osmClient = new OsmClient();
