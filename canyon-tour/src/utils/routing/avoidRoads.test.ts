import { buildRoadGraph } from './roadGraph';
import {
  CORE_SCENIC_PROFILE,
  findBestPath,
  pathUsesMotorwayEdges,
  scenicPathAvoidsHighways,
} from './graphRouter';
import {
  AVOID_ROAD_COST_MULTIPLIER,
  buildAvoidRoadPenalties,
  edgeMatchesAvoidedRoad,
  mergeEdgePenalties,
} from './avoidRoads';
import {
  NODE_A_ID,
  NODE_B_ID,
  buildMultiCorridorSwapNetwork,
  buildScenicWithHighwayBypass,
} from '../../testUtils/syntheticOsm';
import {
  findScenicPathThroughVias,
  generateScenicRouteOptions,
  pathToWaypoints,
  snapViaLocations,
} from './graphRouteGenerator';
import { buildGoogleMapsDirUrl } from '../googleMapsUrl';

describe('avoidRoads edge penalty', () => {
  test('matches OSM name/ref with normalized keys', () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    const canyon = [...graph.edges.values()].find(e => e.tags.name === 'Canyon Road')!;
    expect(edgeMatchesAvoidedRoad(canyon, ['Canyon Road'])).toBe(true);
    expect(edgeMatchesAvoidedRoad(canyon, ['canyon road'])).toBe(true);
    expect(edgeMatchesAvoidedRoad(canyon, ['Interstate Bypass'])).toBe(false);
  });

  test('avoiding the scenic canyon routes onto the motorway bridge and flips avoid=highways', async () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);

    const scenic = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(scenic.edges.some(e => e.tags.name === 'Canyon Road')).toBe(true);
    expect(pathUsesMotorwayEdges(scenic)).toBe(false);
    expect(scenicPathAvoidsHighways(scenic)).toBe(true);

    const avoidPenalties = buildAvoidRoadPenalties(graph, ['Canyon Road']);
    expect(avoidPenalties.size).toBeGreaterThan(0);
    expect([...avoidPenalties.values()].some(v => v === AVOID_ROAD_COST_MULTIPLIER)).toBe(true);

    // With Canyon Road soft-banned, scenic cost prefers the motorway over the
    // primary (motorway is still expensive but shorter wall-clock / length).
    // Force motorway by also soft-penalizing the primary bypass.
    const primaryPenalty = new Map<string, number>();
    for (const edge of graph.edges.values()) {
      if (edge.tags.name === 'State Route Bypass') {
        primaryPenalty.set(edge.id, AVOID_ROAD_COST_MULTIPLIER);
      }
    }
    const combined = mergeEdgePenalties(avoidPenalties, primaryPenalty)!;
    const detoured = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE, combined)!;

    expect(detoured.edges.some(e => e.tags.name === 'Canyon Road')).toBe(false);
    expect(detoured.edges.some(e => e.tags.name === 'Interstate Bypass')).toBe(true);
    expect(pathUsesMotorwayEdges(detoured)).toBe(true);
    expect(scenicPathAvoidsHighways(detoured)).toBe(false);

    const options = await generateScenicRouteOptions(
      osm,
      { lat: 32.75, lon: -117.0 },
      { lat: 32.75, lon: -116.7 },
      {
        skipDirections: true,
        avoidRoads: ['Canyon Road', 'State Route Bypass'],
      }
    );
    expect(options.length).toBeGreaterThan(0);
    expect(options[0].avoidHighways).toBe(false);
    expect(options[0].pathGeometry?.length).toBeGreaterThan(2);
    expect(
      options[0].waypoints.every(wp => wp.location !== 'Canyon Road') ||
        options[0].avoidHighways === false
    ).toBe(true);
  });

  test('generateScenicRouteOptions soft-bans a named road without requiring a hard exclude', async () => {
    const osm = buildScenicWithHighwayBypass();
    const plain = await generateScenicRouteOptions(
      osm,
      { lat: 32.75, lon: -117.0 },
      { lat: 32.75, lon: -116.7 },
      { skipDirections: true }
    );
    expect(plain[0]?.prominentRoads?.some(r => /Canyon/i.test(r))).toBe(true);

    const avoided = await generateScenicRouteOptions(
      osm,
      { lat: 32.75, lon: -117.0 },
      { lat: 32.75, lon: -116.7 },
      { skipDirections: true, avoidRoads: ['Canyon Road'] }
    );
    expect(avoided.length).toBeGreaterThan(0);
    // Soft-ban should push off Canyon Road onto primary or motorway.
    const usesCanyon = avoided[0].pathGeometry && avoided[0].prominentRoads?.includes('Canyon Road');
    // prominentRoads lists top mileage — Canyon should drop out of the top list
    // when heavily soft-banned (primary/motorway takes the path).
    expect(usesCanyon).toBeFalsy();
  });
});

describe('viaLocations multi-leg scenic routing', () => {
  test('routes Start → Via → End and emits a protected via pin in the Maps URL', async () => {
    // Multi-corridor network has a real junction node (50) between A and B.
    const osm = buildMultiCorridorSwapNetwork();
    const graph = buildRoadGraph(osm);
    const junction = graph.nodes.get(50)!;
    expect(junction).toBeTruthy();

    const viaNodeIds = snapViaLocations(
      graph,
      [{ coordinates: { lat: junction.lat, lon: junction.lon }, label: 'Canyon Junction' }],
      NODE_A_ID
    );
    expect(viaNodeIds.length).toBe(1);
    expect(viaNodeIds[0]).toBe(50);

    const path = findScenicPathThroughVias(
      graph,
      NODE_A_ID,
      NODE_B_ID,
      CORE_SCENIC_PROFILE,
      null,
      viaNodeIds
    )!;
    expect(path.nodeIds).toContain(50);
    expect(path.edges.some(e => e.tags.name === 'Shared Canyon Rd')).toBe(true);

    const waypoints = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      null,
      [],
      viaNodeIds
    );
    expect(waypoints.some(wp => wp.type === 'via_stop' || wp.description === 'Forced via stop')).toBe(
      true
    );

    const options = await generateScenicRouteOptions(
      osm,
      { lat: 32.7, lon: -117.05 },
      { lat: 32.7, lon: -116.8 },
      {
        skipDirections: true,
        viaLocations: [{ coordinates: { lat: junction.lat, lon: junction.lon }, label: 'Canyon Junction' }],
      }
    );
    expect(options.length).toBeGreaterThan(0);
    const viaPin = options[0].waypoints.find(
      wp => wp.type === 'via_stop' || wp.description === 'Forced via stop'
    );
    expect(viaPin?.coordinates).toBeDefined();

    const url = buildGoogleMapsDirUrl({
      origin: '32.7,-117.05',
      destination: '32.7,-116.8',
      waypoints: options[0].waypoints
        .filter(wp => wp.checked && wp.coordinates)
        .map(wp => ({ lat: wp.coordinates!.lat, lon: wp.coordinates!.lon })),
      travelmode: 'driving',
      avoidHighways: options[0].avoidHighways !== false,
    });
    expect(url).toContain('waypoints=');
    expect(url).toContain(String(viaPin!.coordinates!.lat));
  });
});
