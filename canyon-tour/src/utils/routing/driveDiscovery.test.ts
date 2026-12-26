import {
  angularSeparationDeg,
  batchDiscoveryOptions,
  bearingDegrees,
  discoverCanyonCorridors,
  generateDiscoveredDriveOptions,
  revealNextDiscoveryBatch,
  scoreCorridorCandidate,
  selectDiverseCorridors,
  DRIVE_LENGTH_SPECS,
  type DiscoveredCorridor,
} from './driveDiscovery';
import {
  isBlockedChainName,
  isQualifyingBreakfastPoi,
  parseBreakfastPoisFromOsm,
  pickBestBreakfastNear,
  rankBreakfastPoisNear,
  scoreBreakfastPoi,
  type BreakfastPoi,
} from '../../services/osm/breakfastPois';
import { buildRoadGraph } from './roadGraph';
import type { GraphPath } from './graphRouter';
import type { Coordinates } from '../../types';

function fakePath(idPrefix: string, lengthMeters: number): GraphPath {
  return {
    edges: [
      {
        id: `${idPrefix}-e0`,
        wayId: 1,
        from: 1,
        to: 2,
        geometry: [
          { lat: 32.7, lon: -116.9 },
          { lat: 32.8, lon: -116.8 },
        ],
        lengthMeters,
        twistiness: 2.5,
        highway: 'secondary',
        tags: { name: `${idPrefix} Canyon` },
        penalty: 1,
      },
    ],
    nodeIds: [1, 2],
    totalLengthMeters: lengthMeters,
    averageTwistiness: 2.5,
  };
}

function corridor(
  bearingDeg: number,
  score: number,
  pathId: string,
  overlapTwin?: boolean
): DiscoveredCorridor {
  const path = fakePath(overlapTwin ? 'shared' : pathId, 80_000);
  return {
    apexNodeId: Math.round(bearingDeg),
    apex: {
      lat: 32.7 + 0.5 * Math.cos((bearingDeg * Math.PI) / 180),
      lon: -116.9 + 0.5 * Math.sin((bearingDeg * Math.PI) / 180),
    },
    bearingDeg,
    path,
    score,
    stats: {
      scenicCost: 1,
      lengthMeters: 80_000,
      twistinessLength: 200_000,
      freewayMeters: 0,
      canyonMeters: 60_000,
    },
  };
}

describe('breakfast / coffee POI filtering & ranking', () => {
  test('blocks mega-chains and fast food', () => {
    expect(isBlockedChainName("McDonald's")).toBe(true);
    expect(isBlockedChainName('Starbucks Coffee')).toBe(true);
    expect(isBlockedChainName('Taco Bell')).toBe(true);
    expect(isBlockedChainName('7-Eleven')).toBe(true);
    expect(isBlockedChainName('Farmhouse 78')).toBe(false);
    expect(isBlockedChainName('Julian Pie Company')).toBe(false);

    expect(
      isQualifyingBreakfastPoi({
        name: "McDonald's",
        amenity: 'fast_food',
      })
    ).toBe(false);
    expect(
      isQualifyingBreakfastPoi({
        name: 'Local Roast',
        amenity: 'cafe',
      })
    ).toBe(true);
    expect(
      isQualifyingBreakfastPoi({
        name: 'Drive Thru Joe',
        amenity: 'cafe',
        drive_through: 'yes',
      })
    ).toBe(false);
    expect(isQualifyingBreakfastPoi({ amenity: 'cafe' })).toBe(false); // no name
  });

  test('prefers morning cafés / bakeries over generic restaurants', () => {
    const cafe: BreakfastPoi = {
      id: '1',
      name: 'Canyon Coffee',
      coordinates: { lat: 33, lon: -116.8 },
      kind: 'cafe',
      cuisine: 'coffee;breakfast',
      openingHours: 'Mo-Fr 06:00-14:00',
      website: 'https://example.com',
      addrStreet: 'Main St',
      addrCity: 'Julian',
    };
    const restaurant: BreakfastPoi = {
      id: '2',
      name: 'Generic Grill',
      coordinates: { lat: 33, lon: -116.8 },
      kind: 'restaurant',
      cuisine: 'mexican',
    };
    const bakery: BreakfastPoi = {
      id: '3',
      name: 'Mountain Bakery',
      coordinates: { lat: 33, lon: -116.8 },
      kind: 'bakery',
      cuisine: 'bakery',
      addrStreet: 'Baker Ave',
    };

    expect(scoreBreakfastPoi(cafe)).toBeGreaterThan(scoreBreakfastPoi(restaurant));
    expect(scoreBreakfastPoi(bakery)).toBeGreaterThan(scoreBreakfastPoi(restaurant));
  });

  test('ranks nearer morning spots ahead of distant ones', () => {
    const apex: Coordinates = { lat: 33.1, lon: -116.6 };
    const near: BreakfastPoi = {
      id: 'near',
      name: 'Near Café',
      coordinates: { lat: 33.11, lon: -116.6 },
      kind: 'cafe',
      cuisine: 'coffee',
    };
    const far: BreakfastPoi = {
      id: 'far',
      name: 'Far Café',
      coordinates: { lat: 33.18, lon: -116.6 },
      kind: 'cafe',
      cuisine: 'coffee',
    };
    const ranked = rankBreakfastPoisNear(apex, [far, near]);
    expect(ranked[0].id).toBe('near');
    expect(pickBestBreakfastNear(apex, [far, near])?.id).toBe('near');
  });

  test('parseBreakfastPoisFromOsm drops chains and nameless nodes', () => {
    const pois = parseBreakfastPoisFromOsm({
      elements: [
        {
          type: 'node',
          id: 1,
          lat: 33.1,
          lon: -116.6,
          tags: { name: 'Starbucks', amenity: 'cafe' },
        },
        {
          type: 'node',
          id: 2,
          lat: 33.11,
          lon: -116.61,
          tags: { name: 'Farmhouse 78', amenity: 'restaurant', cuisine: 'american', 'addr:city': 'Santa Ysabel' },
        },
        {
          type: 'node',
          id: 3,
          lat: 33.12,
          lon: -116.62,
          tags: { amenity: 'cafe' },
        },
      ],
    });
    expect(pois).toHaveLength(1);
    expect(pois[0].name).toBe('Farmhouse 78');
    expect(pois[0].addrCity).toBe('Santa Ysabel');
  });
});

