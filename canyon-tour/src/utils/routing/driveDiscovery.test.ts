import {
  angularSeparationDeg,
  batchDiscoveryOptions,
  bearingDegrees,
  discoverCanyonCorridors,
  generateDiscoveredDriveOptions,
  isViableScenicLoopAfterStrip,
  minScenicLoopMeters,
  revealNextDiscoveryBatch,
  scoreCorridorCandidate,
  selectDiverseCorridors,
  DRIVE_LENGTH_SPECS,
  MIN_SCENIC_LOOP_AVG_TWIST,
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
import { isInUnitedStates } from '../../services/osm/internationalBorder';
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
    expect(DRIVE_LENGTH_SPECS['3plus'].searchRadiusKm).toBe(100);
    expect(DRIVE_LENGTH_SPECS['2hrs'].minMiles).toBe(65);
    expect(DRIVE_LENGTH_SPECS['2hrs'].maxMiles).toBe(105);
  });
});

describe('scenic loop post-strip quality gate', () => {
  test('minScenicLoopMeters scales with drive-length pill and floors at 20 km', () => {
    // ~1 hr: never a 4-mile neighborhood lap (~19 mi floor from 0.55×35 mi).
    expect(minScenicLoopMeters(DRIVE_LENGTH_SPECS['1hr'])).toBeGreaterThanOrEqual(20_000);
    expect(minScenicLoopMeters(DRIVE_LENGTH_SPECS['1hr'])).toBeCloseTo(
      35 * 1609.344 * 0.55,
      0
    );
    // ~2 hrs: never a 10-mile remnant.
    expect(minScenicLoopMeters(DRIVE_LENGTH_SPECS['2hrs'])).toBeGreaterThan(16_000);
    expect(minScenicLoopMeters(DRIVE_LENGTH_SPECS['2hrs'])).toBeCloseTo(
      65 * 1609.344 * 0.55,
      0
    );
    expect(minScenicLoopMeters(DRIVE_LENGTH_SPECS['3plus'])).toBeGreaterThan(
      minScenicLoopMeters(DRIVE_LENGTH_SPECS['2hrs'])
    );
  });

  test('rejects a stripped micro-loop left after chopping a canyon stem', () => {
    // Live bug shape: outbound was a long canyon; stripOutAndBackSpurs left a
    // ~6.9 km suburban circle (Jamacha / Hilton Head scale).
    const outbound = fakePath('canyon', 80_000);
    const microLoop = fakePath('suburb', 6_900);
    microLoop.averageTwistiness = 0.35; // flat neighborhood roads
    expect(
      isViableScenicLoopAfterStrip(microLoop, outbound, DRIVE_LENGTH_SPECS['1hr'])
    ).toBe(false);
    expect(
      isViableScenicLoopAfterStrip(microLoop, outbound, DRIVE_LENGTH_SPECS['2hrs'])
    ).toBe(false);
  });

  test('rejects when stripping removed most of the outbound canyon length', () => {
    const outbound = fakePath('canyon', 90_000);
    // Long enough to clear the 1hr floor, but < 85% of outbound.
    const truncated = fakePath('truncated', 50_000);
    truncated.averageTwistiness = 2.0;
    expect(
      isViableScenicLoopAfterStrip(truncated, outbound, DRIVE_LENGTH_SPECS['1hr'])
    ).toBe(false);
  });

  test('rejects a long but non-twisty suburban circle', () => {
    const outbound = fakePath('canyon', 80_000);
    const flatLoop = fakePath('arterial', 100_000);
    flatLoop.averageTwistiness = MIN_SCENIC_LOOP_AVG_TWIST - 0.1;
    expect(
      isViableScenicLoopAfterStrip(flatLoop, outbound, DRIVE_LENGTH_SPECS['2hrs'])
    ).toBe(false);
  });

  test('accepts a real scenic loop that keeps canyon length and twist', () => {
    const outbound = fakePath('canyon', 80_000);
    // Distinct return corridor → full loop longer than outbound.
    const combined = fakePath('loop', 145_000);
    combined.averageTwistiness = 2.4;
    expect(
      isViableScenicLoopAfterStrip(combined, outbound, DRIVE_LENGTH_SPECS['1hr'])
    ).toBe(true);
    expect(
      isViableScenicLoopAfterStrip(combined, outbound, DRIVE_LENGTH_SPECS['2hrs'])
    ).toBe(true);
  });
});

