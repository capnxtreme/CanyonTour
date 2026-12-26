import { Coordinates } from '../../types';
import { calculateDistance } from '../../utils/routing/geoUtils';

export interface TwistinessResult {
  twistiness: number;
  debugInfo?: {
    totalAngle: number;
    totalDistance: number;
    numTurns: number;
    avgAngle: number;
    turnsPerKm: number;
    /** Absolute heading change per kilometre (°/km). */
    degreesPerKm: number;
  };
}

/** Ignore sub-threshold heading jitter from OSM micro-nodes. */
const MIN_TURN_DEGREES = 2.5;

/**
 * Minimum spacing between kept vertices (meters). Collinear densification and
 * micro-jitter OSM nodes closer than this never inflate curvature; real bends
 * farther apart are preserved (unlike large-tolerance Douglas–Peucker, which
 * flattens gentle canyon sweepers).
 */
const MIN_VERTEX_SPACING_METERS = 18;

const TWISTINESS_CAP = 8.0;

/**
 * Calibration control points: physically true °/km → existing 0–8 scenic scale.
 * Downstream graphRouter / graphRouteGenerator thresholds stay calibrated.
 */
const DEGREE_KM_CONTROL_POINTS: ReadonlyArray<readonly [number, number]> = [
  [0, 0],
  [15, 0.4],
  [30, 0.8],
  [60, 1.4],
  [100, 2.0],
  [180, 3.5],
  [250, 4.5],
  [500, 8.0],
];

/**
 * Piecewise-linear map from degrees/km onto the 0–8 twistiness scale.
 * Values above 500 °/km saturate at 8.0.
 */
export function mapDegreesPerKmToTwistiness(degreesPerKm: number): number {
  if (!Number.isFinite(degreesPerKm) || degreesPerKm <= 0) return 0;
  const pts = DEGREE_KM_CONTROL_POINTS;
  if (degreesPerKm >= pts[pts.length - 1][0]) return TWISTINESS_CAP;

  for (let i = 1; i < pts.length; i++) {
    const [x0, y0] = pts[i - 1];
    const [x1, y1] = pts[i];
    if (degreesPerKm <= x1) {
      const t = (degreesPerKm - x0) / (x1 - x0);
      return y0 + t * (y1 - y0);
    }
  }
  return TWISTINESS_CAP;
}

/**
 * Local-tangent bearing (degrees clockwise from north) with cos(lat)-scaled
 * longitude so East–West curves are not distorted by latitude.
 */
export function localTangentBearingDegrees(from: Coordinates, to: Coordinates): number {
  const meanLatRad = (((from.lat + to.lat) / 2) * Math.PI) / 180;
  const dNorth = to.lat - from.lat;
  const dEast = (to.lon - from.lon) * Math.cos(meanLatRad);
  return (Math.atan2(dEast, dNorth) * 180) / Math.PI;
}

function normalizeDeltaDegrees(delta: number): number {
  let d = delta;
  while (d > 180) d -= 360;
  while (d < -180) d += 360;
  return d;
}

/**
 * Drop vertices closer than `minSpacingMeters` to the previous kept point.
 * Endpoints are always retained. Collinear interpolated nodes collapse away;
 * geometrically meaningful bends at longer spacing stay.
 */
export function simplifyPolyline(
  coords: Coordinates[],
  minSpacingMeters: number = MIN_VERTEX_SPACING_METERS
): Coordinates[] {
  if (coords.length <= 2) return coords.slice();

  const out: Coordinates[] = [coords[0]];
  for (let i = 1; i < coords.length - 1; i++) {
    if (calculateDistance(out[out.length - 1], coords[i]) >= minSpacingMeters) {
      out.push(coords[i]);
    }
  }
  const end = coords[coords.length - 1];
  if (calculateDistance(out[out.length - 1], end) < 1e-6) {
    // End coincides with last kept point — nothing to add.
  } else {
    out.push(end);
  }
  return out;
}

export class TwistinessCalculator {
  /**
   * Absolute turn angle at vertex p2 using local-tangent bearings
   * (cos(lat)-adjusted). Signed result in (−180, 180].
   */
  calculateAngle(p1: Coordinates, p2: Coordinates, p3: Coordinates): number {
    const b1 = localTangentBearingDegrees(p1, p2);
    const b2 = localTangentBearingDegrees(p2, p3);
    return normalizeDeltaDegrees(b2 - b1);
  }

  calculateWayTwistiness(nodeIds: number[], nodeMap: Map<number, Coordinates>): TwistinessResult {
    const coords = nodeIds.map(id => nodeMap.get(id)).filter((c): c is Coordinates => Boolean(c));
    return this.calculateGeometryTwistiness(coords);
  }

  /**
   * Physically true curvature: total absolute heading change per km, mapped
   * onto the 0–8 scenic scale. No per-way lengthFactor / nodeCountFactor —
   * a 400 m hairpin slice scores like a 4 km slice of the same curve.
   */
  calculateGeometryTwistiness(coords: Coordinates[]): TwistinessResult {
    if (coords.length < 3) {
      return { twistiness: 0, debugInfo: emptyDebug() };
    }

    const simplified = simplifyPolyline(coords, MIN_VERTEX_SPACING_METERS);
    if (simplified.length < 3) {
      // Still report path length for debug callers.
      let totalDistance = 0;
      for (let i = 0; i < coords.length - 1; i++) {
        totalDistance += calculateDistance(coords[i], coords[i + 1]);
      }
      return {
        twistiness: 0,
        debugInfo: {
          totalAngle: 0,
          totalDistance,
          numTurns: 0,
          avgAngle: 0,
          turnsPerKm: 0,
          degreesPerKm: 0,
        },
      };
    }

    let totalAngle = 0;
    let totalDistance = 0;
    const angles: number[] = [];

    for (let i = 0; i < simplified.length - 1; i++) {
      totalDistance += calculateDistance(simplified[i], simplified[i + 1]);
    }

    for (let i = 1; i < simplified.length - 1; i++) {
      const angle = Math.abs(this.calculateAngle(simplified[i - 1], simplified[i], simplified[i + 1]));
      if (angle >= MIN_TURN_DEGREES) {
        angles.push(angle);
        totalAngle += angle;
      }
    }

    const totalDistanceKm = totalDistance / 1000.0;
    if (totalDistanceKm <= 0) {
      return { twistiness: 0, debugInfo: emptyDebug() };
    }

    const numTurns = angles.length;
    const avgAngle = numTurns > 0 ? totalAngle / numTurns : 0;
    const turnsPerKm = numTurns / totalDistanceKm;
    const degreesPerKm = totalAngle / totalDistanceKm;
    const twistiness = Math.min(mapDegreesPerKmToTwistiness(degreesPerKm), TWISTINESS_CAP);

    return {
      twistiness,
      debugInfo: {
        totalAngle,
        totalDistance,
        numTurns,
        avgAngle,
        turnsPerKm,
        degreesPerKm,
      },
    };
  }
}

function emptyDebug() {
  return {
    totalAngle: 0,
    totalDistance: 0,
    numTurns: 0,
    avgAngle: 0,
    turnsPerKm: 0,
    degreesPerKm: 0,
  };
}

export const twistinessCalculator = new TwistinessCalculator();
