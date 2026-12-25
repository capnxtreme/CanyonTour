import {
  edgeCost,
  edgeTravelTimeSeconds,
  twistinessSpeedFactor,
  findBestPath,
  findFastestPath,
  CORE_SCENIC_PROFILE,
  pathUsesMotorwayEdges,
  scenicPathAvoidsHighways,
  roadContinuityKey,
  continuitySwitchPenaltyMeters,
  scenicFrictionScale,
} from './graphRouter';
import { buildRoadGraph, GraphEdge } from './roadGraph';
import {
  buildScenicWithHighwayBypass,
  buildArterialVsSuburbanZigZagNetwork,
  buildRuralCanyonVsHighwayNetwork,
  NODE_A_ID,
  NODE_B_ID,
} from '../../testUtils/syntheticOsm';

function makeEdge(overrides: Partial<GraphEdge> & Pick<GraphEdge, 'twistiness' | 'lengthMeters' | 'highway'>): GraphEdge {
  return {
    id: 'e1',
    wayId: 1,
    from: 1,
    to: 2,
    geometry: [
      { lat: 32.7, lon: -116.9 },
      { lat: 32.7, lon: -116.89 },
    ],
    tags: { highway: overrides.highway, lanes: '2', surface: 'asphalt' },
    penalty: 0,
    ...overrides,
  };
}

describe('edgeCost', () => {
  const twisty = CORE_SCENIC_PROFILE;

  test('does not apply straight-road penalty to short junction stubs', () => {
    const shortStraight = makeEdge({
      twistiness: 0.1,
      lengthMeters: 200,
      highway: 'secondary',
    });
    const longStraight = makeEdge({
      twistiness: 0.1,
      lengthMeters: 2000,
      highway: 'secondary',
    });

    const shortCostPerM = edgeCost(shortStraight, twisty) / shortStraight.lengthMeters;
    const longCostPerM = edgeCost(longStraight, twisty) / longStraight.lengthMeters;

    // Short stubs are neutral on straightness; long straight secondaries stay penalized.
    expect(shortCostPerM).toBeLessThan(longCostPerM);
  });

  test('still discounts high-twistiness secondary roads heavily', () => {
    const twistySecondary = makeEdge({
      twistiness: 3.5,
      lengthMeters: 3000,
      highway: 'secondary',
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', maxspeed: '45 mph' },
    });
    const boringPrimary = makeEdge({
      twistiness: 0.2,
      lengthMeters: 3000,
      highway: 'primary',
      tags: { highway: 'primary', lanes: '2', surface: 'asphalt', maxspeed: '55 mph' },
    });

    expect(edgeCost(twistySecondary, twisty)).toBeLessThan(edgeCost(boringPrimary, twisty) * 0.6);
  });

  test('treats twisty tertiary roads as scenic (Wynola-class)', () => {
    const tertiary = makeEdge({
      twistiness: 3.2,
      lengthMeters: 4000,
      highway: 'tertiary',
      tags: { highway: 'tertiary', lanes: '2', surface: 'asphalt', maxspeed: '30 mph' },
    });
    const primary = makeEdge({
      twistiness: 0.5,
      lengthMeters: 4000,
      highway: 'primary',
      tags: { highway: 'primary', lanes: '2', surface: 'asphalt', maxspeed: '55 mph' },
    });

    expect(edgeCost(tertiary, twisty)).toBeLessThan(edgeCost(primary, twisty));
  });

  test('discounts high-twist canyon secondaries far below mild-twist parallels', () => {
    // Models Lyons Valley (twist ~3.8) vs Dehesa (twist ~1.4): cost/m on the
    // canyon must be low enough that a ~2× longer corridor can still win.
    const longCanyon = makeEdge({
      twistiness: 3.77,
      lengthMeters: 12400,
      highway: 'secondary',
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', maxspeed: '40 mph' },
    });
    const shortParallel = makeEdge({
      twistiness: 1.4,
      lengthMeters: 6000,
      highway: 'secondary',
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', maxspeed: '45 mph' },
    });

    const canyonPerM = edgeCost(longCanyon, twisty) / longCanyon.lengthMeters;
    const parallelPerM = edgeCost(shortParallel, twisty) / shortParallel.lengthMeters;
    expect(canyonPerM).toBeLessThan(parallelPerM * 0.55);
  });

  test('penalizes low-twist tertiary shortcuts relative to canyon approaches', () => {
    const skylineLike = makeEdge({
      twistiness: 0.8,
      lengthMeters: 5000,
      highway: 'tertiary',
      tags: { highway: 'tertiary', lanes: '2', surface: 'asphalt' },
    });
    const jamulLike = makeEdge({
      twistiness: 1.5,
      lengthMeters: 5000,
      highway: 'tertiary',
      tags: { highway: 'tertiary', lanes: '2', surface: 'asphalt' },
    });

    expect(edgeCost(skylineLike, twisty)).toBeGreaterThan(edgeCost(jamulLike, twisty));
  });
});

