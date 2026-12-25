import { buildRoadGraph } from './roadGraph';
import { findBestPath, CORE_SCENIC_PROFILE } from './graphRouter';
import {
  shouldSplitIntoGoogleMapsLegs,
  measureWorstUnpinnedGap,
  splitGraphPathNearMidpoint,
  buildRouteLegLinks,
  formatLatLng,
  MAX_GOOGLE_MAPS_WAYPOINTS,
  SPLIT_SKIPPED_SCENIC_METERS,
} from './googleMapsLegs';
import { SuggestedWaypoint } from '../../types';
import {
  buildSingleCorridorNetwork,
  NODE_A_ID,
  NODE_B_ID,
} from '../../testUtils/syntheticOsm';
import { pathToWaypoints, buildGoogleMapsLegsForPath } from './graphRouteGenerator';

function pin(
  lat: number,
  lon: number,
  id: string
): SuggestedWaypoint {
  return {
    id,
    location: `Pin ${id}`,
    description: 'test',
    checked: true,
    type: 'strategic_routing',
    coordinates: { lat, lon },
  };
}

/** Long scenic corridor with a parallel primary so 9 sparse pins leave huge skips. */
function buildLongDualCorridorNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.6;
  const eastLon = -116.0; // ~150+ km
  const baseLat = 32.7;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  const scenicIds = [NODE_A_ID];
  for (let i = 1; i < 48; i++) {
    const id = 7000 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.015 : 0), westLon + (eastLon - westLon) * (i / 48));
    scenicIds.push(id);
  }
  scenicIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9100,
    nodes: scenicIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Long Scenic Canyon',
    },
  });

  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 40; i++) {
    const id = 7200 + i;
    addNode(id, baseLat - 0.03, westLon + (eastLon - westLon) * (i / 41));
    arterialIds.push(id);
  }
  arterialIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9200,
    nodes: arterialIds,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Fast Arterial',
    },
  });

  return { elements };
}

describe('shouldSplitIntoGoogleMapsLegs', () => {
  test('does not split when fewer than 9 pins', () => {
    const osm = buildLongDualCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph).slice(0, 5);
    expect(waypoints.length).toBeLessThan(MAX_GOOGLE_MAPS_WAYPOINTS);
    expect(shouldSplitIntoGoogleMapsLegs(path, graph, waypoints)).toBe(false);
  });

  test('does not split a short clean single-corridor even with 9 fabricated pins', () => {
    // No parallel bypass → fastest cannot skip scenic, so remaining gaps stay tiny.
    const osm = buildSingleCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeLessThan(50_000);
    const geom = path.edges[0].geometry;
    const fabricated = Array.from({ length: 9 }, (_, i) => {
      const pt = geom[Math.min(geom.length - 1, Math.floor(((i + 1) / 10) * geom.length))];
      return pin(pt.lat, pt.lon, `s${i}`);
    });
    expect(shouldSplitIntoGoogleMapsLegs(path, graph, fabricated)).toBe(false);
  });

  test('splits when 9 pins are saturated with a large remaining skipped stretch', () => {
    const osm = buildLongDualCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(150_000);

    // Nine pins clustered on the first half leave a huge unpinned scenic tail
    // that fastest would skip via the arterial.
    const half = Math.floor(path.edges.length / 2);
    const fabricated = Array.from({ length: 9 }, (_, i) => {
      const edgeIndex = Math.min(half - 1, Math.floor((i / 8) * (half - 1)));
      const edge = path.edges[Math.max(0, edgeIndex)];
      const pt = edge.geometry[Math.floor(edge.geometry.length / 2)];
      return pin(pt.lat, pt.lon, `c${i}`);
    });

    const worst = measureWorstUnpinnedGap(path, graph, fabricated)!;
    expect(worst.skippedScenicMeters).toBeGreaterThanOrEqual(SPLIT_SKIPPED_SCENIC_METERS);
    expect(shouldSplitIntoGoogleMapsLegs(path, graph, fabricated)).toBe(true);
  });
});

