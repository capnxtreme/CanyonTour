import {
  generateScenicRouteOptions,
  pathToWaypoints,
  placeSafeWaypointNear,
  collectJunctionCoordinates,
  clearanceToJunctions,
} from './graphRouteGenerator';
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

    // Divergence + coverage may densify, then backward pruning collapses to
    // the minimum pins that still lock the canyon against the primary bypass.
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(3);
  });

  test('prefers a long uninterrupted edge over a short edge next to a side-street junction', () => {
    // Corridor with a residential branch mid-way (Vista-style), then a long
    // clean secondary stretch. Targeting near the junction must relocate onto
    // the long edge midpoint with high junction clearance.
    const osm = buildCorridorWithSideStreetJunction();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, 1, 2, ROUTE_PROFILES[0])!;
    expect(path).toBeDefined();
    expect(path.edges.every(e => e.tags.name === 'Canyon Corridor')).toBe(true);

    const junctions = collectJunctionCoordinates(graph);
    expect(junctions.length).toBeGreaterThan(0);

    // Distance along path of the side-street junction (node 50).
    const junctionNode = graph.nodes.get(50)!;
    let junctionDistance = 0;
    const poly: Coordinates[] = [];
    path.edges.forEach((edge, edgeIndex) => {
      const entry = path.nodeIds[edgeIndex];
      const oriented = edge.from === entry ? edge.geometry : [...edge.geometry].reverse();
      const pts = edgeIndex === 0 ? oriented : oriented.slice(1);
      pts.forEach(p => poly.push(p));
    });
    for (let i = 1; i < poly.length; i++) {
      junctionDistance += calculateDistance(poly[i - 1], poly[i]);
      if (Math.abs(poly[i].lat - junctionNode.lat) < 1e-8 && Math.abs(poly[i].lon - junctionNode.lon) < 1e-8) {
        break;
      }
    }

    // Target right next to the junction (as coverage spacing might).
    const placed = placeSafeWaypointNear(path, graph, junctionDistance)!;
    expect(placed).toBeDefined();

    // Must not sit near the residential junction.
    expect(placed.clearanceMeters).toBeGreaterThanOrEqual(200);
    // Must prefer the long uninterrupted stretch (≫ short junction edge).
    expect(placed.edgeLengthMeters).toBeGreaterThan(1500);

    const sideStreetJunction = { lat: junctionNode.lat, lon: junctionNode.lon };
    expect(calculateDistance(placed.coordinates, sideStreetJunction)).toBeGreaterThan(200);
    expect(clearanceToJunctions(placed.coordinates, junctions)).toBeGreaterThanOrEqual(200);
  });
});

describe('pathToWaypoints (backward pruning)', () => {
  test('prunes redundant mid-corridor pins once the canyon is already locked', () => {
    // Long scenic secondary (~55 km) with a parallel primary bypass. Coverage
    // densifies many mid-canyon pins; pruning must collapse redundant interior
    // pins while keeping outermost locks so avoid=highways cannot peel off.
    const osm = buildLongCanyonWithArterialBypass();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, ROUTE_PROFILES[0])!;
    expect(path.edges.some(e => e.tags.name === 'Long Canyon')).toBe(true);

    const fastestAvoiding = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'Arterial Bypass')).toBe(true);
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'Long Canyon')).toBe(false);

    const waypoints = pathToWaypoints(path, ROUTE_PROFILES[0], graph);
    expect(waypoints.length).toBeGreaterThan(0);
    // Well under the 9-pin budget — dense coverage along one locked corridor
    // must not survive pruning.
    expect(waypoints.length).toBeLessThanOrEqual(3);
    expect(waypoints.every(wp => wp.location === 'Long Canyon')).toBe(true);

    // Every retained pin still clears snap-risk junctions (≥200 m).
    const junctions = collectJunctionCoordinates(graph);
    waypoints.forEach(wp => {
      expect(clearanceToJunctions(wp.coordinates!, junctions)).toBeGreaterThanOrEqual(200);
    });
  });

  test('retains a pin when removing it would peel onto a primary shortcut', () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, ROUTE_PROFILES[0])!;
    const waypoints = pathToWaypoints(path, ROUTE_PROFILES[0], graph);

    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.every(wp => wp.location === 'Canyon Road')).toBe(true);

    // With zero intermediates, avoid=highways takes the primary — so at least
    // one retained pin must be doing real divergence work.
    const fastestOpen = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastestOpen.edges.some(e => e.tags.name === 'State Route Bypass')).toBe(true);
  });

  test('emits zero pins on an unbranched corridor with no alternate', () => {
    const osm = buildSingleCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, ROUTE_PROFILES[0])!;
    expect(pathToWaypoints(path, ROUTE_PROFILES[0], graph)).toEqual([]);
  });
});

/**
 * Long twisty secondary (~55 km) with a parallel primary arterial. Models a
 * Lyons-style canyon where coverage densifies mid-corridor pins that pruning
 * should later collapse.
 */
function buildLongCanyonWithArterialBypass(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.15;
  const eastLon = -116.55; // ~56 km
  const baseLat = 32.72;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 10; i++) {
    const id = 400 + i;
    addNode(id, baseLat - 0.012, westLon + (eastLon - westLon) * (i / 11));
    arterialIds.push(id);
  }
  arterialIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 6100,
    nodes: arterialIds,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Arterial Bypass',
    },
  });

  const canyonIds = [NODE_A_ID];
  const steps = 28;
  for (let i = 1; i < steps; i++) {
    const id = 500 + i;
    const lat = baseLat + (i % 2 === 1 ? 0.014 : 0);
    addNode(id, lat, westLon + (eastLon - westLon) * (i / steps));
    canyonIds.push(id);
  }
  canyonIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 6200,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Long Canyon',
    },
  });

  return { elements };
}

/**
 * West→east secondary corridor with a residential side street branching at a
 * short mid segment, then a long uninterrupted stretch further east.
 *
 *   1 ════ approach ════ 50(junction) ── short ── 60 ════════ long ════════ 2
 *                         │
 *                         └ residential spur
 *
 * Approach is long enough that the junction sits past ENDPOINT_CLEARANCE.
 */
function buildCorridorWithSideStreetJunction(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  addNode(1, 32.70, -117.10); // start
  // Long approach so the junction is >1.5 km from the start endpoint.
  const approach = [1];
  for (let i = 1; i <= 8; i++) {
    const id = 20 + i;
    addNode(id, 32.70, -117.10 + (0.08 * i) / 8);
    approach.push(id);
  }
  addNode(50, 32.70, -117.02); // junction with residential
  approach.push(50);
  addNode(55, 32.708, -117.02); // residential tip
  addNode(60, 32.70, -117.015); // east of short post-junction edge

  // Long uninterrupted stretch toward the end (~10+ km).
  const longNodes = [60];
  for (let i = 1; i <= 16; i++) {
    const id = 100 + i;
    addNode(id, 32.70 + (i % 2 === 1 ? 0.005 : 0), -117.015 + (0.14 * i) / 16);
    longNodes.push(id);
  }
  addNode(2, 32.70, -116.875); // end
  longNodes.push(2);

  elements.push({
    type: 'way',
    id: 10,
    nodes: [...approach, 60, ...longNodes.slice(1)],
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Canyon Corridor',
    },
  });

  elements.push({
    type: 'way',
    id: 20,
    nodes: [50, 55],
    tags: {
      highway: 'residential',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '25 mph',
      name: 'Vista Side Street',
    },
  });

  return { elements };
}
