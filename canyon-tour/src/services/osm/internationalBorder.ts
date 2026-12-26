/**
 * International-border guard for meetup-only drive discovery.
 *
 * Goals (100% general — zero hardcoded road / town names):
 * 1. Detect OSM border-control / customs features.
 * 2. Sever the discovery road graph only at barriers that actually cross out
 *    of the starting country (so inland Border Patrol checkpoints on US
 *    highways are NOT cut — they are tagged barrier=border_control too).
 * 3. Keep discovery apexes, path geometry, and breakfast POIs inside the
 *    starting country via a compact ISO polygon (currently US; other
 *    countries pass through until a polygon is added).
 *
 * No extra network round-trips: border features are pulled in the same
 * Overpass discovery query; the country check is pure in-memory geometry.
 */
import { Coordinates } from '../../types';

/** OSM tags that mark an international border-control feature. */
export function isInternationalBorderFeature(
  tags: Record<string, unknown> | null | undefined
): boolean {
  if (!tags) return false;
  const barrier = String(tags.barrier ?? '').toLowerCase();
  if (barrier === 'border_control') return true;
  const amenity = String(tags.amenity ?? '').toLowerCase();
  if (amenity === 'customs') return true;
  const borderType = String(tags.border_type ?? '').toLowerCase();
  if (borderType === 'nation') return true;
  return false;
}

/**
 * Normalize OSM `addr:country` / ISO3166-1 values to a 2-letter code when
 * recognizable. Returns null when unknown / absent.
 */
export function normalizeCountryCode(raw: unknown): string | null {
  if (raw == null) return null;
  const s = String(raw).trim().toUpperCase();
  if (!s) return null;
  if (
    s === 'US' ||
    s === 'USA' ||
    s === 'UNITED STATES' ||
    s === 'UNITED STATES OF AMERICA'
  ) {
    return 'US';
  }
  if (s === 'MX' || s === 'MEX' || s === 'MEXICO') return 'MX';
  if (s === 'CA' || s === 'CAN' || s === 'CANADA') return 'CA';
  if (/^[A-Z]{2}$/.test(s)) return s;
  return null;
}

/**
 * Compact contiguous-US ring (lon/lat), clockwise, coarse inland but accurate
 * enough along the southern CA–AZ–NM–TX border that Tecate / Tijuana fall
 * outside while San Diego County canyon meetups stay inside.
 *
 * Alaska & Hawaii use simple bounding boxes in {@link isInUnitedStates}.
 */
const CONUS_RING_LON_LAT: ReadonlyArray<readonly [number, number]> = [
  // West coast north → south, then southern border east, Gulf/East/North close.
  [-124.7, 48.5],
  [-124.5, 42.0],
  [-124.2, 40.0],
  [-122.5, 37.5],
  [-120.5, 34.5],
  [-118.5, 34.0],
  [-117.3, 32.6],
  [-117.13, 32.535], // Pacific near Tijuana
  [-117.04, 32.535], // San Ysidro
  [-116.94, 32.551], // Otay Mesa
  [-116.8, 32.557],
  [-116.7, 32.565],
  [-116.63, 32.574], // Tecate POE
  [-116.45, 32.58],
  [-116.2, 32.6],
  [-115.9, 32.64],
  [-115.4, 32.7],
  [-114.8, 32.72],
  [-114.7, 32.72], // CA/AZ
  [-114.5, 32.75],
  [-113.3, 32.5],
  [-111.0, 31.4],
  [-109.05, 31.35], // AZ/NM
  [-108.2, 31.8],
  [-106.6, 31.8],
  [-106.4, 31.75],
  [-103.05, 29.25],
  [-100.5, 28.2],
  [-99.5, 27.0],
  [-97.5, 25.9],
  [-97.15, 25.95], // Brownsville / Gulf
  [-93.0, 29.5],
  [-89.0, 29.2],
  [-85.0, 29.7],
  [-81.5, 25.2], // Florida tip
  [-80.1, 26.8],
  [-81.5, 30.5],
  [-81.0, 32.0],
  [-76.0, 35.0],
  [-75.5, 37.0],
  [-74.5, 39.0],
  [-71.0, 41.5],
  [-69.8, 43.5],
  [-66.9, 44.8], // Maine
  [-69.0, 47.4],
  [-71.5, 45.0],
  [-76.0, 44.0],
  [-82.5, 41.7],
  [-84.5, 46.5],
  [-89.0, 48.0],
  [-95.0, 49.0],
  [-100.0, 49.0],
  [-110.0, 49.0],
  [-116.0, 49.0],
  [-123.0, 49.0],
  [-124.7, 48.5],
];

