import { Coordinates } from '../../types';
import { calculateDistance } from '../../utils/routing/geoUtils';

/**
 * Rotated scenic corridor around the start→end chord.
 *
 * Half-width is a fraction of chord length (clamped) so bowed canyon roads stay
 * inside while dense urban coasts outside the corridor are excluded.
 * End-caps extend past Start/End so destination spurs and canyon mouths remain
 * fetchable.
 */

/**
 * Perpendicular half-width as a fraction of chord length.
 * Hooley's→Wynola / Farmhouse bows ~32–35 km (Sunrise Hwy / Laguna connector)
 * off the chord, so the fraction clears that bow before the max clamp.
 * Shorter trips still hit the 15 km floor.
 */
export const CORRIDOR_HALF_WIDTH_FRACTION = 0.72;
/** Minimum / maximum half-width (meters). */
export const CORRIDOR_HALF_WIDTH_MIN_M = 15_000;
/**
 * Cap admits the Mount Laguna / Old Hwy 80 → Sunrise connector (~34.5 km
 * off-chord on Hooleys→Farmhouse) while keeping Wynola's Escondido clip out.
 */
export const CORRIDOR_HALF_WIDTH_MAX_M = 36_000;
/**
 * Padding beyond Start along the chord (meters). Kept shorter than the End
 * cap so a wide corridor does not scoop coastal San Diego behind the origin.
 */
export const CORRIDOR_START_CAP_M = 6_000;
/** Padding beyond End along the chord (meters) for destination spurs. */
export const CORRIDOR_END_CAP_M = 12_500;

export interface CorridorPolygon {
  /** Closed ring (first point repeated at end) in lat/lon order. */
  ring: Coordinates[];
  /** Half-width used (meters). */
  halfWidthMeters: number;
  /** Chord length start→end (meters). */
  chordMeters: number;
  /** Overpass `poly:"…"` filter (without surrounding parentheses). */
  overpassPolyFilter: string;
}

function metersToLatDelta(meters: number): number {
  return meters / 111_320;
}

function metersToLonDelta(meters: number, atLat: number): number {
  const cos = Math.cos((atLat * Math.PI) / 180);
  // Guard near the poles; California corridors never hit this.
  const safeCos = Math.max(Math.abs(cos), 0.2);
  return meters / (111_320 * safeCos);
}

/** Offset a point by local east/north meters (equirectangular at midLat). */
function offsetMeters(
  origin: Coordinates,
  midLat: number,
  eastMeters: number,
  northMeters: number
): Coordinates {
  return {
    lat: origin.lat + metersToLatDelta(northMeters),
    lon: origin.lon + metersToLonDelta(eastMeters, midLat),
  };
}

/**
 * Builds an oriented rectangle (rotated corridor) around start→end.
 * Vertices are ordered around the boundary (closed ring).
 */
export function buildRotatedCorridorPolygon(
  start: Coordinates,
  end: Coordinates,
  options?: {
    halfWidthFraction?: number;
    halfWidthMinMeters?: number;
    halfWidthMaxMeters?: number;
    startCapMeters?: number;
    endCapMeters?: number;
  }
): CorridorPolygon {
  const halfWidthFraction = options?.halfWidthFraction ?? CORRIDOR_HALF_WIDTH_FRACTION;
  const halfWidthMin = options?.halfWidthMinMeters ?? CORRIDOR_HALF_WIDTH_MIN_M;
  const halfWidthMax = options?.halfWidthMaxMeters ?? CORRIDOR_HALF_WIDTH_MAX_M;
  const startCapMeters = options?.startCapMeters ?? CORRIDOR_START_CAP_M;
  const endCapMeters = options?.endCapMeters ?? CORRIDOR_END_CAP_M;

  const chordMeters = calculateDistance(start, end);
  if (!(chordMeters > 0)) {
    throw new Error('Start and end coordinates must be distinct');
  }

  const halfWidthMeters = Math.min(
    Math.max(chordMeters * halfWidthFraction, halfWidthMin),
    halfWidthMax
  );

  // Unit vector along the chord in a local meters frame.
  const midLat = (start.lat + end.lat) / 2;
  const dLatM = (end.lat - start.lat) * 111_320;
  const dLonM = (end.lon - start.lon) * 111_320 * Math.cos((midLat * Math.PI) / 180);
  const len = Math.hypot(dLonM, dLatM) || 1;
  // Perpendicular (rotate 90° CCW): left of travel direction.
  const px = -(dLatM / len);
  const py = dLonM / len;

  const startExt = offsetMeters(
    start,
    midLat,
    -(startCapMeters / chordMeters) * dLonM,
    -(startCapMeters / chordMeters) * dLatM
  );
  const endExt = offsetMeters(
    start,
    midLat,
    (1 + endCapMeters / chordMeters) * dLonM,
    (1 + endCapMeters / chordMeters) * dLatM
  );

  const leftOf = (p: Coordinates): Coordinates =>
    offsetMeters(p, midLat, px * halfWidthMeters, py * halfWidthMeters);
  const rightOf = (p: Coordinates): Coordinates =>
    offsetMeters(p, midLat, -px * halfWidthMeters, -py * halfWidthMeters);

  const ring: Coordinates[] = [
    leftOf(startExt),
    leftOf(endExt),
    rightOf(endExt),
    rightOf(startExt),
    leftOf(startExt), // close
  ];

  const overpassPolyFilter = `poly:"${ring
    .slice(0, -1)
    .map(p => `${p.lat.toFixed(6)} ${p.lon.toFixed(6)}`)
    .join(' ')}"`;

  return { ring, halfWidthMeters, chordMeters, overpassPolyFilter };
}

/**
 * Ray-casting point-in-polygon. `ring` may be open or closed.
 */
export function pointInPolygon(point: Coordinates, ring: Coordinates[]): boolean {
  const pts =
    ring.length > 1 &&
    ring[0].lat === ring[ring.length - 1].lat &&
    ring[0].lon === ring[ring.length - 1].lon
      ? ring.slice(0, -1)
      : ring;

  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].lon;
    const yi = pts[i].lat;
    const xj = pts[j].lon;
    const yj = pts[j].lat;
    const intersect =
      yi > point.lat !== yj > point.lat &&
      point.lon < ((xj - xi) * (point.lat - yi)) / (yj - yi + Number.EPSILON) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/** Cache / display key for a corridor (rounded geometry). */
export function corridorCacheKey(start: Coordinates, end: Coordinates, decimals = 3): string {
  const r = (v: number) => {
    const f = 10 ** decimals;
    return Math.round(v * f) / f;
  };
  return `${r(start.lat)},${r(start.lon)}|${r(end.lat)},${r(end.lon)}`;
}
