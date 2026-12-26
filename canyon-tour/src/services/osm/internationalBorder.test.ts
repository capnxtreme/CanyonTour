import { describe, expect, test } from 'vitest';
import {
  breakfastPoiInStartingCountry,
  collectBorderFeatureNodeIds,
  collectInternationalCrossingNodeIds,
  filterOsmToStartingCountry,
  inferStartingCountry,
  isInStartingCountry,
  isInUnitedStates,
  isInternationalBorderFeature,
  normalizeCountryCode,
  pathStaysInStartingCountry,
  splitNodeChainAtBarriers,
} from './internationalBorder';

const HOOLEYS = { lat: 32.7371474, lon: -116.939942 };
const TECATE_MX = { lat: 32.567, lon: -116.628 };
const CARRETERA_TECATE = { lat: 32.5295, lon: -116.6305 };
const JULIAN = { lat: 33.078, lon: -116.602 };
const SEATTLE = { lat: 47.6, lon: -122.3 };
const TIJUANA = { lat: 32.52, lon: -117.02 };
const VANCOUVER_BC = { lat: 49.28, lon: -123.12 };

describe('isInternationalBorderFeature', () => {
  test('detects barrier=border_control, amenity=customs, border_type=nation', () => {
    expect(isInternationalBorderFeature({ barrier: 'border_control' })).toBe(true);
    expect(isInternationalBorderFeature({ amenity: 'customs' })).toBe(true);
    expect(isInternationalBorderFeature({ border_type: 'nation' })).toBe(true);
    expect(isInternationalBorderFeature({ barrier: 'gate' })).toBe(false);
    expect(isInternationalBorderFeature({ highway: 'primary' })).toBe(false);
    expect(isInternationalBorderFeature(null)).toBe(false);
  });
});

describe('normalizeCountryCode', () => {
  test('maps common OSM country labels to ISO codes', () => {
    expect(normalizeCountryCode('US')).toBe('US');
    expect(normalizeCountryCode('USA')).toBe('US');
    expect(normalizeCountryCode('United States')).toBe('US');
    expect(normalizeCountryCode('MX')).toBe('MX');
    expect(normalizeCountryCode('Mexico')).toBe('MX');
    expect(normalizeCountryCode('Canada')).toBe('CA');
    expect(normalizeCountryCode('')).toBeNull();
    expect(normalizeCountryCode(undefined)).toBeNull();
  });
});

describe('compact US country polygon', () => {
  test('keeps San Diego meetups and canyon towns inside; Mexico / Canada outside', () => {
    expect(isInUnitedStates(HOOLEYS)).toBe(true);
    expect(isInUnitedStates(JULIAN)).toBe(true);
    expect(isInUnitedStates(SEATTLE)).toBe(true);
    expect(isInUnitedStates(TECATE_MX)).toBe(false);
    expect(isInUnitedStates(CARRETERA_TECATE)).toBe(false);
    expect(isInUnitedStates(TIJUANA)).toBe(false);
    expect(isInUnitedStates(VANCOUVER_BC)).toBe(false);

    expect(inferStartingCountry(HOOLEYS)).toBe('US');
    expect(isInStartingCountry(HOOLEYS, JULIAN)).toBe(true);
    expect(isInStartingCountry(HOOLEYS, TECATE_MX)).toBe(false);
  });
});

describe('border crossing node collection', () => {
  test('collects barrier nodes and severs only true international crossings', () => {
    // Inland Border Patrol checkpoint (still inside US on both sides).
    const inlandBarrier = 9001;
    // True Tecate-style crossing: US approach → barrier → Mexico road.
    const intlBarrier = 9002;
    const osmData = {
      elements: [
        { type: 'node', id: 1, lat: 32.74, lon: -116.94 },
        { type: 'node', id: inlandBarrier, lat: 33.36, lon: -116.75, tags: { barrier: 'border_control' } },
        { type: 'node', id: 2, lat: 33.37, lon: -116.75 },
        { type: 'node', id: 10, lat: 32.58, lon: -116.63 },
        {
          type: 'node',
          id: intlBarrier,
          lat: 32.576,
          lon: -116.627,
          tags: { barrier: 'border_control', name: 'Tecate Port of Entry' },
        },
        { type: 'node', id: 11, lat: 32.53, lon: -116.63 }, // Mexico
        {
          type: 'way',
          id: 100,
          nodes: [1, inlandBarrier, 2],
          tags: { highway: 'primary', name: 'Inland Highway' },
        },
        {
          type: 'way',
          id: 200,
          nodes: [10, intlBarrier, 11],
          tags: { highway: 'primary', name: 'Border Highway' },
        },
      ],
    };

    const allBarriers = collectBorderFeatureNodeIds(osmData);
    expect(allBarriers.has(inlandBarrier)).toBe(true);
    expect(allBarriers.has(intlBarrier)).toBe(true);

    const crossings = collectInternationalCrossingNodeIds(osmData, HOOLEYS);
    expect(crossings.has(intlBarrier)).toBe(true);
    expect(crossings.has(inlandBarrier)).toBe(false);
  });

  test('splitNodeChainAtBarriers disconnects US and foreign sides', () => {
    const chunks = splitNodeChainAtBarriers([1, 2, 3, 99, 4, 5], new Set([99]));
    expect(chunks).toEqual([
      [1, 2, 3],
      [4, 5],
    ]);
  });
});

describe('filterOsmToStartingCountry', () => {
  test('drops ways whose geometry leaves the starting country', () => {
    const osmData = {
      elements: [
        { type: 'node', id: 1, lat: 32.74, lon: -116.94 },
        { type: 'node', id: 2, lat: 32.73, lon: -116.9 },
        { type: 'node', id: 3, lat: 32.53, lon: -116.63 }, // Mexico
        {
          type: 'way',
          id: 10,
          nodes: [1, 2],
          tags: { highway: 'secondary', name: 'US Canyon' },
        },
        {
          type: 'way',
          id: 20,
          nodes: [2, 3],
          tags: { highway: 'primary', name: 'Into Mexico' },
        },
      ],
    };
    const filtered = filterOsmToStartingCountry(osmData, HOOLEYS);
    const wayIds = filtered.elements.filter(e => e.type === 'way').map(e => e.id);
    expect(wayIds).toEqual([10]);
  });
});

describe('path + breakfast country guards', () => {
  test('pathStaysInStartingCountry rejects geometry that dips into Mexico', () => {
    expect(
      pathStaysInStartingCountry(HOOLEYS, [
        { lat: 32.74, lon: -116.94 },
        { lat: 32.7, lon: -116.8 },
        JULIAN,
      ])
    ).toBe(true);
    expect(
      pathStaysInStartingCountry(HOOLEYS, [
        { lat: 32.74, lon: -116.94 },
        CARRETERA_TECATE,
      ])
    ).toBe(false);
  });

  test('breakfastPoiInStartingCountry rejects foreign addr:country and coords', () => {
    expect(
      breakfastPoiInStartingCountry(HOOLEYS, {
        coordinates: JULIAN,
        addrCountry: 'US',
      })
    ).toBe(true);
    expect(
      breakfastPoiInStartingCountry(HOOLEYS, {
        coordinates: TECATE_MX,
        addrCountry: 'MX',
      })
    ).toBe(false);
    expect(
      breakfastPoiInStartingCountry(HOOLEYS, {
        coordinates: TECATE_MX,
      })
    ).toBe(false);
  });
});
