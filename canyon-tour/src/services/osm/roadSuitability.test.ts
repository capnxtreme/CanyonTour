import { getRoadSuitability } from './roadSuitability';
import { edgeCost, CORE_SCENIC_PROFILE } from '../../utils/routing/graphRouter';
import type { GraphEdge } from '../../utils/routing/roadGraph';

function edgeWith(
  tags: Record<string, string>,
  overrides: Partial<GraphEdge> = {}
): GraphEdge {
  return {
    id: 'e1',
    wayId: 1,
    from: 1,
    to: 2,
    geometry: [
      { lat: 32.7, lon: -116.9 },
      { lat: 32.71, lon: -116.89 },
    ],
    lengthMeters: 1000,
    twistiness: 1.0,
    highway: tags.highway || 'unclassified',
    tags,
    penalty: getRoadSuitability(tags).penaltyScore,
    ...overrides,
  };
}

describe('getRoadSuitability — hard exclusions', () => {
  test.each([
    'unpaved',
    'dirt',
    'earth',
    'ground',
    'gravel',
    'fine_gravel',
    'pebblestone',
    'compacted',
    'sand',
    'mud',
    'grass',
    'wood',
    'rock',
    'clay',
    'cobblestone',
  ])('excludes surface=%s', surface => {
    expect(
      getRoadSuitability({ highway: 'secondary', surface, lanes: '2' }).exclude
    ).toBe(true);
  });

  test('excludes any tracktype even when surface is asphalt', () => {
    expect(
      getRoadSuitability({
        highway: 'unclassified',
        surface: 'asphalt',
        tracktype: 'grade1',
        lanes: '2',
      }).exclude
    ).toBe(true);
  });

  test('excludes highway=track', () => {
    expect(getRoadSuitability({ highway: 'track' }).exclude).toBe(true);
  });

  test.each([
    'private',
    'no',
    'forestry',
    'agricultural',
    'customers',
    'delivery',
    'destination',
    'permit',
    'military',
    'restricted',
    'emergency',
  ])('excludes access=%s', access => {
    expect(
      getRoadSuitability({ highway: 'secondary', surface: 'asphalt', lanes: '2', access })
        .exclude
    ).toBe(true);
  });

  test.each(['private', 'forestry', 'permit', 'no'])(
    'excludes motor_vehicle=%s',
    motor_vehicle => {
      expect(
        getRoadSuitability({
          highway: 'secondary',
          surface: 'asphalt',
          lanes: '2',
          motor_vehicle,
        }).exclude
      ).toBe(true);
    }
  );

  test('excludes smoothness=impassable', () => {
    expect(
      getRoadSuitability({
        highway: 'secondary',
        surface: 'asphalt',
        lanes: '2',
        smoothness: 'impassable',
      }).exclude
    ).toBe(true);
  });

  test('keeps paved public secondary roads', () => {
    const result = getRoadSuitability({
      highway: 'secondary',
      surface: 'asphalt',
      lanes: '2',
    });
    expect(result.exclude).toBe(false);
    expect(result.penaltyScore).toBe(0);
  });

  test.each(['FR 13S03', 'FR 13S08', 'FS 1N09', 'NF 2S01', 'NFSR 14S05'])(
    'excludes USFS forest road ref=%s',
    ref => {
      expect(
        getRoadSuitability({
          highway: 'unclassified',
          surface: 'asphalt',
          ref,
        }).exclude
      ).toBe(true);
    }
  );

  test('excludes forest_road=yes even without a USFS ref', () => {
    expect(
      getRoadSuitability({
        highway: 'unclassified',
        surface: 'asphalt',
        forest_road: 'yes',
      }).exclude
    ).toBe(true);
  });

  test('does not exclude ordinary state-route refs', () => {
    expect(
      getRoadSuitability({
        highway: 'primary',
        surface: 'asphalt',
        lanes: '2',
        ref: 'CA 79',
      }).exclude
    ).toBe(false);
  });
});

describe('getRoadSuitability — smoothness cost penalties', () => {
  test('smoothness=intermediate is a mild penalty', () => {
    const result = getRoadSuitability({
      highway: 'secondary',
      surface: 'asphalt',
      lanes: '2',
      smoothness: 'intermediate',
    });
    expect(result.exclude).toBe(false);
    expect(result.penaltyScore).toBeGreaterThan(0);
    expect(result.penaltyScore).toBeLessThan(0.5);
  });

  test('smoothness=bad is a strong cost penalty', () => {
    const clean = edgeWith({ highway: 'unclassified', surface: 'asphalt', lanes: '2' });
    const rough = edgeWith({
      highway: 'unclassified',
      surface: 'asphalt',
      lanes: '2',
      smoothness: 'bad',
    });
    const cleanCost = edgeCost(clean, CORE_SCENIC_PROFILE);
    const roughCost = edgeCost(rough, CORE_SCENIC_PROFILE);
    expect(getRoadSuitability(rough.tags).exclude).toBe(false);
    expect(getRoadSuitability(rough.tags).penaltyScore).toBeGreaterThanOrEqual(1.5);
    // Rough should cost substantially more than a clean peer of equal length.
    expect(roughCost).toBeGreaterThan(cleanCost * 2);
  });

  test('smoothness=very_bad / horrible are stronger than bad', () => {
    const bad = getRoadSuitability({
      highway: 'unclassified',
      surface: 'asphalt',
      lanes: '2',
      smoothness: 'bad',
    }).penaltyScore;
    const veryBad = getRoadSuitability({
      highway: 'unclassified',
      surface: 'asphalt',
      lanes: '2',
      smoothness: 'very_bad',
    }).penaltyScore;
    const horrible = getRoadSuitability({
      highway: 'unclassified',
      surface: 'asphalt',
      lanes: '2',
      smoothness: 'horrible',
    }).penaltyScore;
    expect(veryBad).toBeGreaterThan(bad);
    expect(horrible).toBeGreaterThan(bad);
  });
});