describe('unclassified narrow-lane penalty', () => {
  test('unclassified without lanes≥2 costs far more than a 2-lane secondary', () => {
    const narrowUnclassified = makeEdge({
      twistiness: 2.5,
      lengthMeters: 5000,
      highway: 'unclassified',
      tags: { highway: 'unclassified', surface: 'asphalt' },
    });
    const twoLaneSecondary = makeEdge({
      twistiness: 2.5,
      lengthMeters: 5000,
      highway: 'secondary',
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', maxspeed: '45 mph' },
    });
    expect(edgeCost(narrowUnclassified, CORE_SCENIC_PROFILE)).toBeGreaterThan(
      edgeCost(twoLaneSecondary, CORE_SCENIC_PROFILE) * 2
    );
  });

  test('unclassified with lanes=2 is not massively penalized', () => {
    const marked = makeEdge({
      twistiness: 2.5,
      lengthMeters: 5000,
      highway: 'unclassified',
      tags: { highway: 'unclassified', lanes: '2', surface: 'asphalt' },
    });
    const unmarked = makeEdge({
      twistiness: 2.5,
      lengthMeters: 5000,
      highway: 'unclassified',
      tags: { highway: 'unclassified', surface: 'asphalt' },
    });
    expect(edgeCost(unmarked, CORE_SCENIC_PROFILE)).toBeGreaterThan(
      edgeCost(marked, CORE_SCENIC_PROFILE) * 2
    );
  });
});

describe('twistinessSpeedFactor / edgeTravelTimeSeconds', () => {
  test('high-twistiness roads have slower effective speed than straight roads of the same class', () => {
    expect(twistinessSpeedFactor(0.5)).toBe(1);
    expect(twistinessSpeedFactor(1.2)).toBe(1);
    // Canyon-class slowdown is stronger than the old ~0.55 floor.
    expect(twistinessSpeedFactor(3.5, 'secondary')).toBeLessThan(0.6);
    expect(twistinessSpeedFactor(3.5, 'secondary')).toBeGreaterThan(0.35);
    expect(twistinessSpeedFactor(4, 'tertiary')).toBeCloseTo(0.4, 1);

    const straight = makeEdge({
      twistiness: 0.2,
      lengthMeters: 5000,
      highway: 'secondary',
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', maxspeed: '45 mph' },
    });
    const twisty = makeEdge({
      twistiness: 3.5,
      lengthMeters: 5000,
      highway: 'secondary',
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', maxspeed: '45 mph' },
    });

    // Same tagged speed + length → twisty canyon takes longer (Google ~20–28 mph).
    expect(edgeTravelTimeSeconds(twisty)).toBeGreaterThan(edgeTravelTimeSeconds(straight) * 1.5);
  });

  test('flowing primary/trunk arterials stay faster than high-twist canyon secondaries', () => {
    // Models PCH / CA-76 / CA-78 vs Couser / Mulholland / Wynola: Google's
    // arterial preference must show up in findFastestPath travel times.
    const arterial = makeEdge({
      twistiness: 0.4,
      lengthMeters: 10000,
      highway: 'primary',
      tags: { highway: 'primary', lanes: '2', surface: 'asphalt', maxspeed: '55 mph' },
    });
    const canyon = makeEdge({
      twistiness: 3.5,
      lengthMeters: 10000,
      highway: 'secondary',
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', maxspeed: '45 mph' },
    });

    expect(twistinessSpeedFactor(3.5, 'primary')).toBeGreaterThan(
      twistinessSpeedFactor(3.5, 'secondary')
    );
    // Equal length: canyon takes substantially longer than the arterial
    // (enough for divergence to notice Google will peel onto the primary).
    expect(edgeTravelTimeSeconds(canyon)).toBeGreaterThan(
      edgeTravelTimeSeconds(arterial) * 1.8
    );
  });
});

