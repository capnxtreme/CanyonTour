import { describe, expect, it } from 'vitest';
import {
  buildRotatedCorridorPolygon,
  CORRIDOR_END_CAP_M,
  CORRIDOR_HALF_WIDTH_FRACTION,
  CORRIDOR_HALF_WIDTH_MAX_M,
  CORRIDOR_HALF_WIDTH_MIN_M,
  pointInPolygon,
} from './corridorPolygon';
import { calculateDistance } from '../../utils/routing/geoUtils';

/** Hooley's Public House → Wynola (gold-standard corridor). */
const HOOLEYS = { lat: 32.7435, lon: -116.9355 };
const WYNOLA = { lat: 33.0985, lon: -116.6445 };

/** Sample points along the scenic canyon drive that must stay inside. */
const INSIDE_POINTS = {
  start: HOOLEYS,
  end: WYNOLA,
  // Mid-chord (should always be inside).
  midChord: {
    lat: (HOOLEYS.lat + WYNOLA.lat) / 2,
    lon: (HOOLEYS.lon + WYNOLA.lon) / 2,
  },
  // Bowed south/east of the chord — Lyons Valley / Japatul / Sunrise.
  lyonsValley: { lat: 32.705, lon: -116.79 },
  japatulValley: { lat: 32.78, lon: -116.70 },
  oldHwy80: { lat: 32.85, lon: -116.62 },
  // Sunrise Hwy (S1) near I-8 / Pine Valley — ~25 km off-chord.
  sunriseHwy: { lat: 32.837, lon: -116.527 },
  // Mount Laguna overlook on S1 — ~32 km off-chord (near half-width cap).
  sunriseLaguna: { lat: 32.872, lon: -116.419 },
  dehesaRd: { lat: 32.78, lon: -116.86 },
  bannerRd: { lat: 33.05, lon: -116.55 },
  wynolaRd: { lat: 33.09, lon: -116.64 },
};

/** Dense urban / coast points that the AABB scooped but the corridor must drop. */
const OUTSIDE_POINTS = {
  downtownSanDiego: { lat: 32.7157, lon: -117.1611 },
  chulaVista: { lat: 32.6401, lon: -117.0842 },
  escondido: { lat: 33.1192, lon: -117.0861 },
  laJollaCoast: { lat: 32.8328, lon: -117.2713 },
};

describe('buildRotatedCorridorPolygon', () => {
  it('builds a closed 5-vertex ring oriented along start→end', () => {
    const corridor = buildRotatedCorridorPolygon(HOOLEYS, WYNOLA);
    expect(corridor.ring).toHaveLength(5);
    expect(corridor.ring[0]).toEqual(corridor.ring[4]);
    expect(corridor.overpassPolyFilter).toMatch(/^poly:"[\d.\-\s]+"$/);
    expect(corridor.overpassPolyFilter.split(' ').length).toBeGreaterThanOrEqual(8);
  });

  it('clamps half-width to the scenic range for Hooleys→Wynola', () => {
    const corridor = buildRotatedCorridorPolygon(HOOLEYS, WYNOLA);
    const chord = calculateDistance(HOOLEYS, WYNOLA);
    const expected = Math.min(
      Math.max(chord * CORRIDOR_HALF_WIDTH_FRACTION, CORRIDOR_HALF_WIDTH_MIN_M),
      CORRIDOR_HALF_WIDTH_MAX_M
    );
    expect(corridor.halfWidthMeters).toBeCloseTo(expected, 0);
    expect(corridor.halfWidthMeters).toBeGreaterThanOrEqual(CORRIDOR_HALF_WIDTH_MIN_M);
    expect(corridor.halfWidthMeters).toBeLessThanOrEqual(CORRIDOR_HALF_WIDTH_MAX_M);
    expect(corridor.chordMeters).toBeCloseTo(chord, 0);
  });

  it('keeps endpoints, mid-chord, and bowed canyon roads inside', () => {
    const { ring } = buildRotatedCorridorPolygon(HOOLEYS, WYNOLA);
    for (const [name, point] of Object.entries(INSIDE_POINTS)) {
      expect(pointInPolygon(point, ring), `${name} should be inside`).toBe(true);
    }
  });

  it('excludes downtown San Diego, Chula Vista, Escondido, and the coast', () => {
    const { ring } = buildRotatedCorridorPolygon(HOOLEYS, WYNOLA);
    for (const [name, point] of Object.entries(OUTSIDE_POINTS)) {
      expect(pointInPolygon(point, ring), `${name} should be outside`).toBe(false);
    }
  });

  it('extends the end cap so a point beyond Wynola along the chord stays inside', () => {
    const { ring, chordMeters } = buildRotatedCorridorPolygon(HOOLEYS, WYNOLA);
    // ~8 km past Wynola toward the same bearing (within 12.5 km end-cap).
    const frac = (chordMeters + 8_000) / chordMeters;
    const beyondEnd = {
      lat: HOOLEYS.lat + (WYNOLA.lat - HOOLEYS.lat) * frac,
      lon: HOOLEYS.lon + (WYNOLA.lon - HOOLEYS.lon) * frac,
    };
    expect(pointInPolygon(beyondEnd, ring)).toBe(true);
    expect(CORRIDOR_END_CAP_M).toBeGreaterThan(8_000);
  });

  it('rejects identical start/end', () => {
    expect(() => buildRotatedCorridorPolygon(HOOLEYS, HOOLEYS)).toThrow(/distinct/i);
  });

  it('keeps the Mount Laguna / Sunrise connector inside Hooleys→Farmhouse 78', () => {
    // Farmhouse chord is shorter/ differently oriented than Wynola: the Old
    // Hwy 80 → Sunrise gap (~34.5 km off-chord) must stay fetchable or the
    // Sunrise Highway corridor option disappears.
    const FARMHOUSE = { lat: 33.1095066, lon: -116.6744559 };
    const HOOLEYS_LIVE = { lat: 32.7371474, lon: -116.939942 };
    const { ring, halfWidthMeters } = buildRotatedCorridorPolygon(
      HOOLEYS_LIVE,
      FARMHOUSE
    );
    expect(halfWidthMeters).toBeGreaterThan(34_500);
    expect(pointInPolygon({ lat: 32.863, lon: -116.42 }, ring)).toBe(true);
    expect(pointInPolygon({ lat: 32.872, lon: -116.419 }, ring)).toBe(true);
  });
});

describe('pointInPolygon', () => {
  it('handles a simple axis-aligned square', () => {
    const square = [
      { lat: 0, lon: 0 },
      { lat: 0, lon: 2 },
      { lat: 2, lon: 2 },
      { lat: 2, lon: 0 },
      { lat: 0, lon: 0 },
    ];
    expect(pointInPolygon({ lat: 1, lon: 1 }, square)).toBe(true);
    expect(pointInPolygon({ lat: 3, lon: 1 }, square)).toBe(false);
  });
});