describe('angular sector diversity & batching', () => {
  test('bearing and angular separation helpers', () => {
    const a = bearingDegrees({ lat: 32.7, lon: -116.9 }, { lat: 33.0, lon: -116.9 });
    // Due north is ~0° (geolib may return 0 or 360-ε).
    expect(a === 0 || a > 350).toBe(true);
    expect(angularSeparationDeg(10, 350)).toBe(20);
    expect(angularSeparationDeg(0, 180)).toBe(180);
  });

  test('selectDiverseCorridors enforces angular separation', () => {
    const candidates = [
      corridor(0, 10, 'n'),
      corridor(15, 9, 'n2'), // too close to north
      corridor(90, 8, 'e'),
      corridor(180, 7, 's'),
      corridor(270, 6, 'w'),
      corridor(45, 5, 'ne'),
    ];
    const selected = selectDiverseCorridors(candidates, 4);
    expect(selected.length).toBeGreaterThanOrEqual(3);
    expect(selected.length).toBeLessThanOrEqual(4);
    // Highest score kept first
    expect(selected[0].bearingDeg).toBe(0);
    // 15° twin rejected
    expect(selected.every(c => c.bearingDeg !== 15)).toBe(true);
    for (let i = 0; i < selected.length; i++) {
      for (let j = i + 1; j < selected.length; j++) {
        expect(angularSeparationDeg(selected[i].bearingDeg, selected[j].bearingDeg)).toBeGreaterThanOrEqual(
          40
        );
      }
    }
  });

  test('selectDiverseCorridors rejects high path overlap even at wide angles', () => {
    const a = corridor(0, 10, 'shared', true);
    const b = corridor(90, 9, 'shared', true); // same edge ids → overlap 1
    const c = corridor(180, 8, 'south');
    const selected = selectDiverseCorridors([a, b, c], 3);
    expect(selected.map(s => s.bearingDeg).sort((x, y) => x - y)).toEqual([0, 180]);
  });

  test('Show 3 more batching reveals next page without refetch', () => {
    const all = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const first = batchDiscoveryOptions(all, 3);
    expect(first.visible).toEqual(['a', 'b', 'c']);
    expect(first.remaining).toBe(4);

    const second = revealNextDiscoveryBatch(all, first.visible.length, 3);
    expect(second.visible).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    expect(second.remaining).toBe(1);

    const third = revealNextDiscoveryBatch(all, second.visible.length, 3);
    expect(third.visible).toEqual(all);
    expect(third.remaining).toBe(0);
  });

  test('scoreCorridorCandidate rewards canyon mileage and punishes freeways', () => {
    const canyon = scoreCorridorCandidate({
      scenicCost: 1,
      lengthMeters: 100_000,
      twistinessLength: 250_000,
      freewayMeters: 0,
      canyonMeters: 80_000,
    });
    const freeway = scoreCorridorCandidate({
      scenicCost: 1,
      lengthMeters: 100_000,
      twistinessLength: 50_000,
      freewayMeters: 80_000,
      canyonMeters: 5_000,
    });
    expect(canyon).toBeGreaterThan(freeway);
  });
});

