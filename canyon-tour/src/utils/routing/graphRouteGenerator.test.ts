import { generateScenicRouteOptions, pathToWaypoints } from './graphRouteGenerator';
import { buildRoadGraph } from './roadGraph';
import { findBestPath, ROUTE_PROFILES } from './graphRouter';
import { Coordinates } from '../../types';
import { getDirections } from '../../services/googleMapsService';
import { makeMockDirectionsResult } from '../../testUtils/mockDirections';
import {
  buildSyntheticNetwork,
  buildSyntheticNetworkWithAlternatives,
  buildScenicMiddleCorridor,
} from '../../testUtils/syntheticOsm';
import { calculateDistance } from './geoUtils';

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
      expect(option.waypoints.length).toBeGreaterThan(0);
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

describe('pathToWaypoints', () => {
  test('pins lie on the selected path with endpoint clearance', () => {
    const graph = buildRoadGraph(buildSyntheticNetwork());
    const profile = ROUTE_PROFILES[0];
    const path = findBestPath(graph, 1, 2, profile)!;

    const waypoints = pathToWaypoints(path, profile);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    // Every pin coordinate must be an actual vertex of the path geometry.
    const pathVertices = new Set(
      path.edges.flatMap(edge => edge.geometry.map(p => `${p.lat},${p.lon}`))
    );
    waypoints.forEach(wp => {
      expect(pathVertices.has(`${wp.coordinates!.lat},${wp.coordinates!.lon}`)).toBe(true);
    });
  });

  test('anchors pins on high-value twisty secondary mid-segments, not uniform primary spacing', () => {
    const osm = buildScenicMiddleCorridor();
    const graph = buildRoadGraph(osm);
    const profile = ROUTE_PROFILES[0];
    // Corridor terminals: westmost node 1, eastmost node 210
    const path = findBestPath(graph, 1, 210, profile)!;
    expect(path).toBeDefined();
    expect(path.totalLengthMeters).toBeGreaterThan(20000);

    const waypoints = pathToWaypoints(path, profile);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    const canyonPins = waypoints.filter(wp => wp.location === 'Canyon Road');
    const primaryPins = waypoints.filter(
      wp => wp.location === 'Primary Approach' || wp.location === 'Primary Exit'
    );

    // Majority of pins should glue Google Maps onto the canyon road.
    expect(canyonPins.length).toBeGreaterThan(primaryPins.length);
    expect(canyonPins.length).toBeGreaterThanOrEqual(Math.ceil(waypoints.length / 2));

    // Pins should not sit on edge endpoints (ambiguous intersections).
    const junctionKeys = new Set<string>();
    path.edges.forEach(edge => {
      const first = edge.geometry[0];
      const last = edge.geometry[edge.geometry.length - 1];
      junctionKeys.add(`${first.lat},${first.lon}`);
      junctionKeys.add(`${last.lat},${last.lon}`);
    });
    canyonPins.forEach(wp => {
      const key = `${wp.coordinates!.lat},${wp.coordinates!.lon}`;
      expect(junctionKeys.has(key)).toBe(false);
    });

    // Ordered along the drive (share URL order matters).
    for (let i = 1; i < waypoints.length; i++) {
      // Rough monotonicity via lon for this west→east corridor.
      expect(waypoints[i].coordinates!.lon).toBeGreaterThan(waypoints[i - 1].coordinates!.lon);
    }
  });

  test('keeps pins separated enough for Google Maps to stay on-route', () => {
    const osm = buildScenicMiddleCorridor();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, 1, 210, ROUTE_PROFILES[0])!;
    const waypoints = pathToWaypoints(path, ROUTE_PROFILES[0]);

    for (let i = 1; i < waypoints.length; i++) {
      const gap = calculateDistance(waypoints[i - 1].coordinates!, waypoints[i].coordinates!);
      expect(gap).toBeGreaterThan(1500);
    }
  });
});
