import { Coordinates } from '../../types';
import {
  TwistinessCalculator,
  mapDegreesPerKmToTwistiness,
  twistinessCalculator,
} from './twistinessCalculator';

/** Build a polyline by walking successive segments with signed turns (degrees). */
function buildRoadByTurns(
  start: Coordinates,
  segmentMeters: number,
  turnDegrees: number[]
): Coordinates[] {
  let bearing = 90; // due east
  let lat = start.lat;
  let lon = start.lon;
  const coords: Coordinates[] = [{ lat, lon }];

  const steps = turnDegrees.length + 1;
  for (let i = 0; i < steps; i++) {
    const latRad = (lat * Math.PI) / 180;
    const rad = (bearing * Math.PI) / 180;
    lat += (segmentMeters * Math.cos(rad)) / 111_320;
    lon += (segmentMeters * Math.sin(rad)) / (111_320 * Math.cos(latRad));
    coords.push({ lat, lon });
    if (i < turnDegrees.length) {
      bearing += turnDegrees[i];
    }
  }
  return coords;
}

/** Densify by inserting `copies` evenly spaced points on every segment. */
function densifyCollinear(coords: Coordinates[], copiesPerSegment: number): Coordinates[] {
  if (copiesPerSegment <= 0) return coords.slice();
  const out: Coordinates[] = [coords[0]];
  for (let i = 0; i < coords.length - 1; i++) {
    const a = coords[i];
    const b = coords[i + 1];
    for (let k = 1; k <= copiesPerSegment; k++) {
      const t = k / (copiesPerSegment + 1);
      out.push({
        lat: a.lat + (b.lat - a.lat) * t,
        lon: a.lon + (b.lon - a.lon) * t,
      });
    }
    out.push(b);
  }
  return out;
}

function scoreGeometry(coords: Coordinates[]) {
  return twistinessCalculator.calculateGeometryTwistiness(coords);
}

describe('mapDegreesPerKmToTwistiness', () => {
  test('maps calibration bands onto the 0–8 scenic scale', () => {
    expect(mapDegreesPerKmToTwistiness(0)).toBeCloseTo(0, 5);
    expect(mapDegreesPerKmToTwistiness(15)).toBeCloseTo(0.4, 5);
    expect(mapDegreesPerKmToTwistiness(30)).toBeCloseTo(0.8, 5);
    expect(mapDegreesPerKmToTwistiness(60)).toBeCloseTo(1.4, 5);
    expect(mapDegreesPerKmToTwistiness(100)).toBeCloseTo(2.0, 5);
    expect(mapDegreesPerKmToTwistiness(180)).toBeCloseTo(3.5, 5);
    expect(mapDegreesPerKmToTwistiness(250)).toBeCloseTo(4.5, 5);
    expect(mapDegreesPerKmToTwistiness(500)).toBeCloseTo(8.0, 5);
    expect(mapDegreesPerKmToTwistiness(800)).toBe(8.0);
  });
});