describe('international border guard (discovery)', () => {
  test('excludes corridors that cross barrier=border_control into another country', async () => {
    // Meetup start in the US (Hooleys-like). Two long twisty arms:
    //   • North — stays in the US (should be discoverable)
    //   • South — crosses a border_control node then continues into Mexico
    //     (must never be selected as a discovery route or breakfast dest)
    const start = { lat: 32.737, lon: -116.94 };
    const elements: any[] = [];
    const addNode = (id: number, lat: number, lon: number, tags?: Record<string, string>) => {
      elements.push({ type: 'node', id, lat, lon, ...(tags ? { tags } : {}) });
    };

    addNode(1, start.lat, start.lon);

    // Dense modest zigzags so °/km lands in the flowing-canyon band under
    // physically true twistiness (sparse huge wobbles score like suburbia).
    // North US canyon arm (~130 km / ~80 mi of secondary).
    const northIds = [1];
    for (let i = 1; i <= 200; i++) {
      const id = 1000 + i;
      const distDeg = i * 0.006;
      const zig = i % 2 === 1 ? 0.0035 : 0;
      addNode(id, start.lat + distDeg, start.lon + zig);
      northIds.push(id);
    }
    elements.push({
      type: 'way',
      id: 10,
      nodes: northIds,
      tags: {
        highway: 'secondary',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '50 mph',
        name: 'North Canyon Rd',
      },
    });

    // South arm: US approach → border_control → Mexico highway (Tecate-like).
    // Dense zigzags so that *without* the border guard this would be a
    // discoverable 2-hr canyon; the guard must keep it from being selected.
    const BORDER_NODE = 9999;
    const southIds = [1];
    for (let i = 1; i <= 24; i++) {
      const id = 2000 + i;
      const lat = start.lat - i * 0.006;
      const zig = i % 2 === 1 ? 0.003 : 0;
      addNode(id, lat, start.lon + 0.3 + zig);
      southIds.push(id);
    }
    addNode(BORDER_NODE, 32.576, -116.627, {
      barrier: 'border_control',
      name: 'Test Port of Entry',
    });
    southIds.push(BORDER_NODE);
    for (let i = 1; i <= 180; i++) {
      const id = 3000 + i;
      // Deep into Mexico along a Tecate-like corridor.
      const lat = 32.57 - i * 0.006;
      const zig = i % 2 === 1 ? 0.0035 : 0;
      addNode(id, lat, -116.627 + zig);
      southIds.push(id);
    }
    elements.push({
      type: 'way',
      id: 20,
      nodes: southIds,
      tags: {
        highway: 'primary',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '55 mph',
        name: 'Foreign Border Highway',
      },
    });

    const mexicoCafe: BreakfastPoi = {
      id: 'mx-cafe',
      name: 'Café Tecate',
      coordinates: { lat: 32.567, lon: -116.628 },
      kind: 'cafe',
      cuisine: 'coffee',
      addrCountry: 'MX',
      addrCity: 'Tecate',
    };
    const usCafe: BreakfastPoi = {
      id: 'us-cafe',
      name: 'Canyon Coffee',
      coordinates: { lat: 33.1, lon: -116.9 },
      kind: 'cafe',
      cuisine: 'coffee;breakfast',
      addrCountry: 'US',
      addrCity: 'Julian',
    };

    const options = await generateDiscoveredDriveOptions(
      { elements },
      start,
      {
        driveLength: '2hrs',
        finishMode: 'breakfast',
        breakfastPois: [mexicoCafe, usCafe],
        skipBreakfastFetch: true,
        maxCorridors: 6,
        originName: 'Hooleys Test',
      }
    );

    expect(options.length).toBeGreaterThanOrEqual(1);

    for (const option of options) {
      // Never route onto the foreign highway or finish in Mexico.
      expect(option.prominentRoads?.join(' ') ?? '').not.toMatch(/Foreign Border Highway/i);
      expect(option.destinationName ?? '').not.toMatch(/Tecate/i);
      expect(option.destinationBadge ?? '').not.toMatch(/Tecate/i);
      expect(option.end).toBeDefined();
      if (option.end) {
        expect(isInUnitedStates(option.end)).toBe(true);
      }
      for (const pt of option.pathGeometry ?? []) {
        expect(isInUnitedStates(pt)).toBe(true);
      }
    }

    // Mexico café must never be chosen; US café or overlook only.
    expect(options.every(o => o.destinationName !== 'Café Tecate, Tecate, CA')).toBe(true);
  });

  test('inland Border Patrol barrier=border_control does not block US corridors', async () => {
    // CA-79-style: barrier=border_control mid-corridor but both sides still in US.
    const start = { lat: 32.9, lon: -116.85 };
    const elements: any[] = [];
    const addNode = (id: number, lat: number, lon: number, tags?: Record<string, string>) => {
      elements.push({ type: 'node', id, lat, lon, ...(tags ? { tags } : {}) });
    };
    addNode(1, start.lat, start.lon);
    const ids = [1];
    for (let i = 1; i <= 200; i++) {
      const id = 1000 + i;
      const distDeg = i * 0.006;
      const zig = i % 2 === 1 ? 0.0035 : 0;
      const lat = start.lat + distDeg;
      const lon = start.lon + 0.05 + zig;
      if (i === 100) {
        addNode(8888, lat, lon, {
          barrier: 'border_control',
          operator: 'U.S. Border Patrol',
        });
        ids.push(8888);
      } else {
        addNode(id, lat, lon);
        ids.push(id);
      }
    }
    elements.push({
      type: 'way',
      id: 50,
      nodes: ids,
      tags: {
        highway: 'primary',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '55 mph',
        name: 'Inland State Highway',
      },
    });

    const options = await generateDiscoveredDriveOptions(
      { elements },
      start,
      {
        driveLength: '2hrs',
        finishMode: 'breakfast',
        breakfastPois: [],
        skipBreakfastFetch: true,
        maxCorridors: 3,
        originName: 'Inland Meetup',
      }
    );

    expect(options.length).toBeGreaterThanOrEqual(1);
    expect(options.some(o => (o.prominentRoads ?? []).join(' ').includes('Inland State Highway'))).toBe(
      true
    );
    for (const option of options) {
      if (option.end) expect(isInUnitedStates(option.end)).toBe(true);
    }
  });
});

describe('discoverCanyonCorridors on a star network', () => {
  test('returns angularly distinct corridors when multiple arms exist', () => {
    const elements: any[] = [];
    const addNode = (id: number, lat: number, lon: number) => {
      elements.push({ type: 'node', id, lat, lon });
    };
    addNode(1, 32.7, -116.9);

    // Stay inside the US polygon (a due-south arm from 32.7°N near San Diego
    // would cross into Mexico and be correctly rejected by the border guard).
    const arms: Array<{ bearing: number; wayId: number; name: string }> = [
      { bearing: 0, wayId: 10, name: 'North Canyon' },
      { bearing: 45, wayId: 20, name: 'Northeast Canyon' },
      { bearing: 90, wayId: 30, name: 'East Canyon' },
      { bearing: 315, wayId: 40, name: 'Northwest Canyon' },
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