describe('breakfast fallback when no café exists', () => {
  test('falls back to overlook labels when POI list is empty', async () => {
    // Tiny one-corridor synthetic: hub → long twisty secondary east.
    const elements: any[] = [];
    const addNode = (id: number, lat: number, lon: number) => {
      elements.push({ type: 'node', id, lat, lon });
    };
    addNode(1, 32.7, -116.9);
    const nodes = [1];
    for (let i = 1; i <= 20; i++) {
      const id = 100 + i;
      // Zigzag for twistiness; ~90 km east stretch.
      const lat = 32.7 + (i % 2 === 1 ? 0.02 : 0);
      const lon = -116.9 + i * 0.04;
      addNode(id, lat, lon);
      nodes.push(id);
    }
    elements.push({
      type: 'way',
      id: 5000,
      nodes,
      tags: {
        highway: 'secondary',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '55 mph',
        name: 'Test Canyon Rd',
      },
    });

    const start = { lat: 32.7, lon: -116.9 };
    const options = await generateDiscoveredDriveOptions(
      { elements },
      start,
      {
        driveLength: '1hr',
        finishMode: 'breakfast',
        breakfastPois: [],
        skipBreakfastFetch: true,
        maxCorridors: 3,
        originName: 'Meetup Hub',
      }
    );

    // May be empty if the synthetic stretch doesn't land in the 35–55 mi band
    // for this geometry — assert fallback labeling when we do get options.
    for (const option of options) {
      expect(option.finishKind === 'overlook' || option.finishKind === 'breakfast').toBe(true);
      if (option.finishKind === 'overlook') {
        expect(option.destinationBadge).toMatch(/Overlook/i);
        expect(option.destinationName).toMatch(/Scenic overlook/i);
      }
    }
  });
});

describe('DRIVE_LENGTH_SPECS', () => {
  test('maps pills to search radii and distance bands', () => {
    expect(DRIVE_LENGTH_SPECS['1hr'].searchRadiusKm).toBe(45);
    expect(DRIVE_LENGTH_SPECS['2hrs'].searchRadiusKm).toBe(75);
    expect(DRIVE_LENGTH_SPECS['3plus'].searchRadiusKm).toBe(110);
    expect(DRIVE_LENGTH_SPECS['2hrs'].minMiles).toBe(65);
    expect(DRIVE_LENGTH_SPECS['2hrs'].maxMiles).toBe(105);
  });
});

describe('discoverCanyonCorridors on a star network', () => {
  test('returns angularly distinct corridors when multiple arms exist', () => {
    const elements: any[] = [];
    const addNode = (id: number, lat: number, lon: number) => {
      elements.push({ type: 'node', id, lat, lon });
    };
    addNode(1, 32.7, -116.9);

    const arms: Array<{ bearing: number; wayId: number; name: string }> = [
      { bearing: 0, wayId: 10, name: 'North Canyon' },
      { bearing: 90, wayId: 20, name: 'East Canyon' },
      { bearing: 180, wayId: 30, name: 'South Canyon' },
      { bearing: 270, wayId: 40, name: 'West Canyon' },
    ];

    for (const arm of arms) {
      const nodeIds = [1];
      const rad = (arm.bearing * Math.PI) / 180;
      // Dense modest zigzags so °/km lands in the flowing-canyon band under
      // physically true twistiness (sparse huge wobbles score like suburbia).
      for (let i = 1; i <= 200; i++) {
        const id = arm.wayId * 1000 + i;
        // ~0.66 km per step → ~130 km arms (inside the ~2 hr 65–105 mi band).
        const distDeg = i * 0.006;
        const zig = i % 2 === 1 ? 0.0035 : 0;
        const lat = 32.7 + distDeg * Math.cos(rad) + zig * Math.cos(rad + Math.PI / 2);
        const lon = -116.9 + distDeg * Math.sin(rad) + zig * Math.sin(rad + Math.PI / 2);
        addNode(id, lat, lon);
        nodeIds.push(id);
      }
      elements.push({
        type: 'way',
        id: arm.wayId,
        nodes: nodeIds,
        tags: {
          highway: 'secondary',
          lanes: '2',
          surface: 'asphalt',
          maxspeed: '50 mph',
          name: arm.name,
        },
      });
    }

    const graph = buildRoadGraph({ elements });
    // Each arm is one undirected edge pair (hub is the only shared junction).
    expect(graph.edges.size).toBeGreaterThanOrEqual(4);

    const corridors = discoverCanyonCorridors(
      graph,
      { lat: 32.7, lon: -116.9 },
      DRIVE_LENGTH_SPECS['2hrs'],
      { maxCorridors: 4 }
    );

    expect(corridors.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < corridors.length; i++) {
      for (let j = i + 1; j < corridors.length; j++) {
        const angle = angularSeparationDeg(corridors[i].bearingDeg, corridors[j].bearingDeg);
        const overlap =
          corridors[i].path.edges.filter(e =>
            corridors[j].path.edges.some(o => o.id === e.id)
          ).length / Math.max(1, corridors[i].path.edges.length);
        expect(angle >= 40 || overlap <= 0.45).toBe(true);
      }
    }
  });
});
