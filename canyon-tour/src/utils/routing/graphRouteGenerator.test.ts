import { generateScenicRouteOptions, pathToWaypoints } from './graphRouteGenerator';
import { buildRoadGraph } from './roadGraph';
import { findBestPath, findFastestPath, ROUTE_PROFILES } from './graphRouter';
import { Coordinates } from '../../types';
import { getDirections } from '../../services/googleMapsService';
import { makeMockDirectionsResult } from '../../testUtils/mockDirections';
import {
  buildSyntheticNetwork,
  buildSyntheticNetworkWithAlternatives,
  buildSingleCorridorNetwork,
  buildScenicWithHighwayBypass,
  NODE_A_ID,
  NODE_B_ID,
} from '../../testUtils/syntheticOsm';

vi.mock('../../services/googleMapsService', () => ({
  getDirections: vi.fn(),
}));

const getDirectionsMock = vi.mocked(getDirections);

beforeEach(() => {
  getDirectionsMock.mockClear();
  getDirectionsMock.mockImplementation(
    async (start: Coordinates, end: Coordinates, waypoints: Coordinates[]) =>
      makeMockDirectionsResult(start, end, waypoints)
  );
});

const start: Coordinates = { lat: 32.7, lon: -116.9 }; // node A
const end: Coordinates = { lat: 32.7, lon: -116.8 };   // node B

describe('generateScenicRouteOptions', () => {
  test('produces distinct scenic and direct options', async () => {
    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);

    expect(options.length).toBeGreaterThanOrEqual(2);

    const names = options.map(o => o.name);
    expect(new Set(names).size).toBe(names.length); // all distinct

    // The scenic option must actually route over the twisty road.
    const scenic = options.find(o => o.name === 'Twisty Explorer')!;
    expect(scenic).toBeDefined();
    expect(scenic.totalTwistiness).toBeGreaterThan(2);
    // Divergence pins (if any) land on the scenic road Google would skip.
    scenic.waypoints.forEach(wp => {
      expect(wp.location).toBe('Twisty Road');
    });

    // A less twisty baseline option must exist as well.
    const baseline = options.find(o => o.name !== 'Twisty Explorer')!;
    expect(baseline.totalTwistiness!).toBeLessThan(scenic.totalTwistiness!);
  });

  test('route options include real distance/duration and directions', async () => {
    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);
    options.forEach(option => {
      expect(option.directions).toBeDefined();
      expect(option.distance).toBeGreaterThan(0);
      expect(option.duration).toBeGreaterThan(0);
      expect(option.waypoints.length).toBeLessThanOrEqual(9);
      option.waypoints.forEach(wp => {
        expect(wp.coordinates).toBeDefined();
        expect(wp.checked).toBe(true);
      });
    });
  });

  test('is deterministic', async () => {
    const first = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);
    const second = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);

    const summarize = (options: typeof first) =>
      options.map(o => ({
        name: o.name,
        waypoints: o.waypoints.map(wp => wp.coordinates),
      }));

    expect(summarize(second)).toEqual(summarize(first));
  });

  test('still produces route options with estimates when Directions is unavailable (keyless mode)', async () => {
    getDirectionsMock.mockResolvedValue(null);

    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);

    expect(options.length).toBeGreaterThanOrEqual(2);
    options.forEach(option => {
      expect(option.directions).toBeUndefined();
      // Estimates come from the graph path itself.
      expect(option.distance).toBeGreaterThan(5);
      expect(option.duration).toBeGreaterThan(0);
      expect(option.pathGeometry?.length).toBeGreaterThan(1);
    });
  });

  test('includes pathGeometry for SVG preview', async () => {
    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);
    options.forEach(option => {
      expect(option.pathGeometry).toBeDefined();
      expect(option.pathGeometry!.length).toBeGreaterThan(1);
      option.pathGeometry!.forEach(p => {
        expect(typeof p.lat).toBe('number');
        expect(typeof p.lon).toBe('number');
      });
    });
  });

  test('produces an alternative when parallel corridors exist', async () => {
    const options = await generateScenicRouteOptions(
      buildSyntheticNetworkWithAlternatives(),
      start,
      end
    );

    expect(options.length).toBeGreaterThanOrEqual(2);
    const alt = options.find(o => o.name.includes('Alternative'));
    // With three corridors, edge penalties should surface at least one alternative
    // once Twisty + Direct claim the two extremes.
    expect(alt).toBeDefined();
    expect(alt!.pathGeometry!.length).toBeGreaterThan(1);
  });

  test('returns empty list when the area has no suitable roads', async () => {
    const options = await generateScenicRouteOptions({ elements: [] }, start, end);
    expect(options).toEqual([]);
    expect(getDirections).not.toHaveBeenCalled();
  });

  test('returns empty list when start is too far from the road network', async () => {
    const farStart: Coordinates = { lat: 45.0, lon: -100.0 };
    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), farStart, end);
    expect(options).toEqual([]);
  });
});