describe('TwistinessCalculator (degrees/km)', () => {
  const calc = new TwistinessCalculator();

  test('exposes degreesPerKm in debugInfo and preserves legacy fields', () => {
    const coords = buildRoadByTurns({ lat: 32.7, lon: -116.9 }, 1000, [40, -40, 40, -40, 40, -40, 40, -40, 40]);
    const result = calc.calculateGeometryTwistiness(coords);
    expect(result.debugInfo).toBeDefined();
    expect(result.debugInfo!.degreesPerKm).toBeGreaterThan(0);
    expect(result.debugInfo!.totalAngle).toBeGreaterThan(0);
    expect(result.debugInfo!.totalDistance).toBeGreaterThan(0);
    expect(result.debugInfo!.numTurns).toBeGreaterThan(0);
    expect(result.debugInfo!.avgAngle).toBeGreaterThan(0);
    expect(result.debugInfo!.turnsPerKm).toBeGreaterThan(0);
  });

  test('node-density invariance: collinear densification barely changes score', () => {
    const sparse = buildRoadByTurns(
      { lat: 33.0, lon: -117.0 },
      800,
      [55, -55, 55, -55, 55, -55, 55, -55, 55, -55, 55, -55]
    );
    const dense = densifyCollinear(sparse, 3); // 4× nodes along each segment
    const denser = densifyCollinear(sparse, 8); // 9× nodes

    const a = scoreGeometry(sparse);
    const b = scoreGeometry(dense);
    const c = scoreGeometry(denser);

    expect(a.twistiness).toBeGreaterThan(0.5);
    expect(Math.abs(b.twistiness - a.twistiness)).toBeLessThan(0.15);
    expect(Math.abs(c.twistiness - a.twistiness)).toBeLessThan(0.15);
    expect(Math.abs((b.debugInfo?.degreesPerKm ?? 0) - (a.debugInfo?.degreesPerKm ?? 0))).toBeLessThan(8);
  });

  test('clear physical separation across straight → suburban → canyon → hairpin', () => {
    // ~5°/km: gentle 5° wiggles every km over 10 km
    const straight = buildRoadByTurns(
      { lat: 32.5, lon: -117.0 },
      1000,
      [5, -5, 5, -5, 5, -5, 5, -5, 5]
    );
    // ~40°/km
    const suburban = buildRoadByTurns(
      { lat: 32.5, lon: -117.0 },
      1000,
      [40, -40, 40, -40, 40, -40, 40, -40, 40]
    );
    // ~120°/km: 60° turns every 500 m
    const canyon = buildRoadByTurns(
      { lat: 32.5, lon: -117.0 },
      500,
      Array.from({ length: 19 }, (_, i) => (i % 2 === 0 ? 60 : -60))
    );
    // ~350°/km: 175° hairpins every 500 m
    const hairpin = buildRoadByTurns(
      { lat: 32.5, lon: -117.0 },
      500,
      Array.from({ length: 19 }, (_, i) => (i % 2 === 0 ? 175 : -175))
    );

    const s = scoreGeometry(straight);
    const u = scoreGeometry(suburban);
    const c = scoreGeometry(canyon);
    const h = scoreGeometry(hairpin);

    expect(s.debugInfo!.degreesPerKm).toBeGreaterThan(2);
    expect(s.debugInfo!.degreesPerKm).toBeLessThan(12);
    expect(u.debugInfo!.degreesPerKm).toBeGreaterThan(25);
    expect(u.debugInfo!.degreesPerKm).toBeLessThan(55);
    expect(c.debugInfo!.degreesPerKm).toBeGreaterThan(90);
    expect(c.debugInfo!.degreesPerKm).toBeLessThan(160);
    expect(h.debugInfo!.degreesPerKm).toBeGreaterThan(280);
    expect(h.debugInfo!.degreesPerKm).toBeLessThan(450);

    expect(s.twistiness).toBeLessThan(0.55);
    expect(u.twistiness).toBeGreaterThan(0.7);
    expect(u.twistiness).toBeLessThan(1.5);
    expect(c.twistiness).toBeGreaterThan(1.8);
    expect(c.twistiness).toBeLessThan(3.8);
    expect(h.twistiness).toBeGreaterThan(4.3);

    expect(s.twistiness).toBeLessThan(u.twistiness);
    expect(u.twistiness).toBeLessThan(c.twistiness);
    expect(c.twistiness).toBeLessThan(h.twistiness);
  });

  test('short and long slices of the same curve share intrinsic degrees/km', () => {
    // Constant-radius arc: any contiguous slice has the same °/km.
    const radiusM = 400;
    const start = { lat: 32.8, lon: -116.8 };
    const buildArc = (arcDeg: number, steps: number): Coordinates[] => {
      const coords: Coordinates[] = [];
      const lat0 = (start.lat * Math.PI) / 180;
      for (let i = 0; i <= steps; i++) {
        const a = ((arcDeg * i) / steps) * (Math.PI / 180);
        const east = radiusM * Math.sin(a);
        const north = radiusM * (1 - Math.cos(a));
        coords.push({
          lat: start.lat + north / 111_320,
          lon: start.lon + east / (111_320 * Math.cos(lat0)),
        });
      }
      return coords;
    };

    const long = buildArc(180, 60); // ~1.26 km of arc
    const short = buildArc(45, 15); // ~0.31 km of the same curve
    const longScore = scoreGeometry(long);
    const shortScore = scoreGeometry(short);

    expect(Math.abs(shortScore.debugInfo!.degreesPerKm - longScore.debugInfo!.degreesPerKm)).toBeLessThan(20);
    // No per-way lengthFactor: short slice must not be crushed to ~0.4× of long
    expect(shortScore.twistiness).toBeGreaterThan(longScore.twistiness * 0.7);
    expect(shortScore.twistiness).toBeLessThan(longScore.twistiness * 1.3);
  });

  test('calculateWayTwistiness matches geometry scoring', () => {
    const coords = buildRoadByTurns({ lat: 32.7, lon: -116.9 }, 600, [50, -50, 50, -50, 50]);
    const nodeMap = new Map(coords.map((c, i) => [i + 1, c]));
    const nodeIds = coords.map((_, i) => i + 1);
    const viaIds = calc.calculateWayTwistiness(nodeIds, nodeMap);
    const viaGeom = calc.calculateGeometryTwistiness(coords);
    expect(viaIds.twistiness).toBeCloseTo(viaGeom.twistiness, 5);
    expect(viaIds.debugInfo!.degreesPerKm).toBeCloseTo(viaGeom.debugInfo!.degreesPerKm, 5);
  });

  test('returns zero for degenerate geometry', () => {
    expect(calc.calculateGeometryTwistiness([]).twistiness).toBe(0);
    expect(calc.calculateGeometryTwistiness([{ lat: 1, lon: 2 }]).twistiness).toBe(0);
    expect(
      calc.calculateGeometryTwistiness([
        { lat: 1, lon: 2 },
        { lat: 1.01, lon: 2.01 },
      ]).twistiness
    ).toBe(0);
  });
});
