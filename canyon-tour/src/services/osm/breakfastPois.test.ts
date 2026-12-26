import { describe, expect, it } from 'vitest';
import {
  BREAKFAST_POI_RADIUS_METERS,
  buildBreakfastPoiOverpassQuery,
  MAX_BREAKFAST_POI_CENTERS,
  selectBreakfastPoiCenters,
} from './breakfastPois';

describe('selectBreakfastPoiCenters', () => {
  it('caps and dedupes apex centers so 3+ hrs discovery stays lean', () => {
    const centers = [
      { lat: 39.7, lon: -105.2 },
      { lat: 39.701, lon: -105.201 }, // ~near duplicate
      { lat: 39.9, lon: -105.4 },
      { lat: 40.1, lon: -105.0 },
      { lat: 39.5, lon: -104.7 },
      { lat: 39.4, lon: -105.5 },
      { lat: 40.0, lon: -104.5 },
      { lat: 39.8, lon: -104.8 },
      { lat: 39.6, lon: -105.1 },
    ];
    const selected = selectBreakfastPoiCenters(centers);
    expect(selected.length).toBeLessThanOrEqual(MAX_BREAKFAST_POI_CENTERS);
    expect(selected.length).toBeLessThan(centers.length);
    expect(selected[0]).toEqual(centers[0]);
    // Near-duplicate of the first apex must be dropped.
    expect(selected.some(c => c.lat === centers[1].lat && c.lon === centers[1].lon)).toBe(
      false
    );
  });
});

describe('buildBreakfastPoiOverpassQuery', () => {
  it('emits capped around: clauses without a giant metro dump', () => {
    const centers = Array.from({ length: 12 }, (_, i) => ({
      lat: 32.7 + i * 0.15,
      lon: -116.9 - i * 0.1,
    }));
    const query = buildBreakfastPoiOverpassQuery(centers);
    expect(query).toBeTruthy();
    expect(query!).toContain(`(around:${BREAKFAST_POI_RADIUS_METERS},`);
    const aroundCount = (query!.match(/\(around:/g) || []).length;
    // 4 clauses per center (node/way × amenity/shop).
    expect(aroundCount).toBeLessThanOrEqual(MAX_BREAKFAST_POI_CENTERS * 4);
    expect(aroundCount).toBeGreaterThan(0);
  });
});
