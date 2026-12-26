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
  tileCenterDistanceKm,
  tilesCoveringDisk,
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
 *
 * Kept above typical metro tile latency (10–15s) so a healthy first mirror
 * is not raced with premature parallel hedges against public endpoints.
 */
export const OVERPASS_HEDGE_DELAY_MS = 18_000;

/**
 * Max in-flight Overpass tile fetches. Public mirrors rate-limit hard when
 * cold metro discovery fans out 8–16+ bbox queries at once (429 / 504).
 */
export const OVERPASS_TILE_CONCURRENCY = 2;

/**
 * When more than this many 0.5° tiles are missing, fetch them individually
 * under OVERPASS_TILE_CONCURRENCY instead of one giant multi-bbox union.
 */
export const WIDE_QUERY_TILE_THRESHOLD = 4;

/**
 * Per-tile attempts (initial + retries) after a full hedged mirror failure
 * (429/504/timeout). Kept at 2 to avoid retry storms against public mirrors.
 */
export const OVERPASS_TILE_MAX_ATTEMPTS = 2;

/** Base backoff (ms) between tile retries; doubles each attempt. */
export const OVERPASS_TILE_BACKOFF_MS = 1_500;

/**
 * After 429 / 503 / 504 / network errors, deprioritize that mirror for this
 * long so concurrent tiles do not keep hammering a degraded host.
 */
export const OVERPASS_MIRROR_COOLDOWN_MS = 60_000;

/** endpoint → Date.now() when the cooldown expires. */
const mirrorCooldownUntilMs = new Map<string, number>();

/** Clears per-mirror health cooldowns (tests). */
export function resetMirrorCooldowns(): void {
  mirrorCooldownUntilMs.clear();
}

function clearMirrorCooldown(endpoint: string): void {
  mirrorCooldownUntilMs.delete(endpoint);
}

function markMirrorCooldown(endpoint: string, now = Date.now()): void {
  mirrorCooldownUntilMs.set(endpoint, now + OVERPASS_MIRROR_COOLDOWN_MS);
}

function isMirrorInCooldown(endpoint: string, now = Date.now()): boolean {
  const until = mirrorCooldownUntilMs.get(endpoint);
  if (until == null) return false;
  if (until <= now) {
    mirrorCooldownUntilMs.delete(endpoint);
    return false;
  }
  return true;
}

/** True for statuses / network failures that should cool a mirror down. */
function shouldCooldownForFailure(reason: string): boolean {
  if (reason === 'aborted' || reason === '0 elements') return false;
  if (reason === 'HTTP 429' || reason === 'HTTP 503' || reason === 'HTTP 504') {
    return true;
  }
  // Other HTTP codes (4xx/5xx) are not treated as transient mirror health.
  if (reason.startsWith('HTTP ')) return false;
  // Remaining reasons are network / fetch failures.
  return true;
}

/**
 * Order mirrors for one request: rotate by `startOffset` (round-robin across
 * tiles), then put healthy mirrors ahead of cooled-down ones while preserving
 * relative order within each group. Cooled-down mirrors remain as a last
 * resort when every host is degraded.
 */
export function orderOverpassEndpoints(
  endpoints: readonly string[],
  startOffset = 0,
  now = Date.now()
): string[] {
  if (endpoints.length === 0) return [];
  const n = endpoints.length;
  const offset = ((startOffset % n) + n) % n;
  const rotated = Array.from({ length: n }, (_, i) => endpoints[(offset + i) % n]);
  const healthy: string[] = [];
  const cooled: string[] = [];
  for (const endpoint of rotated) {
    if (isMirrorInCooldown(endpoint, now)) cooled.push(endpoint);
    else healthy.push(endpoint);
  }
  return [...healthy, ...cooled];
}

/**
 * Tiles farther than this fraction of the discovery radius from Start are
 * treated as peripheral: failure after retries does not abort the search.
 */