describe('findFastestPath', () => {
  test('prefers the motorway bypass over a slower scenic canyon', () => {
    const graph = buildRoadGraph(buildScenicWithHighwayBypass());
    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID)!;
    expect(fastest).toBeDefined();
    expect(fastest.edges.every(e => e.tags.name === 'Interstate Bypass')).toBe(true);
    expect(fastest.edges.every(e => e.highway === 'motorway')).toBe(true);
  });

  test('with avoidHighways, prefers the primary state-route over the canyon', () => {
    const graph = buildRoadGraph(buildScenicWithHighwayBypass());
    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastest).toBeDefined();
    expect(fastest.edges.every(e => e.tags.name === 'State Route Bypass')).toBe(true);
    expect(fastest.edges.every(e => e.highway === 'primary')).toBe(true);
  });

  test('with avoidHighways, still uses trunk surface highways (CA-67 class)', () => {
    // Google avoid=highways blocks motorways only — trunk state highways stay open.
    const osm = buildScenicWithHighwayBypass();
    // Retag the primary bypass as trunk (models CA-67 / CA-78).
    const sr = osm.elements.find((e: { type: string; id: number }) => e.type === 'way' && e.id === 5003);
    expect(sr).toBeDefined();
    (sr as { tags: Record<string, string> }).tags.highway = 'trunk';
    (sr as { tags: Record<string, string> }).tags.name = 'Trunk State Route';

    const graph = buildRoadGraph(osm);
    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastest).toBeDefined();
    expect(fastest.edges.every(e => e.tags.name === 'Trunk State Route')).toBe(true);
    expect(fastest.edges.every(e => e.highway === 'trunk')).toBe(true);
    // Motorway still blocked.
    expect(fastest.edges.some(e => e.highway === 'motorway')).toBe(false);
  });

  test('scenic core refuses the motorway even when it is fastest', () => {
    const graph = buildRoadGraph(buildScenicWithHighwayBypass());
    const scenic = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(scenic.edges.every(e => e.tags.name === 'Canyon Road')).toBe(true);
  });
});

describe('scenicPathAvoidsHighways / pathUsesMotorwayEdges', () => {
  test('pure canyon path keeps avoid=highways; motorway path omits it', () => {
    const graph = buildRoadGraph(buildScenicWithHighwayBypass());
    const scenic = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const motorway = findFastestPath(graph, NODE_A_ID, NODE_B_ID)!;

    expect(pathUsesMotorwayEdges(scenic)).toBe(false);
    expect(scenicPathAvoidsHighways(scenic)).toBe(true);

    expect(pathUsesMotorwayEdges(motorway)).toBe(true);
    expect(scenicPathAvoidsHighways(motorway)).toBe(false);
  });

  test('tiny freeway hop (<4% and <5 km) keeps avoid=highways', () => {
    // Models Bird Rock → Palomar: ~235 km scenic with ~3.7 km (1.6%) freeway.
    const path = makeSyntheticPath([
      { highway: 'secondary', lengthMeters: 120000, twistiness: 2.5 },
      { highway: 'motorway', lengthMeters: 3700, twistiness: 0.1 },
      { highway: 'secondary', lengthMeters: 111300, twistiness: 2.8 },
    ]);
    expect(pathUsesMotorwayEdges(path)).toBe(true);
    expect(path.totalLengthMeters).toBeGreaterThan(200000);
    const motorKm =
      path.edges
        .filter(e => e.highway === 'motorway')
        .reduce((s, e) => s + e.lengthMeters, 0) / path.totalLengthMeters;
    expect(motorKm).toBeLessThan(0.04);
    expect(scenicPathAvoidsHighways(path)).toBe(true);
  });

  test('substantial freeway leg omits avoid=highways', () => {
    // Long motorway bridge that is both a large fraction and >5 km.
    const path = makeSyntheticPath([
      { highway: 'secondary', lengthMeters: 20000, twistiness: 2.0 },
      { highway: 'motorway', lengthMeters: 12000, twistiness: 0.1 },
      { highway: 'secondary', lengthMeters: 25000, twistiness: 2.2 },
    ]);
    expect(pathUsesMotorwayEdges(path)).toBe(true);
    expect(scenicPathAvoidsHighways(path)).toBe(false);
  });

  test('short route with a high-fraction freeway hop still omits avoid=highways', () => {
    // 4 km motorway on a 20 km path is 20% — not a trivial hop even if <5 km.
    const path = makeSyntheticPath([
      { highway: 'secondary', lengthMeters: 8000, twistiness: 2.0 },
      { highway: 'motorway', lengthMeters: 4000, twistiness: 0.1 },
      { highway: 'secondary', lengthMeters: 8000, twistiness: 2.0 },
    ]);
    expect(scenicPathAvoidsHighways(path)).toBe(false);
  });
});

