import { Coordinates } from '../../types';
import { getEnhancedRouteBoundingBoxFromCoords } from '../googleMapsService';

interface OsmData {
  elements: any[];
}

/** Arterials + links queried across the full scenic bounding box (no residential). */
const ARTERIAL_HIGHWAY_REGEX =
  '^(motorway|trunk|primary|secondary|tertiary|unclassified|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$';

const SURFACE_EXCLUDE =
  'unpaved|gravel|fine_gravel|dirt|sand|ground|mud|earth|compacted|pebblestone|grass|wood|rock|clay|cobblestone';

/** Residential cul-de-sacs only near trip endpoints (meters). */
export const RESIDENTIAL_AROUND_METERS = 2500;

/**
 * Public Overpass mirrors — tried in order on 429/504/timeout/network errors
 * or empty payloads. Prefer mirrors that typically hold a full planet extract;
 * some public hosts answer 200 with an empty database.
 */
export const OVERPASS_ENDPOINTS = [
  'https://maps.mail.ru/osm/tools/overpass/api/interpreter',
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
] as const;

/** Per-attempt AbortController budget (ms). Server `[timeout:]` is slightly lower. */
export const OVERPASS_ATTEMPT_TIMEOUT_MS = 28_000;

const SERVER_TIMEOUT_SECONDS = 25;

const CACHE_COORD_DECIMALS = 3;
const MAX_CACHE_ENTRIES = 12;

type CacheEntry = { data: OsmData; fetchedAt: number };

/**
 * Builds a scenic-corridor Overpass query:
 * - arterials across the wide scenic bbox
 * - residential only within RESIDENTIAL_AROUND_METERS of start/end
 * - slim `out body; >; out skel qt;` geometry (keeps way tags + node lat/lon)
 */
export function buildScenicOverpassQuery(
  bboxString: string,
  startCoords: Coordinates,
  endCoords: Coordinates
): string {
  // Fetch paved arterials in the bounding box by OSM metadata only (no street
  // names). Unnamed rural roads are often the best scenic roads.
  // Include motorway/trunk so the travel-time ("fastest") graph can see real
  // freeways; scenic profiles price them out of the chosen canyon drive.
  // Residential is intentionally omitted from the wide bbox — urban San Diego
  // County cul-de-sacs otherwise dominate a 30–50+ MB payload — and re-added
  // only near start/end so suburban addresses still connect to the graph.
  // Surface + tracktype filters are defense-in-depth; roadSuitability also
  // hard-excludes unpaved / tracktype / restricted-access ways when building
  // the graph (cached Overpass payloads may predate these query clauses).
  const pavedFilters = `["surface"!~"${SURFACE_EXCLUDE}"]\n     ["tracktype"!~"."]`;

  return `[out:json][timeout:${SERVER_TIMEOUT_SECONDS}];
(
  way["highway"~"${ARTERIAL_HIGHWAY_REGEX}"]
     ${pavedFilters}
     (${bboxString});
  way["highway"="residential"]
     ${pavedFilters}
     (around:${RESIDENTIAL_AROUND_METERS},${startCoords.lat},${startCoords.lon});
  way["highway"="residential"]
     ${pavedFilters}
     (around:${RESIDENTIAL_AROUND_METERS},${endCoords.lat},${endCoords.lon});
);
out body;
>;
out skel qt;`;
}

function roundCoord(value: number): number {
  const factor = 10 ** CACHE_COORD_DECIMALS;
  return Math.round(value * factor) / factor;
}

function cacheKey(
  bboxString: string,
  startCoords: Coordinates,
  endCoords: Coordinates
): string {
  const [minLat, minLon, maxLat, maxLon] = bboxString.split(',').map(Number);
  const bboxRounded = [minLat, minLon, maxLat, maxLon].map(roundCoord).join(',');
  return [
    bboxRounded,
    `${roundCoord(startCoords.lat)},${roundCoord(startCoords.lon)}`,
    `${roundCoord(endCoords.lat)},${roundCoord(endCoords.lon)}`,
  ].join('|');
}