const ALASKA_BBOX = { south: 51.0, west: -179.5, north: 71.5, east: -129.0 };
const HAWAII_BBOX = { south: 18.5, west: -161.0, north: 22.5, east: -154.5 };

function pointInRing(
  lon: number,
  lat: number,
  ring: ReadonlyArray<readonly [number, number]>
): boolean {
  // Ray casting; ring is closed (first point repeated) or open — both OK.
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function inBBox(
  coord: Coordinates,
  box: { south: number; west: number; north: number; east: number }
): boolean {
  return (
    coord.lat >= box.south &&
    coord.lat <= box.north &&
    coord.lon >= box.west &&
    coord.lon <= box.east
  );
}

/** True when the coordinate falls inside the United States (CONUS / AK / HI). */
export function isInUnitedStates(coord: Coordinates): boolean {
  if (inBBox(coord, ALASKA_BBOX) || inBBox(coord, HAWAII_BBOX)) return true;
  return pointInRing(coord.lon, coord.lat, CONUS_RING_LON_LAT);
}

export type StartingCountryCode = 'US';

/**
 * Infer the starting country for discovery guards. Returns `'US'` when Start
 * is inside the compact US polygon; `null` means "no country guard" (pass
 * through) until additional ISO polygons are added.
 */
export function inferStartingCountry(
  start: Coordinates
): StartingCountryCode | null {
  if (isInUnitedStates(start)) return 'US';
  return null;
}

/** True when `point` is inside the same guarded country as `start`. */
export function isInStartingCountry(
  start: Coordinates,
  point: Coordinates
): boolean {
  const country = inferStartingCountry(start);
  if (country === 'US') return isInUnitedStates(point);
  return true;
}

/** Collect node IDs tagged as border-control / customs / nation border. */
export function collectBorderFeatureNodeIds(osmData: {
  elements?: any[];
}): Set<number> {
  const ids = new Set<number>();
  if (!osmData?.elements?.length) return ids;

  for (const el of osmData.elements) {
    if (!el || !isInternationalBorderFeature(el.tags)) continue;
    if (el.type === 'node' && typeof el.id === 'number') {
      ids.add(el.id);
      continue;
    }
    // Ways tagged as border_control / border_type=nation: every node is a cut.
    if (el.type === 'way' && Array.isArray(el.nodes)) {
      for (const nid of el.nodes) {
        if (typeof nid === 'number') ids.add(nid);
      }
    }
  }
  return ids;
}

/**
 * Border-control node IDs that actually cross out of the starting country.
 * Inland Border Patrol checkpoints (still inside the US polygon on both
 * sides) are intentionally omitted so CA-79 / similar corridors stay intact.
 */
export function collectInternationalCrossingNodeIds(
  osmData: { elements?: any[] },
  start: Coordinates
): Set<number> {
  const country = inferStartingCountry(start);
  const barrierIds = collectBorderFeatureNodeIds(osmData);
  if (!country || barrierIds.size === 0) return new Set();

  const nodeCoords = new Map<number, Coordinates>();
  for (const el of osmData.elements || []) {
    if (el?.type === 'node' && typeof el.id === 'number') {
      if (typeof el.lat === 'number' && typeof el.lon === 'number') {
        nodeCoords.set(el.id, { lat: el.lat, lon: el.lon });
      }
    }
  }

  const crossings = new Set<number>();

  const markIfInternational = (barrierId: number, neighborIds: number[]) => {
    const barrierCoord = nodeCoords.get(barrierId);
    if (barrierCoord && !isInStartingCountry(start, barrierCoord)) {
      crossings.add(barrierId);
      return;
    }
    for (const nid of neighborIds) {
      const c = nodeCoords.get(nid);
      if (c && !isInStartingCountry(start, c)) {
        crossings.add(barrierId);
        return;
      }
    }
  };

  for (const el of osmData.elements || []) {
    if (el?.type !== 'way' || !Array.isArray(el.nodes)) continue;
    const nodes: number[] = el.nodes;
    for (let i = 0; i < nodes.length; i++) {
      const id = nodes[i];
      if (!barrierIds.has(id)) continue;
      const neighbors: number[] = [];
      if (i > 0) neighbors.push(nodes[i - 1]);
      if (i + 1 < nodes.length) neighbors.push(nodes[i + 1]);
      markIfInternational(id, neighbors);
    }
  }

  // Standalone barrier nodes (not on a highway way): treat as a crossing when
  // the node itself sits outside the starting country.
  for (const id of barrierIds) {
    if (crossings.has(id)) continue;
    const c = nodeCoords.get(id);
    if (c && !isInStartingCountry(start, c)) crossings.add(id);
  }

  return crossings;
}

/**
 * Split a way's node list at international crossing barriers, dropping the
 * barrier node so US-side and foreign-side chains become disconnected.
 */
export function splitNodeChainAtBarriers(
  nodeIds: number[],
  barrierIds: Set<number>
): number[][] {
  if (barrierIds.size === 0) return [nodeIds];
  const chunks: number[][] = [];
  let current: number[] = [];
  for (const id of nodeIds) {
    if (barrierIds.has(id)) {
      if (current.length >= 2) chunks.push(current);
      current = [];
      continue;
    }
    current.push(id);
  }
  if (current.length >= 2) chunks.push(current);
  return chunks;
}

/**
 * Drop highway ways whose geometry leaves the starting country (covers
 * unmapped crossings where barrier=border_control is missing). Nodes are
 * kept so remaining ways still resolve coordinates.
 */
export function filterOsmToStartingCountry(
  osmData: { elements: any[] },
  start: Coordinates
): { elements: any[] } {
  const country = inferStartingCountry(start);
  if (!country) return osmData;

  const nodeCoords = new Map<number, Coordinates>();
  for (const el of osmData.elements) {
    if (el?.type === 'node' && typeof el.id === 'number') {
      if (typeof el.lat === 'number' && typeof el.lon === 'number') {
        nodeCoords.set(el.id, { lat: el.lat, lon: el.lon });
      }
    }
  }

  const elements: any[] = [];
  for (const el of osmData.elements) {
    if (el?.type !== 'way' || !Array.isArray(el.nodes) || !el.tags?.highway) {
      elements.push(el);
      continue;
    }
    let outside = false;
    for (const nid of el.nodes) {
      const c = nodeCoords.get(nid);
      if (c && !isInStartingCountry(start, c)) {
        outside = true;
        break;
      }
    }
    if (!outside) elements.push(el);
  }
  return { elements };
}

/** Sample path geometry; false when any sample leaves the starting country. */
export function pathStaysInStartingCountry(
  start: Coordinates,
  geometryPoints: Coordinates[]
): boolean {
  if (inferStartingCountry(start) == null) return true;
  if (geometryPoints.length === 0) return true;
  // Sample endpoints + every Nth point so long corridors stay cheap.
  const step = Math.max(1, Math.floor(geometryPoints.length / 40));
  for (let i = 0; i < geometryPoints.length; i += step) {
    if (!isInStartingCountry(start, geometryPoints[i])) return false;
  }
  const last = geometryPoints[geometryPoints.length - 1];
  return isInStartingCountry(start, last);
}

/**
 * Breakfast / coffee POI country check: reject foreign `addr:country` and
 * coordinates outside the starting country polygon.
 */
export function breakfastPoiInStartingCountry(
  start: Coordinates,
  poi: { coordinates: Coordinates; addrCountry?: string | null }
): boolean {
  const country = inferStartingCountry(start);
  if (!country) return true;

  const tagged = normalizeCountryCode(poi.addrCountry);
  if (tagged && tagged !== country) return false;

  return isInStartingCountry(start, poi.coordinates);
}