describe('splitGraphPathNearMidpoint', () => {
  test('slices cleanly near 45–55% with a shared midpoint handoff', () => {
    const osm = buildLongDualCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const split = splitGraphPathNearMidpoint(path, graph)!;
    expect(split).toBeTruthy();

    const ratio = split.leg1Path.totalLengthMeters / path.totalLengthMeters;
    expect(ratio).toBeGreaterThanOrEqual(0.4);
    expect(ratio).toBeLessThanOrEqual(0.6);

    expect(split.leg1Path.nodeIds[0]).toBe(path.nodeIds[0]);
    expect(split.leg2Path.nodeIds[split.leg2Path.nodeIds.length - 1]).toBe(
      path.nodeIds[path.nodeIds.length - 1]
    );
    // Shared handoff node id (real junction or synthetic mid-edge).
    expect(split.leg1Path.nodeIds[split.leg1Path.nodeIds.length - 1]).toBe(
      split.leg2Path.nodeIds[0]
    );
    expect(split.midpoint.lat).toBeCloseTo(
      split.pinGraph.nodes.get(split.leg1Path.nodeIds[split.leg1Path.nodeIds.length - 1])!.lat,
      5
    );
    expect(split.midpoint.lon).toBeCloseTo(
      split.pinGraph.nodes.get(split.leg1Path.nodeIds[split.leg1Path.nodeIds.length - 1])!.lon,
      5
    );
    expect(split.midpointName.length).toBeGreaterThan(0);
  });
});

describe('buildRouteLegLinks / buildGoogleMapsLegsForPath', () => {
  test('Leg 1 destination matches Leg 2 origin; each leg ≤9 pins; readable names preserved', () => {
    const osm = buildLongDualCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;

    const half = Math.floor(path.edges.length / 2);
    const saturated = Array.from({ length: 9 }, (_, i) => {
      const edgeIndex = Math.min(half - 1, Math.floor((i / 8) * (half - 1)));
      const edge = path.edges[Math.max(0, edgeIndex)];
      const pt = edge.geometry[Math.floor(edge.geometry.length / 2)];
      return pin(pt.lat, pt.lon, `p${i}`);
    });

    const legs = buildGoogleMapsLegsForPath({
      path,
      graph,
      profile: CORE_SCENIC_PROFILE,
      waypoints: saturated,
      originName: 'Bird Rock Coffee Roasters, La Jolla, CA',
      destinationName: 'Palomar Observatory, CA',
    })!;

    expect(legs).toHaveLength(2);
    expect(legs[0].midpoint).toEqual(legs[1].midpoint);
    expect(legs[0].waypoints.length).toBeLessThanOrEqual(9);
    expect(legs[1].waypoints.length).toBeLessThanOrEqual(9);

    const mid = formatLatLng(legs[0].midpoint);
    const leg1Params = new URL(legs[0].googleMapsUrl).searchParams;
    const leg2Params = new URL(legs[1].googleMapsUrl).searchParams;
    expect(leg1Params.get('origin')).toBe('Bird Rock Coffee Roasters, La Jolla, CA');
    expect(leg1Params.get('destination')).toBe(mid);
    expect(leg2Params.get('origin')).toBe(mid);
    expect(leg2Params.get('destination')).toBe('Palomar Observatory, CA');
  });

  test('buildRouteLegLinks keeps avoid=tolls and optional highways', () => {
    const osm = buildLongDualCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const split = splitGraphPathNearMidpoint(path, graph)!;
    const legs = buildRouteLegLinks({
      leg1Path: split.leg1Path,
      leg2Path: split.leg2Path,
      midpoint: split.midpoint,
      midpointName: split.midpointName,
      leg1Waypoints: [],
      leg2Waypoints: [],
      originName: 'Start Place',
      destinationName: 'End Place',
    });
    expect(legs[0].googleMapsUrl).toContain('avoid=');
    expect(legs[0].googleMapsUrl).toMatch(/tolls/);
  });
});