const roadDataCache = new Map<string, CacheEntry>();

/** Clears the in-memory Overpass response cache (tests + live benchmarks). */
export function clearOsmRoadCache(): void {
  roadDataCache.clear();
}

function rememberCache(key: string, data: OsmData): void {
  if (roadDataCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = roadDataCache.keys().next().value;
    if (oldest !== undefined) roadDataCache.delete(oldest);
  }
  roadDataCache.set(key, { data, fetchedAt: Date.now() });
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 502 || status === 503 || status === 504;
}

class OsmClient {
  async fetchRoadData(startCoords: Coordinates, endCoords: Coordinates): Promise<OsmData | null> {
    const bboxString = await getEnhancedRouteBoundingBoxFromCoords(startCoords, endCoords);
    if (!bboxString) {
      console.log('  - ❌ Could not calculate a valid bounding box. Aborting.');
      return null;
    }

    const key = cacheKey(bboxString, startCoords, endCoords);
    const cached = roadDataCache.get(key);
    if (cached) {
      console.log(
        `  - ✅ Overpass cache hit (${cached.data.elements?.length || 0} elements, ` +
          `age ${Math.round((Date.now() - cached.fetchedAt) / 1000)}s).`
      );
      return cached.data;
    }

    const overpassQuery = buildScenicOverpassQuery(bboxString, startCoords, endCoords);
    console.log('  - Executing Overpass query (scoped residential + slim output)...');

    const data = await this.executeQuery(overpassQuery);
    if (data) {
      rememberCache(key, data);
    }
    return data;
  }

  private async executeQuery(query: string): Promise<OsmData | null> {
    const body = `data=${encodeURIComponent(query)}`;

    for (let i = 0; i < OVERPASS_ENDPOINTS.length; i++) {
      const endpoint = OVERPASS_ENDPOINTS[i];
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), OVERPASS_ATTEMPT_TIMEOUT_MS);
      const started = Date.now();

      try {
        // Overpass expects the query in a form-encoded `data` parameter;
        // posting the raw query body is rejected with 406 by newer versions.
        // The User-Agent identifies the app per Overpass usage policy (it is
        // a forbidden header in browsers and silently ignored there).
        const response = await fetch(endpoint, {
          method: 'POST',
          body,
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            'User-Agent': 'CanyonTour/1.0 (scenic route planner)',
          },
          signal: controller.signal,
        });

        if (isRetryableStatus(response.status)) {
          console.log(
            `  - Overpass ${endpoint} returned ${response.status}; ` +
              `trying next mirror (${i + 1}/${OVERPASS_ENDPOINTS.length})...`
          );
          continue;
        }

        if (!response.ok) {
          console.log(`  - Overpass ${endpoint} failed with HTTP ${response.status}`);
          continue;
        }

        const data = (await response.json()) as OsmData;
        const elementCount = data.elements?.length || 0;
        // Some mirrors return HTTP 200 with an empty / stub planet extract.
        // Treat that as a soft failure so we fail over to a populated host.
        if (elementCount === 0) {
          console.log(
            `  - Overpass ${endpoint} returned 0 elements; trying next mirror...`
          );
          continue;
        }

        const elapsedMs = Date.now() - started;
        console.log(
          `  - ✅ Overpass query successful via ${endpoint} in ${(elapsedMs / 1000).toFixed(1)}s. ` +
            `Found ${elementCount} elements.`
        );
        return data;
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const message = error instanceof Error ? error.message : String(error);
        if (name === 'AbortError' || controller.signal.aborted) {
          console.log(
            `  - Overpass ${endpoint} timed out after ${OVERPASS_ATTEMPT_TIMEOUT_MS}ms; ` +
              `trying next mirror...`
          );
        } else {
          console.log(
            `  - Overpass ${endpoint} error (${message}); trying next mirror...`
          );
        }
      } finally {
        clearTimeout(timeoutId);
      }
    }

    console.log('  - Failed to get response from all Overpass mirrors');
    return null;
  }
}

export const osmClient = new OsmClient();