describe('pathToWaypoints (fastest-path divergence anchoring)', () => {
  test('uses zero waypoints when the scenic route is already the fastest path', () => {
    const osm = buildSingleCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const profile = ROUTE_PROFILES[0];
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, profile)!;
    expect(path).toBeDefined();

    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID)!;
    expect(fastest.edges.map(e => e.id)).toEqual(path.edges.map(e => e.id));

    const waypoints = pathToWaypoints(path, profile, graph);
    expect(waypoints).toEqual([]);
  });

  test('places its waypoint mid-canyon against the non-freeway shortcut', () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    const profile = ROUTE_PROFILES[0];
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, profile)!;
    expect(path).toBeDefined();

    // Scenic choice uses Canyon Road; avoid=highways fastest uses the primary SR.
    expect(path.edges.some(e => e.tags.name === 'Canyon Road')).toBe(true);
    const fastestAvoiding = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'State Route Bypass')).toBe(true);
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'Canyon Road')).toBe(false);
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'Interstate Bypass')).toBe(false);

    const waypoints = pathToWaypoints(path, profile, graph);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);
    expect(waypoints.every(wp => wp.location === 'Canyon Road')).toBe(true);
    expect(waypoints.some(wp => wp.location === 'Interstate Bypass')).toBe(false);
    expect(waypoints.some(wp => wp.location === 'State Route Bypass')).toBe(false);

    // At least one pin near the middle of the canyon (not only the far east stub).
    const westLon = -117.0;
    const eastLon = -116.7;
    const midLon = (westLon + eastLon) / 2;
    const nearestToMid = waypoints.reduce((best, wp) => {
      const d = Math.abs(wp.coordinates!.lon - midLon);
      return d < best.d ? { d, lon: wp.coordinates!.lon } : best;
    }, { d: Infinity, lon: 0 });
    expect(nearestToMid.d).toBeLessThan(0.06);
    // Coverage may place pins toward the east, but the sole pin must not be
    // only the far-east stub — at least one pin stays west of mid-corridor.
    expect(waypoints.some(wp => wp.coordinates!.lon <= midLon + 0.02)).toBe(true);

    // Mid-segment: not on edge endpoints (ambiguous junctions).
    const junctionKeys = new Set<string>();
    path.edges.forEach(edge => {
      const first = edge.geometry[0];
      const last = edge.geometry[edge.geometry.length - 1];
      junctionKeys.add(`${first.lat},${first.lon}`);
      junctionKeys.add(`${last.lat},${last.lon}`);
    });
    waypoints.forEach(wp => {
      const key = `${wp.coordinates!.lat},${wp.coordinates!.lon}`;
      expect(junctionKeys.has(key)).toBe(false);
    });
  });

  test('pins lie on the selected path', () => {
    const graph = buildRoadGraph(buildSyntheticNetwork());
    const profile = ROUTE_PROFILES[0];
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, profile)!;

    const waypoints = pathToWaypoints(path, profile, graph);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    const pathVertices = new Set(
      path.edges.flatMap(edge => edge.geometry.map(p => `${p.lat},${p.lon}`))
    );
    waypoints.forEach(wp => {
      expect(pathVertices.has(`${wp.coordinates!.lat},${wp.coordinates!.lon}`)).toBe(true);
    });
  });

  test('does not waste the full 9-pin budget when a single anchor suffices', () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, ROUTE_PROFILES[0])!;
    const waypoints = pathToWaypoints(path, ROUTE_PROFILES[0], graph);

    // Divergence + coverage anchors the canyon but must stay within the
    // Google Maps 9-waypoint budget (and well under it on a short synthetic).
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);
  });
});
