import { edgeCost, findFastestPath, ROUTE_PROFILES } from './graphRouter';
import { buildRoadGraph, GraphEdge } from './roadGraph';
import { buildScenicWithHighwayBypass, NODE_A_ID, NODE_B_ID } from '../../testUtils/syntheticOsm';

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
  const twisty = ROUTE_PROFILES.find(p => p.name === 'Twisty Explorer')!;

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
});

describe('findFastestPath', () => {
  test('prefers the faster highway over a slower scenic canyon', () => {
    const graph = buildRoadGraph(buildScenicWithHighwayBypass());
    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID)!;
    expect(fastest).toBeDefined();
    expect(fastest.edges.every(e => e.tags.name === 'Express Highway')).toBe(true);
  });
});