describe('anti-suburban zig-zag (continuity + junction friction)', () => {
  test('flowing arterial beats short high-intersection suburban name-switch zig-zag', () => {
    const graph = buildRoadGraph(buildArterialVsSuburbanZigZagNetwork());
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path).toBeDefined();

    const names = [...new Set(path.edges.map(e => e.tags.name).filter(Boolean))];
    expect(names).toEqual(['Flowing Arterial']);
    expect(path.edges.every(e => e.tags.name === 'Flowing Arterial')).toBe(true);
    // Zig-zag must not win despite being secondary-tagged and slightly shorter.
    expect(path.edges.some(e => String(e.tags.name).startsWith('Suburb Peel'))).toBe(false);
  });

  test('sustained rural canyon corridor still decisively beats parallel highway', () => {
    const graph = buildRoadGraph(buildRuralCanyonVsHighwayNetwork());
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path).toBeDefined();
    expect(path.edges.every(e => e.tags.name === 'Rural Canyon Rd')).toBe(true);
    expect(path.edges.some(e => e.tags.name === 'Parallel Highway')).toBe(false);
    expect(path.averageTwistiness).toBeGreaterThan(1.5);
  });

  test('continuity key prefers name, then ref; empty when unnamed', () => {
    expect(
      roadContinuityKey(
        makeEdge({
          twistiness: 1,
          lengthMeters: 1000,
          highway: 'secondary',
          tags: { highway: 'secondary', name: 'Lyons Valley Rd', ref: 'S1' },
        })
      )
    ).toBe('n:Lyons Valley Rd');
    expect(
      roadContinuityKey(
        makeEdge({
          twistiness: 1,
          lengthMeters: 1000,
          highway: 'primary',
          tags: { highway: 'primary', ref: 'CA 79' },
        })
      )
    ).toBe('r:CA 79');
    expect(
      roadContinuityKey(
        makeEdge({
          twistiness: 1,
          lengthMeters: 1000,
          highway: 'secondary',
          tags: { highway: 'secondary' },
        })
      )
    ).toBeNull();
  });

  test('switch penalty applies only when both edges are named and differ', () => {
    expect(continuitySwitchPenaltyMeters('n:A', 'n:B')).toBeGreaterThan(0);
    expect(continuitySwitchPenaltyMeters('n:A', 'n:A')).toBe(0);
    expect(continuitySwitchPenaltyMeters(null, 'n:A')).toBe(0);
    expect(continuitySwitchPenaltyMeters('n:A', null)).toBe(0);
    expect(continuitySwitchPenaltyMeters(null, null)).toBe(0);
  });

  test('scenicFrictionScale is full on mild roads and reduced on high-twist canyons', () => {
    expect(scenicFrictionScale(0.5)).toBe(1);
    expect(scenicFrictionScale(1.5)).toBeLessThan(1);
    expect(scenicFrictionScale(2.5)).toBeLessThan(scenicFrictionScale(1.5));
    expect(scenicFrictionScale(3.5)).toBe(scenicFrictionScale(2.5));
  });
});

function makeSyntheticPath(
  segments: Array<{ highway: string; lengthMeters: number; twistiness: number }>
) {
  const edges = segments.map((seg, i) => ({
    id: `e${i}`,
    wayId: i + 1,
    from: i + 1,
    to: i + 2,
    geometry: [
      { lat: 32.7, lon: -117 - i * 0.01 },
      { lat: 32.7, lon: -117 - (i + 1) * 0.01 },
    ],
    lengthMeters: seg.lengthMeters,
    twistiness: seg.twistiness,
    highway: seg.highway,
    tags: {},
    penalty: 0,
  }));
  const totalLengthMeters = edges.reduce((s, e) => s + e.lengthMeters, 0);
  const twistSum = edges.reduce((s, e) => s + e.twistiness * e.lengthMeters, 0);
  return {
    edges,
    nodeIds: edges.map(e => e.from).concat(edges[edges.length - 1].to),
    totalLengthMeters,
    averageTwistiness: totalLengthMeters > 0 ? twistSum / totalLengthMeters : 0,
  };
}