export const PERIPHERAL_TILE_RADIUS_FRACTION = 0.72;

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
 * Lean regional Overpass query for small meetup discovery cold starts
 * (≤ WIDE_QUERY_TILE_THRESHOLD tiles): arterials within `radiusKm` of Start +
 * local residential/unclassified near Start + international border-control
 * features (same round-trip). Wide/metro discovery uses throttled per-tile
 * fetches instead — a single around: over a cold metro dumps too much.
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
 * Tiny discovery companion query: residential/unclassified near Start plus
 * border-control features across the search radius. Used when regional roads
 * come from throttled arterial tiles (no residential in those tiles).
 */
export function buildDiscoveryLocalsAndBordersQuery(
  center: Coordinates,
  radiusKm: number
): string {
  const radiusMeters = Math.max(1_000, Math.round(radiusKm * 1000));
  return `[out:json][timeout:${SERVER_TIMEOUT_SECONDS}];
(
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

/** Single 0.5° arterial-only bbox query (no residential / unclassified). */
export function buildArterialTileOverpassQuery(tileKey: string): string | null {
  const bbox = osmTileBBox(tileKey);
  if (!bbox) return null;
  return `[out:json][timeout:${SERVER_TIMEOUT_SECONDS}];
(
  ${arterialBBoxClause(bbox)}
);
out body;
>;
out skel qt;`;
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

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Run async work over `items` with at most `concurrency` in flight.
 * Deterministic order of results matches input order.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  const limit = Math.max(1, Math.floor(concurrency));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runOne(): Promise<void> {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await worker(items[index], index);
    }
  }

  const runners = Array.from({ length: Math.min(limit, items.length) }, () => runOne());
  await Promise.all(runners);
  return results;
}

export type TileFetchOutcome =
  | { key: string; ok: true; data: OsmData }
  | { key: string; ok: false; peripheral: boolean; reason: string };

/**
 * Fetch one arterial tile with hedged mirrors + exponential backoff on total
 * failure. Empty ocean/desert tiles (0 elements) count as success with [].
 */
export async function fetchArterialTileWithRetry(
  tileKey: string,
  options?: {
    maxAttempts?: number;
    backoffMs?: number;
    /** Round-robin mirror offset for this tile (`tileIndex % endpoints.length`). */
    startOffset?: number;
    executeQuery?: (query: string) => Promise<OsmData | null>;
  }
): Promise<{ ok: true; data: OsmData } | { ok: false; reason: string }> {
  const query = buildArterialTileOverpassQuery(tileKey);
  if (!query) return { ok: false, reason: 'invalid tile key' };

  const maxAttempts = options?.maxAttempts ?? OVERPASS_TILE_MAX_ATTEMPTS;
  const backoffMs = options?.backoffMs ?? OVERPASS_TILE_BACKOFF_MS;
  const startOffset = options?.startOffset ?? 0;
  const execute =
    options?.executeQuery ??
    ((q: string) =>
      executeHedgedOverpassQuery(q, { acceptEmpty: true, startOffset }));

  let lastReason = 'unknown';
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const data = await execute(query);
    if (data && Array.isArray(data.elements)) {
      // Empty is valid (ocean / unmapped desert cell).
      return { ok: true, data };
    }
    lastReason = data == null ? 'mirror failure' : 'invalid payload';
    if (attempt < maxAttempts) {
      const delay = backoffMs * 2 ** (attempt - 1);
      console.log(
        `  - Tile ${tileKey} attempt ${attempt}/${maxAttempts} failed (${lastReason}); ` +
          `backing off ${delay}ms…`
      );
      await sleep(delay);
    }
  }
  return { ok: false, reason: lastReason };
}

/**
 * Throttled arterial tile fan-out for wide discovery / long corridors.
 * Peripheral tiles may fail without aborting the whole search.
 */
export async function fetchMissingArterialTiles(
  tileKeys: readonly string[],
  options?: {
    concurrency?: number;
    center?: Coordinates;
    radiusKm?: number;
    executeQuery?: (query: string) => Promise<OsmData | null>;
  }
): Promise<{
  hits: Map<string, OsmData>;
  failed: string[];
  outcomes: TileFetchOutcome[];
}> {
  const concurrency = options?.concurrency ?? OVERPASS_TILE_CONCURRENCY;
  // Fetch nearer tiles first so a mid-search abort still has a usable core.
  const ordered = [...tileKeys].sort((a, b) => {
    if (!options?.center) return 0;
    return (
      tileCenterDistanceKm(a, options.center) - tileCenterDistanceKm(b, options.center)
    );
  });

  const peripheralRadius =
    options?.center && options.radiusKm != null && options.radiusKm > 0
      ? options.radiusKm * PERIPHERAL_TILE_RADIUS_FRACTION
      : null;

  const outcomes = await mapWithConcurrency(ordered, concurrency, async (key, index) => {
    // Rotate the starting mirror per tile so concurrent fetches spread across
    // public mirrors instead of all piling onto endpoint #0.
    const startOffset = index % OVERPASS_ENDPOINTS.length;
    const result = await fetchArterialTileWithRetry(key, {
      executeQuery: options?.executeQuery,
      startOffset,
    });
    const peripheral =
      peripheralRadius != null && options?.center
        ? tileCenterDistanceKm(key, options.center) > peripheralRadius
        : false;

    if (result.ok) {
      return { key, ok: true as const, data: result.data };
    }
    console.log(
      `  - ⚠️ Tile ${key} failed after retries (${result.reason})` +
        `${peripheral ? ' [peripheral — continuing]' : ''}`
    );
    return { key, ok: false as const, peripheral, reason: result.reason };
  });

  const hits = new Map<string, OsmData>();
  const failed: string[] = [];
  for (const outcome of outcomes) {
    if (outcome.ok) {
      hits.set(outcome.key, outcome.data);
    } else {
      failed.push(outcome.key);
    }
  }
  return { hits, failed, outcomes };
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

function mergeBundled(a: OsmData | null, b: OsmData | null): OsmData | null {
  if (!a && !b) return null;
  return { elements: mergeOsmElements(a?.elements, b?.elements) };
}

type HedgeAttemptResult =
  | { ok: true; data: OsmData; endpoint: string; elapsedMs: number }
  | { ok: false; endpoint: string; reason: string };

/**
 * Runs a single Overpass mirror attempt. Resolves when headers arrive and the
 * JSON body parses; the caller decides whether to hedge / abort siblings.
 */
/**
 * Browser Overpass POSTs must stay CORS-"simple" so Safari does not fire an
 * OPTIONS preflight. That means: POST + URLSearchParams body (which sets
 * `Content-Type: application/x-www-form-urlencoded`) and **zero** custom
 * headers — especially not `User-Agent`, which is not CORS-safelisted and was
 * causing `Preflight response is not successful` failures on slow mirrors.
 */
async function attemptOverpassMirror(
  endpoint: string,
  query: string,
  signal: AbortSignal
): Promise<HedgeAttemptResult> {
  const started = Date.now();
  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      body: new URLSearchParams({ data: query }),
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
 * - Order mirrors (round-robin offset + healthy-before-cooled), then launch #1.
 * - If it fails fast OR has not returned valid response headers within
 *   OVERPASS_HEDGE_DELAY_MS, launch the next mirror in parallel.
 * - First mirror to yield non-empty Overpass JSON wins; siblings are aborted.
 * - Each attempt still has OVERPASS_ATTEMPT_TIMEOUT_MS so a slow body download
 *   after valid headers is not killed by the hedge timer.
 * - 429 / 503 / 504 / network errors cool that mirror for
 *   OVERPASS_MIRROR_COOLDOWN_MS; success clears the cooldown.
 */
export async function executeHedgedOverpassQuery(
  query: string,
  options?: {
    endpoints?: readonly string[];
    hedgeDelayMs?: number;
    attemptTimeoutMs?: number;
    /**
     * Round-robin starting offset into `endpoints` before cooldown sorting.
     * Concurrent arterial tiles pass `tileIndex % endpoints.length`.
     */
    startOffset?: number;
    /**
     * When true, HTTP 200 with `elements: []` wins (ocean / empty desert
     * arterial tiles). Default false so stub/empty planet mirrors still fail.
     */
    acceptEmpty?: boolean;
  }
): Promise<OsmData | null> {
  const endpoints = orderOverpassEndpoints(
    options?.endpoints ?? OVERPASS_ENDPOINTS,
    options?.startOffset ?? 0
  );
  const hedgeDelayMs = options?.hedgeDelayMs ?? OVERPASS_HEDGE_DELAY_MS;
  const attemptTimeoutMs = options?.attemptTimeoutMs ?? OVERPASS_ATTEMPT_TIMEOUT_MS;
  const acceptEmpty = options?.acceptEmpty === true;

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

      void attemptOverpassMirror(endpoint, query, controller.signal)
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
            clearMirrorCooldown(result.endpoint);
            console.log(
              `  - ✅ Overpass query successful via ${result.endpoint} in ` +
                `${(result.elapsedMs / 1000).toFixed(1)}s. ` +
                `Found ${result.data.elements.length} elements.`
            );
            finish(result.data);
            return;
          }

          // Ocean / empty desert tile: accept an explicit empty JSON body.
          if (acceptEmpty && result.reason === '0 elements') {
            clearMirrorCooldown(endpoint);
            console.log(
              `  - ✅ Overpass empty tile via ${endpoint} (accepted as complete).`
            );
            finish({ elements: [] });
            return;
          }

          if (result.reason !== 'aborted') {
            if (shouldCooldownForFailure(result.reason)) {
              markMirrorCooldown(endpoint);
            }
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
            markMirrorCooldown(endpoint);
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
   * buffer at Start — no wide residential / unclassified bloat.
   *
   * Wide/metro radii (> WIDE_QUERY_TILE_THRESHOLD disk tiles) fetch arterials
   * per-tile with OVERPASS_TILE_CONCURRENCY and continue when peripheral tiles
   * fail after backoff. Small radii still use a single around: query.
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

    const tileKeys = tilesCoveringDisk(center, radiusKm);
    const { hits: tileHits, missing: missingTileKeys } = await readOsmTiles(tileKeys);
    const cachedLocal = await readOsmLocalCache(center);
    const needLocal = !(cachedLocal && cachedLocal.elements.length > 0);
    const wideQuery = tileKeys.length > WIDE_QUERY_TILE_THRESHOLD;

    if (missingTileKeys.length === 0 && !needLocal) {
      const mergedElements = mergeOsmElements(
        ...[...tileHits.values()].map(t => t.elements),
        cachedLocal?.elements
      );
      if (mergedElements.length > 0) {
        console.log(
          `  - ✅ Discovery tile cache hit (${tileKeys.length} disk tiles, ` +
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
        `diskTiles=${tileKeys.length} cached=${tileHits.size} missing=${missingTileKeys.length}` +
        `${coldStart ? ' (cold)' : ''}` +
        `${wideQuery ? ' [throttled tiles]' : ''}`
    );

    const partitionedFresh = new Map<string, OsmCacheData>();
    let freshLocals: OsmCacheData = { elements: [] };
    let bundledFetch: OsmData | null = null;

    if (!wideQuery && coldStart) {
      // Small radius: one around: query is leaner than N tile round-trips.
      const aroundQuery = buildDiscoveryAroundOverpassQuery(center, radiusKm);
      console.log('  - Executing discovery Overpass query (around: arterials + start locals)...');
      bundledFetch = await executeHedgedOverpassQuery(aroundQuery);
      if (isValidOsmPayload(bundledFetch)) {
        const partitioned = partitionArterialsIntoTiles(bundledFetch.elements, tileKeys);
        for (const [k, v] of partitioned) partitionedFresh.set(k, v);
        // around: fills are incomplete relative to each tile AABB.
        await writeOsmTiles(partitioned, Date.now(), false);
        freshLocals = extractLocalElements(bundledFetch.elements);
        if (freshLocals.elements.length > 0) {
          await writeOsmLocalCache(center, freshLocals);
        }
      } else if (tileHits.size === 0) {
        return null;
      }
    } else {
      // Wide / partial: throttle arterial tiles; locals+borders are a tiny extra.
      if (missingTileKeys.length > 0) {
        if (missingTileKeys.length > WIDE_QUERY_TILE_THRESHOLD || wideQuery) {
          console.log(
            `  - Fetching ${missingTileKeys.length} arterial tiles ` +
              `(concurrency ${OVERPASS_TILE_CONCURRENCY})…`
          );
          const tileFetch = await fetchMissingArterialTiles(missingTileKeys, {
            center,
            radiusKm,
          });
          for (const [tileKey, data] of tileFetch.hits) {
            if (data.elements.length === 0) {
              partitionedFresh.set(tileKey, { elements: [] });
              await writeOsmTiles(new Map([[tileKey, { elements: [] }]]), Date.now(), true);
              continue;
            }
            const partitioned = partitionArterialsIntoTiles(data.elements, [tileKey]);
            for (const [k, v] of partitioned) partitionedFresh.set(k, v);
            await writeOsmTiles(partitioned, Date.now(), true);
          }
          const criticalFailures = tileFetch.outcomes.filter(
            o => !o.ok && !o.peripheral
          );
          if (
            tileHits.size === 0 &&
            partitionedFresh.size === 0 &&
            criticalFailures.length > 0
          ) {
            console.log('  - ❌ Critical discovery tiles failed; aborting.');
            return null;
          }
        } else {
          const partialQuery = buildPartialOverpassQuery({
            missingTileKeys,
            fetchLocalStart: false,
            fetchLocalEnd: false,
            startCoords: center,
            endCoords: center,
          });
          if (partialQuery) {
            console.log(
              `  - Executing discovery Overpass query (${missingTileKeys.length} missing tiles)...`
            );
            bundledFetch = await executeHedgedOverpassQuery(partialQuery);
            if (isValidOsmPayload(bundledFetch)) {
              const partitioned = partitionArterialsIntoTiles(
                bundledFetch.elements,
                missingTileKeys
              );
              for (const [k, v] of partitioned) partitionedFresh.set(k, v);
              await writeOsmTiles(partitioned, Date.now(), true);
            }
          }
        }
      }

      if (needLocal || coldStart) {
        const localQuery = buildDiscoveryLocalsAndBordersQuery(center, radiusKm);
        console.log('  - Fetching start locals + border-control features…');
        const localFetch = await executeHedgedOverpassQuery(localQuery);
        if (isValidOsmPayload(localFetch)) {
          freshLocals = extractLocalElements(localFetch.elements);
          if (freshLocals.elements.length > 0) {
            await writeOsmLocalCache(center, freshLocals);
          }
          // Border-control nodes/ways (not local highways) still needed in merge.
          bundledFetch = mergeBundled(bundledFetch, localFetch);
        }
      }
    }

    const mergedElements = mergeOsmElements(
      ...[...tileHits.values()].map(t => t.elements),
      ...[...partitionedFresh.values()].map(t => t.elements),
      cachedLocal?.elements,
      freshLocals.elements,
      isValidOsmPayload(bundledFetch) ? bundledFetch.elements : null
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

    let fetched: OsmData | null = null;
    const partitionedFresh = new Map<string, OsmCacheData>();
    let usedThrottledTiles = false;

    if (coldStart) {
      const overpassQuery = buildScenicOverpassQuery(startCoords, endCoords, corridor);
      console.log(
        '  - Executing Overpass query (rotated corridor + scoped residential/unclassified)...'
      );
      fetched = await executeHedgedOverpassQuery(overpassQuery);
      if (isValidOsmPayload(fetched)) {
        await this.persistFetchedPieces({
          fetched,
          tileKeysToFill: coverage.tileKeys,
          startCoords,
          endCoords,
          writeLocalStart: true,
          writeLocalEnd: true,
          tilesComplete: false,
        });
        const partitioned = partitionArterialsIntoTiles(fetched.elements, coverage.tileKeys);
        for (const [k, v] of partitioned) partitionedFresh.set(k, v);
      }
    } else if (missingTileKeys.length > WIDE_QUERY_TILE_THRESHOLD) {
      // Long corridors: never blast 8–16 tile bboxes in one Overpass POST.
      usedThrottledTiles = true;
      console.log(
        `  - Fetching ${missingTileKeys.length} missing arterial tiles ` +
          `(concurrency ${OVERPASS_TILE_CONCURRENCY})…`
      );
      const mid = {
        lat: (startCoords.lat + endCoords.lat) / 2,
        lon: (startCoords.lon + endCoords.lon) / 2,
      };
      const tileFetch = await fetchMissingArterialTiles(missingTileKeys, {
        center: mid,
        radiusKm: Math.max(
          1,
          (corridor.chordMeters / 1000) * 0.5 + corridor.halfWidthMeters / 1000
        ),
      });
      for (const [tileKey, data] of tileFetch.hits) {
        if (data.elements.length === 0) {
          partitionedFresh.set(tileKey, { elements: [] });
          await writeOsmTiles(new Map([[tileKey, { elements: [] }]]), Date.now(), true);
          continue;
        }
        const partitioned = partitionArterialsIntoTiles(data.elements, [tileKey]);
        for (const [k, v] of partitioned) partitionedFresh.set(k, v);
        await writeOsmTiles(partitioned, Date.now(), true);
      }

      if (needLocalStart || needLocalEnd) {
        const localQuery = buildPartialOverpassQuery({
          missingTileKeys: [],
          fetchLocalStart: needLocalStart,
          fetchLocalEnd: needLocalEnd,
          startCoords,
          endCoords,
        });
        if (localQuery) {
          console.log('  - Fetching endpoint locals…');
          fetched = await executeHedgedOverpassQuery(localQuery);
          if (isValidOsmPayload(fetched)) {
            await this.persistFetchedPieces({
              fetched,
              tileKeysToFill: [],
              startCoords,
              endCoords,
              writeLocalStart: needLocalStart,
              writeLocalEnd: needLocalEnd,
              tilesComplete: true,
            });
          }
        }
      }

      if (tileHits.size === 0 && partitionedFresh.size === 0) {
        return null;
      }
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
      if (isValidOsmPayload(fetched)) {
        await this.persistFetchedPieces({
          fetched,
          tileKeysToFill: missingTileKeys,
          startCoords,
          endCoords,
          writeLocalStart: needLocalStart,
          writeLocalEnd: needLocalEnd,
          tilesComplete: true,
        });
        const partitioned = partitionArterialsIntoTiles(fetched.elements, missingTileKeys);
        for (const [k, v] of partitioned) partitionedFresh.set(k, v);
      }
    }

    if (!isValidOsmPayload(fetched) && partitionedFresh.size === 0) {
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

    const freshLocals = isValidOsmPayload(fetched)
      ? extractLocalElements(fetched.elements)
      : { elements: [] as unknown[] };
    const mergedElements = mergeOsmElements(
      coveringRegion?.elements,
      ...[...tileHits.values()].map(t => t.elements),
      ...[...partitionedFresh.values()].map(t => t.elements),
      cachedLocalStart?.elements,
      cachedLocalEnd?.elements,
      coldStart || needLocalStart || needLocalEnd || usedThrottledTiles
        ? freshLocals.elements
        : null,
      // Absolute fallback: never drop a successful Overpass payload in Node.
      isValidOsmPayload(fetched) ? fetched.elements : null
    );

    if (mergedElements.length === 0) return null;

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
