import {
  generateScenicRouteOptions,
  pathToWaypoints,
  placeSafeWaypointNear,
  collectJunctionCoordinates,
  clearanceToJunctions,
  deriveRouteOptionTitles,
  roadLabelFromTags,
  selectCorridorDiversePaths,
  summarizeProminentRoads,
  passesScenicQualityBar,
  optimizePinAllocation,
  pathToPolyline,
  startClearanceMetersForSkip,
  buildGoogleMapsLegsForPath,
} from './graphRouteGenerator';
import {
  shouldSplitIntoGoogleMapsLegs,
  MAX_GOOGLE_MAPS_WAYPOINTS,
} from './googleMapsLegs';
import { buildRoadGraph, GraphEdge } from './roadGraph';
import {
  findBestPath,
  findFastestPath,
  pathOverlapFraction,
  CORE_SCENIC_PROFILE,
  GraphPath,
  pathUsesMotorwayEdges,
  scenicPathAvoidsHighways,
} from './graphRouter';
import { buildGoogleMapsDirUrl } from '../googleMapsUrl';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from './scenicSpur';
import { hasUndirectedRetrace, stripOutAndBackSpurs } from './pathContiguity';
import { Coordinates } from '../../types';
import { getDirections } from '../../services/googleMapsService';
import { makeMockDirectionsResult } from '../../testUtils/mockDirections';
import {
  buildSyntheticNetwork,
  buildSyntheticNetworkWithAlternatives,
  buildSingleCorridorNetwork,
  buildScenicWithHighwayBypass,
  buildMultiCorridorSwapNetwork,
  buildTravelTimeCompetitiveAltNetwork,
  buildArterialVsSuburbanZigZagNetwork,
  buildRuralCanyonVsHighwayNetwork,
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
  test('reports staged progress callbacks in order', async () => {
    const stages: string[] = [];
    await generateScenicRouteOptions(buildSyntheticNetwork(), start, end, {
      onProgress: stage => stages.push(stage),
      skipDirections: true,
    });
    expect(stages).toEqual([
      'Building road graph…',
      'Finding canyon routes…',
      'Locking Google Maps pins…',
    ]);
    expect(getDirectionsMock).not.toHaveBeenCalled();
  });

  test('produces the optimal scenic option on a two-road network', async () => {
    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);

    expect(options.length).toBeGreaterThanOrEqual(1);
    expect(options.length).toBeLessThanOrEqual(3);

    const names = options.map(o => o.name);
    expect(new Set(names).size).toBe(names.length);

    // Option 1 uses the unified scenic algorithm — twisty road, road-based title.
    const scenic = options[0];
    expect(scenic.strategy).toBe('scenic');
    expect(scenic.totalTwistiness).toBeGreaterThan(2);
    expect(scenic.name.toLowerCase()).toContain('via');
    expect(scenic.name.toLowerCase()).toContain('twisty');
    scenic.waypoints.forEach(wp => {
      expect(wp.location).toBe('Twisty Road');
    });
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

  test('pure canyon options set avoidHighways and emit avoid=highways in the Maps URL', async () => {
    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end);
    expect(options.length).toBeGreaterThan(0);
    for (const option of options) {
      expect(option.avoidHighways).toBe(true);
      const url = buildGoogleMapsDirUrl({
        origin: `${start.lat},${start.lon}`,
        destination: `${end.lat},${end.lon}`,
        waypoints: option.waypoints.map(wp => wp.coordinates!),
        travelmode: 'driving',
        avoidHighways: option.avoidHighways,
      });
      expect(url).toContain('avoid=highways');
    }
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

    expect(options.length).toBeGreaterThanOrEqual(1);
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

  test('produces up to 3 corridor-diverse options on a multi-corridor graph', async () => {
    const options = await generateScenicRouteOptions(
      buildSyntheticNetworkWithAlternatives(),
      start,
      end
    );

    expect(options.length).toBeGreaterThanOrEqual(2);
    expect(options.length).toBeLessThanOrEqual(3);
    options.forEach(option => {
      expect(option.strategy).toBe('scenic');
      expect(option.name.toLowerCase()).toMatch(/^via /);
      expect(option.pathGeometry!.length).toBeGreaterThan(1);
    });
    // Titles are derived from road names, not old personality profile labels.
    expect(options.some(o => /Twisty Explorer|Balanced Scenic|Most Direct/i.test(o.name))).toBe(
      false
    );
  });

  test('discovers partial-corridor and full-corridor swaps without hardcoding names', async () => {
    const swapStart: Coordinates = { lat: 32.7, lon: -117.05 };
    const swapEnd: Coordinates = { lat: 32.7, lon: -116.8 };
    const options = await generateScenicRouteOptions(
      buildMultiCorridorSwapNetwork(),
      swapStart,
      swapEnd
    );

    expect(options.length).toBeGreaterThanOrEqual(2);
    expect(options.length).toBeLessThanOrEqual(3);

    const titles = options.map(o => o.name);
    expect(titles.every(t => t.startsWith('via '))).toBe(true);
    // No hardcoded Balanced / Twisty / Direct personality names.
    expect(titles.some(t => /Explorer|Balanced|Most Direct/i.test(t))).toBe(false);

    // Option 1 prefers the Shared + South optimal corridor.
    expect(options[0].name).toMatch(/Shared Canyon|South Mesa/);

    // Among kept options we should see either a partial swap (Shared + North)
    // or a full alternate (West Fork), with distinct titles.
    expect(new Set(titles).size).toBe(titles.length);
  });

  test('option 2 keeps a junction-cleared pin on its unique corridor after pruning', async () => {
    const swapStart: Coordinates = { lat: 32.7, lon: -117.05 };
    const swapEnd: Coordinates = { lat: 32.7, lon: -116.85 };
    const options = await generateScenicRouteOptions(
      buildTravelTimeCompetitiveAltNetwork(),
      swapStart,
      swapEnd
    );

    expect(options.length).toBeGreaterThanOrEqual(2);
    const option1 = options[0];
    const option2 = options[1];
    expect(option1.name).toMatch(/Twisty Scenic/);
    expect(option2.name).toMatch(/Fast Alt/);

    // Unique-corridor lock: Option 2 must retain a pin on Fast Alt Corridor
    // even when the OSM travel-time model thinks that corridor is already
    // competitive / fastest (Google may still snap back to Option 1).
    const uniquePin = option2.waypoints.find(wp => wp.location === 'Fast Alt Corridor');
    expect(uniquePin).toBeDefined();
    expect(uniquePin!.coordinates).toBeDefined();

    const graph = buildRoadGraph(buildTravelTimeCompetitiveAltNetwork());
    const junctions = collectJunctionCoordinates(graph);
    expect(clearanceToJunctions(uniquePin!.coordinates!, junctions)).toBeGreaterThanOrEqual(200);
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

describe('corridor-diverse selection + titles', () => {
  test('selectCorridorDiversePaths keeps ≤3 options with ≤75% overlap', () => {
    const graph = buildRoadGraph(buildMultiCorridorSwapNetwork());
    const primary =
      findScenicPathWithCorridorCompletion(
        graph,
        NODE_A_ID,
        NODE_B_ID,
        CORE_SCENIC_PROFILE,
        null
      ) ?? findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;

    expect(primary.edges.some(e => e.tags.name === 'Shared Canyon Rd')).toBe(true);
    expect(primary.edges.some(e => e.tags.name === 'South Mesa Rd')).toBe(true);

    const kept = selectCorridorDiversePaths(
      graph,
      NODE_A_ID,
      NODE_B_ID,
      CORE_SCENIC_PROFILE,
      null,
      primary
    );

    expect(kept.length).toBeGreaterThanOrEqual(2);
    expect(kept.length).toBeLessThanOrEqual(3);

    for (let i = 0; i < kept.length; i++) {
      for (let j = i + 1; j < kept.length; j++) {
        expect(pathOverlapFraction(kept[i], kept[j])).toBeLessThanOrEqual(0.75);
      }
    }

    const roadNames = kept.map(p =>
      [...new Set(p.edges.map(e => e.tags.name).filter(Boolean))]
    );

    // Partial swap: Shared + North (keeps first leg, swaps second).
    const hasPartial = kept.some(
      p =>
        p.edges.some(e => e.tags.name === 'Shared Canyon Rd') &&
        p.edges.some(e => e.tags.name === 'North Ridge Rd')
    );
    // Full swap: West Fork alone.
    const hasFull = kept.some(p => p.edges.every(e => e.tags.name === 'West Fork Canyon'));
    expect(hasPartial).toBe(true);
    expect(hasFull).toBe(true);
    expect(roadNames.flat().length).toBeGreaterThan(2);
  });

  test('direction-aware spur-stub strip keeps corridor diversity instead of dropping to 1 option', () => {
    // Simulates destination-spur completion that approaches the entrance
    // across a short stub opposite its stored OSM from/to, then immediately
    // reverses on the finish leg. Before direction-aware stripping,
    // hasUndirectedRetrace / passesScenicQualityBar rejected every alternate.
    const mkEdge = (
      from: number,
      to: number,
      lengthMeters: number,
      name: string,
      twistiness = 2.5
    ): GraphEdge => ({
      id: `${from}-${to}-${name}`,
      wayId: from * 100 + to,
      from,
      to,
      geometry: [
        { lat: 0, lon: from },
        { lat: 0, lon: to },
      ],
      lengthMeters,
      twistiness,
      highway: 'secondary',
      tags: { name, highway: 'secondary', lanes: '2', maxspeed: '45 mph' },
      penalty: 0,
    });

    const primaryShared = mkEdge(1, 2, 5000, 'Shared Canyon');
    const primarySouth = mkEdge(2, 3, 8000, 'South Mesa');
    const primary: GraphPath = {
      edges: [primaryShared, primarySouth],
      nodeIds: [1, 2, 3],
      totalLengthMeters: 13000,
      averageTwistiness: 2.5,
    };

    const north = mkEdge(2, 3, 9000, 'North Ridge');
    north.id = '2-3-North Ridge';
    const stub = mkEdge(2, 9, 13, 'SpurStub', 0.2); // OSM 2→9
    // Alternate walks stub opposite OSM (9→2) into the join, then reverses.
    const spikedAlternate: GraphPath = {
      edges: [primaryShared, stub, stub, north],
      nodeIds: [1, 2, 9, 2, 3],
      totalLengthMeters: 5000 + 13 + 13 + 9000,
      averageTwistiness: 2.4,
    };

    expect(hasUndirectedRetrace(spikedAlternate)).toBe(true);
    expect(passesScenicQualityBar(spikedAlternate, primary)).toBe(false);

    const cleaned = stripOutAndBackSpurs(spikedAlternate);
    expect(hasUndirectedRetrace(cleaned)).toBe(false);
    expect(cleaned.nodeIds).toEqual([1, 2, 3]);
    expect(passesScenicQualityBar(cleaned, primary)).toBe(true);
    expect(pathOverlapFraction(cleaned, primary)).toBeLessThanOrEqual(0.75);

    // Live diversity on the multi-corridor network still returns >1 option
    // (regression: stub-filtering must not collapse selection to Option 1 only).
    const graph = buildRoadGraph(buildMultiCorridorSwapNetwork());
    const livePrimary =
      findScenicPathWithCorridorCompletion(
        graph,
        NODE_A_ID,
        NODE_B_ID,
        CORE_SCENIC_PROFILE,
        null
      ) ?? findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const kept = selectCorridorDiversePaths(
      graph,
      NODE_A_ID,
      NODE_B_ID,
      CORE_SCENIC_PROFILE,
      null,
      livePrimary
    );
    expect(kept.length).toBeGreaterThanOrEqual(2);
  });

  test('roadLabelFromTags and summarizeProminentRoads dedupe equivalent highway designations', () => {
    expect(roadLabelFromTags({ name: 'Route 79' })).toBe('CA-79');
    expect(roadLabelFromTags({ ref: 'CA 79' })).toBe('CA-79');
    expect(roadLabelFromTags({ name: 'State Route 79' })).toBe('CA-79');

    const graph = buildRoadGraph(buildMultiCorridorSwapNetwork());
    // Inject equivalent CA-79 aliases onto one corridor edge set via a synthetic path.
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const aliased = {
      ...path,
      edges: path.edges.map((edge, i) =>
        i === 0
          ? { ...edge, tags: { ...edge.tags, name: 'Route 79' } }
          : i === 1
            ? { ...edge, tags: { ...edge.tags, name: 'CA 79' } }
            : edge
      ),
    };
    const summary = summarizeProminentRoads(aliased, 5);
    const ca79Hits = summary.filter((label) => /CA-79|Route 79|CA 79/i.test(label));
    expect(ca79Hits.length).toBeLessThanOrEqual(1);
  });

  test('deriveRouteOptionTitles builds via-labels from OSM names without hardcoding', () => {
    const graph = buildRoadGraph(buildMultiCorridorSwapNetwork());
    const south = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(south.edges.some(e => e.tags.name === 'South Mesa Rd')).toBe(true);

    const penalties = new Map<string, number>();
    south.edges
      .filter(e => e.tags.name === 'South Mesa Rd')
      .forEach(e => penalties.set(e.id, 3.5));
    const north = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE, penalties)!;
    expect(north.edges.some(e => e.tags.name === 'North Ridge Rd')).toBe(true);

    const titles = deriveRouteOptionTitles([south, north]);
    expect(titles).toHaveLength(2);
    expect(titles[0]).toMatch(/^via /);
    expect(titles[1]).toMatch(/^via /);
    expect(titles[0]).not.toEqual(titles[1]);
    // Distinctive second-leg names should appear when they differentiate options.
    expect(titles.some(t => t.includes('North Ridge'))).toBe(true);
    expect(titles.some(t => t.includes('South Mesa'))).toBe(true);
    expect(titles.every(t => !/Twisty Explorer|Balanced|Most Direct/i.test(t))).toBe(true);
  });
});

describe('pathToWaypoints (fastest-path divergence anchoring)', () => {
  test('uses zero waypoints on a short mild corridor that is already the fastest path', () => {
    // Short / mild-twist single corridor stays under the protected-canyon
    // lock thresholds — no divergence alternate and no canyon lock → 0 pins.
    const osm = buildSingleCorridorNetwork();
    const graph = buildRoadGraph(osm);
    const profile = CORE_SCENIC_PROFILE;
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, profile)!;
    expect(path).toBeDefined();
    expect(path.totalLengthMeters).toBeLessThan(4500);

    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID)!;
    expect(fastest.edges.map(e => e.id)).toEqual(path.edges.map(e => e.id));

    const waypoints = pathToWaypoints(path, profile, graph);
    expect(waypoints).toEqual([]);
  });

  test('motorway-bridge paths omit avoid=highways for divergence and Maps URLs', () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    // Simulate a scenic option that hops a motorway bridge (path uses motorway edges).
    const bridgePath = findFastestPath(graph, NODE_A_ID, NODE_B_ID)!;
    expect(pathUsesMotorwayEdges(bridgePath)).toBe(true);
    expect(scenicPathAvoidsHighways(bridgePath)).toBe(false);

    // With avoidHighways=false, fastest already matches the motorway path → no pins.
    const waypoints = pathToWaypoints(bridgePath, CORE_SCENIC_PROFILE, graph);
    expect(waypoints).toEqual([]);

    const url = buildGoogleMapsDirUrl({
      origin: '32.75,-117.0',
      destination: '32.75,-116.7',
      waypoints: [],
      travelmode: 'driving',
      avoidHighways: scenicPathAvoidsHighways(bridgePath),
    });
    expect(url).not.toContain('avoid=highways');
    expect(url).not.toContain('avoid=');
  });

  test('tiny freeway hop keeps avoidHighways true for divergence and Maps URLs', () => {
    const osm = buildLongScenicWithTinyMotorwayHop();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path).toBeDefined();
    expect(pathUsesMotorwayEdges(path)).toBe(true);
    const motorMeters = path.edges
      .filter(e => e.highway === 'motorway' || e.highway === 'motorway_link')
      .reduce((s, e) => s + e.lengthMeters, 0);
    expect(motorMeters).toBeGreaterThan(0);
    expect(motorMeters).toBeLessThan(5000);
    expect(motorMeters / path.totalLengthMeters).toBeLessThan(0.04);
    expect(scenicPathAvoidsHighways(path)).toBe(true);

    // Divergence must use the same avoidHighways boolean as the share URL.
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    const url = buildGoogleMapsDirUrl({
      origin: '32.70,-117.40',
      destination: '32.70,-116.10',
      waypoints: waypoints.map(wp => ({
        lat: wp.coordinates!.lat,
        lon: wp.coordinates!.lon,
      })),
      travelmode: 'driving',
      avoidHighways: scenicPathAvoidsHighways(path),
    });
    expect(url).toContain('avoid=highways');
  });

  test('long route near 9-pin cap prioritizes high-twist canyon over suburban peels', () => {
    const osm = buildLongSuburbanThenBigCanyonNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(120000);
    expect(path.edges.some(e => e.tags.name === 'Big Twist Canyon')).toBe(true);

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    // At least one pin must land on the far high-twist canyon — not only early
    // mild suburban secondaries — when the 9-pin budget is contested.
    expect(waypoints.some(wp => wp.location === 'Big Twist Canyon')).toBe(true);

    const canyonPins = waypoints.filter(wp => wp.location === 'Big Twist Canyon');
    const suburbanPins = waypoints.filter(wp => wp.location === 'Mild Suburb Rd');
    // Far canyon must not be starved: canyon pins >= suburban when both exist,
    // or canyon has pins even if suburban also got some.
    expect(canyonPins.length).toBeGreaterThanOrEqual(1);
    if (suburbanPins.length > 0) {
      expect(canyonPins.length).toBeGreaterThanOrEqual(suburbanPins.length);
    }
  });

  test('pre-locks do not starve divergence on a long alternative with an 80 km far loop', () => {
    // Models Bird Rock → Palomar Option 2: many early short twisty suburban
    // peels + a unique mid corridor + an ~80 km far high-twist loop that
    // fastest would skip. Canyon/unique pre-locks must not eat the 9-pin
    // budget before divergence covers the far loop, and must not stack
    // unique-corridor + canyon-lock on the same road.
    const osm = buildPreLockStarvationNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(150000);
    expect(path.edges.some(e => e.tags.name === 'Far Loop Canyon')).toBe(true);

    // Prior option shares the early suburb approach so mid/far stretches are
    // "unique corridor" on this alternative.
    const priorPath = {
      ...path,
      edges: path.edges.filter(e => e.tags.name === 'Short Suburb A'),
    };
    expect(priorPath.edges.length).toBeGreaterThan(0);

    const waypoints = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      null,
      [priorPath as typeof path]
    );
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    // The 80 km far loop must get at least one pin.
    const farPins = waypoints.filter(wp => wp.location === 'Far Loop Canyon');
    expect(farPins.length).toBeGreaterThanOrEqual(1);

    // No huge unpinned gap: at least one far-loop pin past the unique mid
    // corridor mouth (~-117.15), well into the 80 km loop.
    const farLons = farPins.map(wp => wp.coordinates!.lon);
    expect(Math.max(...farLons)).toBeGreaterThan(-117.0);

    // Never stack unique-corridor + canyon-lock on the same named road.
    const byRoad = new Map<string, Set<string>>();
    for (const wp of waypoints) {
      const reasons = byRoad.get(wp.location) ?? new Set();
      if (wp.pinReason) reasons.add(wp.pinReason);
      byRoad.set(wp.location, reasons);
    }
    for (const [, reasons] of byRoad) {
      expect(reasons.has('unique-corridor') && reasons.has('canyon-lock')).toBe(false);
    }

    // Short suburban peels must not dominate the pin budget.
    const shortSuburbPins = waypoints.filter(
      wp => wp.location === 'Short Suburb A' || wp.location === 'Short Suburb B'
    );
    expect(shortSuburbPins.length).toBeLessThanOrEqual(farPins.length + 1);
  });

  test('places its waypoint mid-canyon against the non-freeway shortcut', () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    const profile = CORE_SCENIC_PROFILE;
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
    // °/km canyon locks can sit slightly off exact mid-corridor; keep near-mid.
    expect(nearestToMid.d).toBeLessThan(0.09);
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
    const profile = CORE_SCENIC_PROFILE;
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

  test('uses spare pin slots on a skipped twisty canyon instead of stopping early', () => {
    // ~28 km canyon with a primary bypass: Stage 2 must keep filling while
    // skipped ≥2 km remain — under-pinning (3–6 of 9) lets Google peel.
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);

    expect(waypoints.length).toBeGreaterThanOrEqual(4);
    expect(waypoints.length).toBeLessThanOrEqual(9);
    expect(waypoints.every(wp => wp.location === 'Canyon Road')).toBe(true);
  });

  test('prefers a long uninterrupted edge over a short edge next to a side-street junction', () => {
    // Corridor with a residential branch mid-way (Vista-style), then a long
    // clean secondary stretch. Targeting near the junction must relocate onto
    // the long edge midpoint with high junction clearance.
    const osm = buildCorridorWithSideStreetJunction();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, 1, 2, CORE_SCENIC_PROFILE)!;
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
  test('prunes redundant densify pins but keeps protected canyon locks', () => {
    // Long scenic secondary (~55 km) with a parallel primary bypass. Coverage
    // densifies many mid-canyon pins; pruning must collapse unprotected densify
    // while retaining protected canyon locks (~1 / 15 km).
    const osm = buildLongCanyonWithArterialBypass();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.edges.some(e => e.tags.name === 'Long Canyon')).toBe(true);

    const fastestAvoiding = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'Arterial Bypass')).toBe(true);
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'Long Canyon')).toBe(false);

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    // ~55 km canyon → several protected locks; still under the 9-pin cap and
    // well above the old "collapse to 0 / 1" regression.
    expect(waypoints.length).toBeGreaterThanOrEqual(3);
    expect(waypoints.length).toBeLessThanOrEqual(9);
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
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);

    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.every(wp => wp.location === 'Canyon Road')).toBe(true);

    // With zero intermediates, avoid=highways takes the primary — so at least
    // one retained pin must be doing real divergence work.
    const fastestOpen = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastestOpen.edges.some(e => e.tags.name === 'State Route Bypass')).toBe(true);
  });

  test('long twisty canyon keeps protected anchors even when local fastest agrees', () => {
    // Unbranched long high-twist secondary: findFastestPath matches scenic, so
    // divergence alone would place 0 pins — protected canyon locks must still
    // retain anchors (never prune back to 0).
    const osm = buildLongTwistySingleCanyon();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(20000);
    expect(path.averageTwistiness).toBeGreaterThanOrEqual(1.2);

    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID, { avoidHighways: true })!;
    expect(fastest.edges.map(e => e.id)).toEqual(path.edges.map(e => e.id));

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    // ~25 km canyon → at least 2 protected locks (~1 / 15 km).
    expect(waypoints.length).toBeGreaterThanOrEqual(2);
    expect(waypoints.length).toBeLessThanOrEqual(5);
    expect(waypoints.every(wp => wp.location === 'Lone Canyon')).toBe(true);

    const junctions = collectJunctionCoordinates(graph);
    waypoints.forEach(wp => {
      expect(clearanceToJunctions(wp.coordinates!, junctions)).toBeGreaterThanOrEqual(200);
    });
  });

  test('propagates pinReason from placement (canyon-lock when divergence agrees)', () => {
    const osm = buildLongTwistySingleCanyon();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeGreaterThanOrEqual(1);
    // Local fastest matches scenic → protected canyon locks (+ optional densify).
    expect(waypoints.some(wp => wp.pinReason === 'canyon-lock')).toBe(true);
    expect(
      waypoints.every(wp => wp.pinReason === 'canyon-lock' || wp.pinReason === 'densify')
    ).toBe(true);
  });

  test('propagates divergence pinReason against a non-freeway shortcut', () => {
    const osm = buildScenicWithHighwayBypass();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.some(wp => wp.pinReason === 'divergence' || wp.pinReason === 'canyon-lock')).toBe(
      true
    );
    expect(waypoints.every(wp => typeof wp.pinReason === 'string')).toBe(true);
  });
});

describe('pathToWaypoints (destination-spur far-entrance lock)', () => {
  test('spur entrance lock survives alongside many protected canyon locks', () => {
    // Long twisty canyon into a destination spur: canyon locks would previously
    // place a mid-spur pin within 4.5 km of the entrance and skip Banner-Grade-
    // style approach locking — Google then west-side U-turns. Spur lock must
    // run first and remain even when canyon locks fill the budget.
    const osm = buildLongCanyonIntoDestinationSpur();
    const graph = buildRoadGraph(osm);
    const profile = CORE_SCENIC_PROFILE;
    const startNode = graph.nodes.get(1)!;
    const endNode = graph.nodes.get(8)!;

    const spur = findDestinationScenicSpur(graph, endNode);
    expect(spur).not.toBeNull();

    const path = findScenicPathWithCorridorCompletion(
      graph,
      startNode.id,
      endNode.id,
      profile,
      spur
    )!;
    expect(path.nodeIds).toContain(spur!.entranceNodeId);
    expect(path.totalLengthMeters).toBeGreaterThan(25000);

    const waypoints = pathToWaypoints(path, profile, graph, spur);
    expect(waypoints.length).toBeGreaterThanOrEqual(3);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    const entrance = graph.nodes.get(spur!.entranceNodeId)!;
    const spurLen = spur!.totalLengthMeters;
    // Must keep a far-entrance lock (approach / first ~28% of spur) — not only
    // a mid/exit-half pin on the spur.
    const entranceLock = waypoints.find(wp => {
      const dEnt = calculateDistance(wp.coordinates!, entrance);
      const dEnd = calculateDistance(wp.coordinates!, endNode);
      return dEnt < spurLen * 0.35 && dEnt < dEnd;
    });
    expect(entranceLock).toBeDefined();
    expect(
      entranceLock!.location === 'Through Highway' || entranceLock!.location === 'Canyon Spur'
    ).toBe(true);

    // Canyon corridor still gets protected anchors (not crowded out entirely).
    const canyonPins = waypoints.filter(wp => wp.location === 'Long Canyon');
    expect(canyonPins.length).toBeGreaterThanOrEqual(1);
  });

  test('locks the far spur entrance so a near-side out-and-back cannot win', () => {
    // Destination at the west tip of a twisty spur; a cheap cross-cut enters
    // mid-spur from the north. Without a far-entrance lock, Google can reach
    // a destination-side pin from the near side and U-turn. The lock must sit
    // on the through-road approach (or early spur) and survive pruning.
    const osm = buildSpurNetworkForEntranceLock();
    const graph = buildRoadGraph(osm);
    const profile = CORE_SCENIC_PROFILE;
    const startNode = graph.nodes.get(1)!;
    const endNode = graph.nodes.get(8)!;

    const spur = findDestinationScenicSpur(graph, endNode);
    expect(spur).not.toBeNull();
    expect(spur!.entranceNodeId).toBe(5);

    const path = findScenicPathWithCorridorCompletion(
      graph,
      startNode.id,
      endNode.id,
      profile,
      spur
    )!;
    expect(path.nodeIds).toContain(spur!.entranceNodeId);
    expect(path.edges.some(e => e.tags.name === 'Cross Cut')).toBe(false);

    const waypoints = pathToWaypoints(path, profile, graph, spur);
    expect(waypoints.length).toBeGreaterThan(0);

    const entrance = graph.nodes.get(spur!.entranceNodeId)!;
    const spurLen = spur!.totalLengthMeters;
    // Far-entrance lock: closer to the entrance than to the destination, and
    // within the approach / first-third of the spur (never dest-half only).
    const lock = waypoints.find(wp => {
      const dEnt = calculateDistance(wp.coordinates!, entrance);
      const dEnd = calculateDistance(wp.coordinates!, endNode);
      return dEnt < spurLen * 0.4 && dEnt < dEnd;
    });
    expect(lock).toBeDefined();
    // Prefer through-road approach; early spur is acceptable fallback.
    expect(
      lock!.location === 'Through Highway' || lock!.location === 'Canyon Spur'
    ).toBe(true);

    // Junction clearance preserved on the lock.
    const junctions = collectJunctionCoordinates(graph);
    expect(clearanceToJunctions(lock!.coordinates!, junctions)).toBeGreaterThanOrEqual(200);

    // Naive scenic routing (no spur completion) takes the near-side cross-cut
    // — proving a destination-only pin would be approachable the wrong way.
    const naive = findBestPath(graph, startNode.id, endNode.id, profile)!;
    expect(naive.edges.some(e => e.tags.name === 'Cross Cut')).toBe(true);

    // Forcing the lock as a via (Google visiting the entrance pin) requires
    // the through-highway far-junction approach — not the cross-cut.
    const viaEntrance = findFastestPath(graph, startNode.id, spur!.entranceNodeId, {
      avoidHighways: true,
    })!;
    expect(viaEntrance.edges.some(e => e.tags.name === 'Through Highway')).toBe(true);
    expect(viaEntrance.edges.some(e => e.tags.name === 'Cross Cut')).toBe(false);

    // Pruning must not drop the entrance lock (protected): still present after
    // a full pathToWaypoints pass that includes backward pruning.
    const stillLocked = waypoints.some(wp => {
      const dEnt = calculateDistance(wp.coordinates!, entrance);
      const dEnd = calculateDistance(wp.coordinates!, endNode);
      return dEnt < spurLen * 0.4 && dEnt < dEnd;
    });
    expect(stillLocked).toBe(true);
  });

  test('places a mid-spur coverage pin when spare slots remain on a long twisty spur', () => {
    // Models Wynola-class destination spurs: far-entrance lock alone is not
    // enough — Google still skips onto the parallel primary unless a mid-spur
    // pin forces the scenic final leg (Hooleys Opt 2 left Wynola unpinned).
    const osm = buildLongSpurWithParallelPrimary();
    const graph = buildRoadGraph(osm);
    const profile = CORE_SCENIC_PROFILE;
    const startNode = graph.nodes.get(1)!;
    const endNode = graph.nodes.get(8)!;

    const spur = findDestinationScenicSpur(graph, endNode);
    expect(spur).not.toBeNull();
    expect(spur!.totalLengthMeters).toBeGreaterThan(5000);

    const path = findScenicPathWithCorridorCompletion(
      graph,
      startNode.id,
      endNode.id,
      profile,
      spur
    )!;
    expect(path.nodeIds).toContain(spur!.entranceNodeId);

    const waypoints = pathToWaypoints(path, profile, graph, spur);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);

    const entrance = graph.nodes.get(spur!.entranceNodeId)!;
    const spurPins = waypoints.filter(wp => wp.location === 'Long Canyon Spur');
    // Far-entrance may sit on Through Highway; mid-spur must land on the spur.
    expect(spurPins.length + waypoints.filter(wp => wp.location === 'Through Highway').length).toBeGreaterThanOrEqual(1);

    const midSpurPin = waypoints.find(wp => {
      if (wp.location !== 'Long Canyon Spur') return false;
      const dEnt = calculateDistance(wp.coordinates!, entrance);
      const dEnd = calculateDistance(wp.coordinates!, endNode);
      // Beyond early entrance third, closer to mid than to either tip.
      return dEnt > spur!.totalLengthMeters * 0.25 && dEnd > spur!.totalLengthMeters * 0.15;
    });
    expect(midSpurPin).toBeDefined();
  });
});

describe('pathToWaypoints (global pin reallocation)', () => {
  test('at 9/9 pins, swaps a weak pin to cover a 25–40 km skipped canyon stretch', () => {
    // Models Bird Rock Opt 3 / Malibu Opt 2: divergence + unique fill the
    // budget while OSM already sees a multi-dozen-km skip; reallocation must
    // evict a weak pin (including unique-corridor) for the mid-skip hole.
    const osm = buildFullBudgetSkippedCanyonNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.edges.some(e => e.tags.name === 'Big Skip Canyon')).toBe(true);

    const priorPath = {
      ...path,
      edges: path.edges.filter(
        e => e.tags.name === 'Early Peel A' || e.tags.name === 'Early Peel B'
      ),
    };
    expect(priorPath.edges.length).toBeGreaterThan(0);

    const waypoints = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      null,
      [priorPath as typeof path]
    );
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);
    // The skipped mid canyon must receive at least one pin after reallocation.
    expect(waypoints.some(wp => wp.location === 'Big Skip Canyon')).toBe(true);
  });

  test('covers a ~40 km unpinned twisty gap even when findFastestPath agrees', () => {
    // Models Malibu Opt 1 West Potrero: local fastest agrees across a long
    // twisty corridor, but Google still peels — reallocation must use a spare
    // slot or swap for that twisty gap.
    const osm = buildLongTwistyGapNoBypassNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(50000);

    const fastest = findFastestPath(graph, NODE_A_ID, NODE_B_ID, {
      avoidHighways: true,
    })!;
    // No arterial alternate → local travel-time agrees with scenic.
    expect(fastest.edges.map(e => e.id)).toEqual(path.edges.map(e => e.id));

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);
    expect(waypoints.some(wp => wp.location === 'Long Twisty Gap')).toBe(true);

    // At least one pin lands in the mid third of the long twisty stretch.
    const midPins = waypoints.filter(wp => {
      if (wp.location !== 'Long Twisty Gap') return false;
      // Corridor runs ~−117.35 → −116.95; mid third ≈ −117.22 … −117.08
      return wp.coordinates!.lon > -117.25 && wp.coordinates!.lon < -117.05;
    });
    expect(midPins.length).toBeGreaterThanOrEqual(1);
  });

  test('optimizePinAllocation converges without oscillating at full budget', () => {
    const osm = buildFullBudgetSkippedCanyonNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const priorPath = {
      ...path,
      edges: path.edges.filter(e => e.tags.name === 'Early Peel A'),
    };

    // Deterministic + hysteretic: identical inputs → identical pin sets.
    const first = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      null,
      [priorPath as typeof path]
    );
    const second = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      null,
      [priorPath as typeof path]
    );
    expect(second.map(wp => `${wp.coordinates!.lat},${wp.coordinates!.lon}`)).toEqual(
      first.map(wp => `${wp.coordinates!.lat},${wp.coordinates!.lon}`)
    );
    expect(first.length).toBeLessThanOrEqual(9);
    expect(first.some(wp => wp.location === 'Big Skip Canyon')).toBe(true);
    // Export stays reachable for direct unit calls in future harnesses.
    expect(typeof optimizePinAllocation).toBe('function');
    expect(typeof pathToPolyline).toBe('function');
  });

  test('same-run rebalance refuses to drop a load-bearing pin that opens a large skip', () => {
    // Two close pins on the same canyon with an arterial peel between their
    // outer neighbors: dropping either opens a large skip — rebalance must keep
    // the load-bearing pin (Bird Rock Opt 1 Highland Valley regression).
    const osm = buildLoadBearingSameRunPairNetwork();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.edges.some(e => e.tags.name === 'Load Bearing Canyon')).toBe(true);

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    const canyonPins = waypoints.filter(wp => wp.location === 'Load Bearing Canyon');
    // Must keep enough canyon pins that the arterial peel stays blocked.
    expect(canyonPins.length).toBeGreaterThanOrEqual(2);

    // With all canyon pins removed from a copy of the path, avoid=highways
    // would take the arterial — so retaining ≥2 pins is doing real work.
    const fastestAvoiding = findFastestPath(graph, NODE_A_ID, NODE_B_ID, {
      avoidHighways: true,
    })!;
    expect(fastestAvoiding.edges.some(e => e.tags.name === 'Arterial Peel')).toBe(
      true
    );
  });
});

describe('pathToWaypoints (under-pinning regressions)', () => {
  test('long bypassed canyon keeps ≥7 pins so spare slots are not left idle', () => {
    // Models Hooleys Opt 1 / Malibu under-pinning: a long twisty secondary
    // with an arterial bypass must not stop at 3–6 pins while ≤9 slots remain.
    const osm = buildLongCanyonWithArterialBypass();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(40000);

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeGreaterThanOrEqual(7);
    expect(waypoints.length).toBeLessThanOrEqual(9);
    expect(waypoints.every(wp => wp.location === 'Long Canyon')).toBe(true);
  });

  test('destination mid-spur lock survives Stage 3 prune/optimize', () => {
    const osm = buildLongSpurWithParallelPrimary();
    const graph = buildRoadGraph(osm);
    const profile = CORE_SCENIC_PROFILE;
    const startNode = graph.nodes.get(1)!;
    const endNode = graph.nodes.get(8)!;
    const spur = findDestinationScenicSpur(graph, endNode);
    expect(spur).not.toBeNull();
    expect(spur!.totalLengthMeters).toBeGreaterThan(5000);

    const path = findScenicPathWithCorridorCompletion(
      graph,
      startNode.id,
      endNode.id,
      profile,
      spur
    )!;
    const waypoints = pathToWaypoints(path, profile, graph, spur);
    const entrance = graph.nodes.get(spur!.entranceNodeId)!;
    const midSpurPin = waypoints.find(wp => {
      if (wp.location !== 'Long Canyon Spur') return false;
      const dEnt = calculateDistance(wp.coordinates!, entrance);
      const dEnd = calculateDistance(wp.coordinates!, endNode);
      return dEnt > spur!.totalLengthMeters * 0.25 && dEnd > spur!.totalLengthMeters * 0.15;
    });
    expect(midSpurPin).toBeDefined();
    // densify reason marks Stage-1 mid-spur; must not be pruned away.
    expect(midSpurPin!.pinReason === 'densify' || midSpurPin!.pinReason === 'canyon-lock').toBe(
      true
    );
  });
});

describe('pathToWaypoints (twisty gap coverage + same-run spacing)', () => {
  test('fills ~25 km twisty unpinned gaps even when local fastest agrees', () => {
    // Regression: Couser / Mulholland / West-Potrero holes were 21–41 km
    // between pins — the old 45 km large-gap threshold left them bare.
    const osm = buildTwoCanyonsWithMidTwistyGap();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(50000);
    expect(path.edges.some(e => e.tags.name === 'Mid Twist Gap')).toBe(true);

    // No arterial alternate on Mid Twist Gap → local fastest may agree; large
    // gap coverage must still place a pin on the ~28 km mid stretch.
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeGreaterThan(0);
    expect(waypoints.length).toBeLessThanOrEqual(9);
    expect(waypoints.some(wp => wp.location === 'Mid Twist Gap')).toBe(true);
  });

  test('long canyon keeps 2+ well-spaced pins instead of a tight stack', () => {
    // Lyons Valley needs 2–3 pins, but not two stacked ~2.4 km apart.
    // Densify vs canyon-lock on the same high-twist run must stay ≥ ~9 km.
    const osm = buildLongTwistySingleCanyon();
    const graph = buildRoadGraph(osm);
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    expect(path.totalLengthMeters).toBeGreaterThan(20000);

    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeGreaterThanOrEqual(2);
    expect(waypoints.every(wp => wp.location === 'Lone Canyon')).toBe(true);

    const sorted = [...waypoints].sort(
      (a, b) => a.coordinates!.lon - b.coordinates!.lon
    );
    for (let i = 0; i < sorted.length - 1; i++) {
      const gap = calculateDistance(sorted[i].coordinates!, sorted[i + 1].coordinates!);
      // Same-run densify must not stack ~2.4 km from a canyon lock.
      expect(gap).toBeGreaterThan(5000);
    }
  });
});

/**
 * Early short peels + ~35 km mid canyon with arterial bypass + far unique
 * stretch. As an alternative, unique/divergence can fill 9 pins while leaving
 * the mid skip bare — global reallocation must swap a weak pin onto it.
 */
function buildFullBudgetSkippedCanyonNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.5;
  const afterPeels = -117.35; // ~15 km of early peels
  const afterSkip = -117.0; // ~35 km Big Skip Canyon
  const eastLon = -116.7; // ~30 km far unique
  const baseLat = 32.75;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(8001, baseLat, afterPeels);
  addNode(8002, baseLat, afterSkip);
  addNode(NODE_B_ID, baseLat, eastLon);

  // Two short early peels (unique prior shares these).
  const peelA = [NODE_A_ID];
  for (let i = 1; i < 6; i++) {
    const id = 8100 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.012 : 0), westLon + (0.07 * i) / 6);
    peelA.push(id);
  }
  const midPeel = 8110;
  addNode(midPeel, baseLat, westLon + 0.08);
  peelA.push(midPeel);
  elements.push({
    type: 'way',
    id: 8100,
    nodes: peelA,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Early Peel A',
    },
  });

  const peelB = [midPeel];
  for (let i = 1; i < 6; i++) {
    const id = 8200 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.012 : 0), westLon + 0.08 + (0.07 * i) / 6);
    peelB.push(id);
  }
  peelB.push(8001);
  elements.push({
    type: 'way',
    id: 8200,
    nodes: peelB,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Early Peel B',
    },
  });

  // ~35 km high-twist canyon with arterial bypass (the starved skip).
  const skipIds = [8001];
  for (let i = 1; i < 28; i++) {
    const id = 8300 + i;
    addNode(
      id,
      baseLat + (i % 2 === 1 ? 0.015 : 0),
      afterPeels + (afterSkip - afterPeels) * (i / 28)
    );
    skipIds.push(id);
  }
  skipIds.push(8002);
  elements.push({
    type: 'way',
    id: 8300,
    nodes: skipIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Big Skip Canyon',
    },
  });

  // Far unique corridor.
  const farIds = [8002];
  for (let i = 1; i < 20; i++) {
    const id = 8400 + i;
    addNode(
      id,
      baseLat + (i % 2 === 1 ? 0.014 : 0),
      afterSkip + (eastLon - afterSkip) * (i / 20)
    );
    farIds.push(id);
  }
  farIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 8400,
    nodes: farIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Far Unique Canyon',
    },
  });

  // Parallel primary arterial (fastest under avoid=highways for peels + skip).
  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 30; i++) {
    const id = 8500 + i;
    addNode(id, baseLat - 0.025, westLon + (eastLon - westLon) * (i / 31));
    arterialIds.push(id);
  }
  arterialIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 8500,
    nodes: arterialIds,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Arterial Bypass',
    },
  });

  return { elements };
}

/**
 * ~55 km unbranched high-twist secondary (no arterial) — local fastest agrees,
 * but a long twisty gap must still get mid-corridor pins via reallocation /
 * large-gap / canyon locks (West Potrero–class).
 */
function buildLongTwistyGapNoBypassNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.35;
  const eastLon = -116.85; // ~50+ km
  const baseLat = 32.8;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  const ids = [NODE_A_ID];
  for (let i = 1; i < 40; i++) {
    const id = 9000 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.016 : 0), westLon + (eastLon - westLon) * (i / 40));
    ids.push(id);
  }
  ids.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9000,
    nodes: ids,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Long Twisty Gap',
    },
  });

  return { elements };
}

/**
 * Twisty canyon with arterial bypass; canyon locks / divergence place multiple
 * pins on the canyon. Same-run rebalance must not drop a load-bearing pin that
 * would reopen the arterial peel (Highland Valley regression).
 */
function buildLoadBearingSameRunPairNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.2;
  const eastLon = -116.85; // ~35 km
  const baseLat = 32.78;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  const canyonIds = [NODE_A_ID];
  for (let i = 1; i < 28; i++) {
    const id = 9100 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.015 : 0), westLon + (eastLon - westLon) * (i / 28));
    canyonIds.push(id);
  }
  canyonIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9100,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Load Bearing Canyon',
    },
  });

  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 18; i++) {
    const id = 9200 + i;
    addNode(id, baseLat - 0.02, westLon + (eastLon - westLon) * (i / 19));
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
      name: 'Arterial Peel',
    },
  });

  return { elements };
}

/**
 * Long twisty destination spur (~9+ km) with a parallel primary from the
 * entrance to the destination — models Wynola vs CA-78/Banner Rd skip.
 */
function buildLongSpurWithParallelPrimary(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  addNode(1, 32.70, -117.12); // start
  addNode(5, 32.76, -116.90); // east spur entrance
  addNode(8, 32.76, -117.02); // spur west tip = end (~11 km)

  const primaryNodes = [1];
  for (let i = 1; i <= 12; i++) {
    const id = 10 + i;
    addNode(id, 32.70 + (0.06 * i) / 12, -117.12 + (0.22 * i) / 12);
    primaryNodes.push(id);
  }
  primaryNodes.push(5);
  elements.push({
    type: 'way',
    id: 100,
    nodes: primaryNodes,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Through Highway',
    },
  });

  // Twisty spur entrance → end.
  const spurNodes = [5];
  for (let i = 1; i <= 14; i++) {
    const id = 100 + i;
    addNode(id, 32.76 + (i % 2 === 1 ? 0.014 : 0), -116.90 - (0.12 * i) / 14);
    spurNodes.push(id);
  }
  spurNodes.push(8);
  elements.push({
    type: 'way',
    id: 200,
    nodes: spurNodes,
    tags: {
      highway: 'tertiary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '35 mph',
      name: 'Long Canyon Spur',
    },
  });

  // Parallel primary from entrance to end (faster skip).
  const skipNodes = [5];
  for (let i = 1; i <= 8; i++) {
    const id = 300 + i;
    addNode(id, 32.755, -116.90 - (0.12 * i) / 9);
    skipNodes.push(id);
  }
  skipNodes.push(8);
  elements.push({
    type: 'way',
    id: 300,
    nodes: skipNodes,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Parallel Skip',
    },
  });

  return { elements };
}

/**
 * West canyon (~12 km) + mid high-twist gap (~28 km) + east canyon (~12 km).
 * No arterial parallel on the mid gap so local fastest often agrees — large
 * gap coverage must still pin the mid stretch under the ~23 km threshold.
 */
function buildTwoCanyonsWithMidTwistyGap(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.4;
  const midWest = -117.28; // ~12 km
  const midEast = -117.0; // ~28 km mid gap
  const eastLon = -116.88; // ~12 km
  const baseLat = 32.75;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(7001, baseLat, midWest);
  addNode(7002, baseLat, midEast);
  addNode(NODE_B_ID, baseLat, eastLon);

  const westIds = [NODE_A_ID];
  for (let i = 1; i < 10; i++) {
    const id = 7100 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.012 : 0), westLon + (midWest - westLon) * (i / 10));
    westIds.push(id);
  }
  westIds.push(7001);
  elements.push({
    type: 'way',
    id: 7100,
    nodes: westIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'West Short Canyon',
    },
  });

  const midIds = [7001];
  for (let i = 1; i < 24; i++) {
    const id = 7200 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.015 : 0), midWest + (midEast - midWest) * (i / 24));
    midIds.push(id);
  }
  midIds.push(7002);
  elements.push({
    type: 'way',
    id: 7200,
    nodes: midIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Mid Twist Gap',
    },
  });

  const eastIds = [7002];
  for (let i = 1; i < 10; i++) {
    const id = 7300 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.012 : 0), midEast + (eastLon - midEast) * (i / 10));
    eastIds.push(id);
  }
  eastIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 7300,
    nodes: eastIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'East Short Canyon',
    },
  });

  return { elements };
}

/**
 * Destination spur with a near-side cross-cut. Geometry stays within the
 * spur detector's extent (~8 km from the destination) while the through-
 * highway approach is long enough for a junction-cleared entrance lock.
 *
 *   Start ── Through Highway (primary) ──────────────── East junction (5)
 *                │                                            │
 *                │ Cross Cut                                  │ Canyon Spur
 *                │                                            │
 *                └────────── Mid spur (7) ────────────────────┘
 *                              │
 *                           End (8, west tip)
 */
function buildSpurNetworkForEntranceLock(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  addNode(1, 32.70, -117.12); // start
  addNode(5, 32.76, -116.90); // east spur/primary junction
  addNode(7, 32.76, -116.96); // mid spur
  addNode(8, 32.76, -117.00); // spur west tip = end (~9 km from entrance)

  // Long primary approach so a lock can sit ≥4 km from endpoints and
  // ≥200 m from the spur mouth junction.
  const primaryNodes = [1];
  for (let i = 1; i <= 12; i++) {
    const id = 10 + i;
    addNode(id, 32.70 + (0.06 * i) / 12, -117.12 + (0.22 * i) / 12);
    primaryNodes.push(id);
  }
  primaryNodes.push(5);
  elements.push({
    type: 'way',
    id: 100,
    nodes: primaryNodes,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Through Highway',
    },
  });

  const spurNodes = [5];
  for (let i = 1; i <= 5; i++) {
    const id = 100 + i;
    addNode(id, 32.76 + (i % 2 === 1 ? 0.012 : 0), -116.90 - (0.06 * i) / 6);
    spurNodes.push(id);
  }
  spurNodes.push(7);
  for (let i = 1; i <= 5; i++) {
    const id = 120 + i;
    addNode(id, 32.76 + (i % 2 === 1 ? 0.012 : 0), -116.96 - (0.04 * i) / 6);
    spurNodes.push(id);
  }
  spurNodes.push(8);
  elements.push({
    type: 'way',
    id: 200,
    nodes: spurNodes,
    tags: {
      highway: 'tertiary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '35 mph',
      name: 'Canyon Spur',
    },
  });

  // Cross-cut from an early primary node into mid spur (near-side cheat).
  const leavePrimary = 13;
  const cutNodes = [leavePrimary];
  for (let i = 1; i <= 8; i++) {
    const id = 200 + i;
    addNode(id, 32.73 + (i % 2 === 1 ? 0.01 : 0), -117.05 + (0.09 * i) / 9);
    cutNodes.push(id);
  }
  cutNodes.push(7);
  elements.push({
    type: 'way',
    id: 300,
    nodes: cutNodes,
    tags: {
      highway: 'tertiary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '30 mph',
      name: 'Cross Cut',
    },
  });

  return { elements };
}

/**
 * ~25 km twisty secondary canyon, then a short primary mouth into a twisty
 * destination spur — models Lyons Valley → Banner Grade → Wynola. The canyon
 * is separated from the spur by a primary edge so it is not absorbed into the
 * destination-spur component. Verifies spur-entrance lock survives canyon locks.
 *
 *   Start ── Long Canyon (secondary) ── mouth(9) ── Through Hwy ── entrance(5)
 *                                                                  │
 *                                                           Canyon Spur → End(8)
 */
function buildLongCanyonIntoDestinationSpur(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  // Geometry mirrors the working spur fixture, with a long canyon approach.
  addNode(1, 32.70, -117.20); // start
  addNode(9, 32.755, -116.92); // canyon mouth (before primary)
  addNode(5, 32.76, -116.90); // spur entrance
  addNode(7, 32.76, -116.96); // mid spur
  addNode(8, 32.76, -117.00); // end (west tip)

  // Long twisty canyon start → mouth (~28 km); dense zigzags for °/km score.
  const canyonIds = [1];
  for (let i = 1; i < 40; i++) {
    const id = 800 + i;
    const t = i / 40;
    addNode(id, 32.70 + 0.055 * t + (i % 2 === 1 ? 0.007 : 0), -117.20 + 0.28 * t);
    canyonIds.push(id);
  }
  canyonIds.push(9);
  elements.push({
    type: 'way',
    id: 8100,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Long Canyon',
    },
  });

  // Short primary mouth → entrance (keeps canyon out of the spur component).
  elements.push({
    type: 'way',
    id: 8200,
    nodes: [9, 5],
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Through Highway',
    },
  });

  // Twisty destination spur entrance → end (~8+ km with zigzags).
  const spurNodes = [5];
  for (let i = 1; i <= 20; i++) {
    const id = 100 + i;
    addNode(id, 32.76 + (i % 2 === 1 ? 0.007 : 0), -116.90 - (0.10 * i) / 21);
    spurNodes.push(id);
  }
  spurNodes.push(8);
  elements.push({
    type: 'way',
    id: 8300,
    nodes: spurNodes,
    tags: {
      highway: 'tertiary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '35 mph',
      name: 'Canyon Spur',
    },
  });

  // Near-side cross-cut from mid-canyon into mid-spur.
  const leaveCanyon = 820;
  addNode(50, 32.74, -116.95);
  elements.push({
    type: 'way',
    id: 8400,
    nodes: [leaveCanyon, 50, 7],
    tags: {
      highway: 'tertiary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '30 mph',
      name: 'Cross Cut',
    },
  });

  return { elements };
}

/**
 * ~25 km unbranched high-twist secondary — no arterial alternate, so local
 * findFastestPath matches the scenic path. Protected canyon locks must still
 * place anchors Google Maps can follow.
 */
function buildLongTwistySingleCanyon(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.05;
  const eastLon = -116.78; // ~25 km
  const baseLat = 32.72;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  const canyonIds = [NODE_A_ID];
  const steps = 44;
  for (let i = 1; i < steps; i++) {
    const id = 700 + i;
    const lat = baseLat + (i % 2 === 1 ? 0.007 : 0);
    addNode(id, lat, westLon + (eastLon - westLon) * (i / steps));
    canyonIds.push(id);
  }
  canyonIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 7100,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Lone Canyon',
    },
  });

  return { elements };
}

/**
 * ~130 km scenic corridor with a ~3 km mid-route motorway hop between two
 * canyon halves, plus a parallel primary (models Bird Rock → Palomar's tiny
 * freeway connector). Scenic cost still prefers the canyons + hop; the hop
 * alone must not flip avoid=highways off.
 */
function buildLongScenicWithTinyMotorwayHop(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.4;
  const midWest = -116.85;
  const midEast = -116.82; // ~3 km motorway hop
  const eastLon = -116.1; // total ~130 km
  const baseLat = 32.7;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(9001, baseLat, midWest);
  addNode(9002, baseLat, midEast);
  addNode(NODE_B_ID, baseLat, eastLon);

  // West canyon half.
  const westIds = [NODE_A_ID];
  for (let i = 1; i < 24; i++) {
    const id = 1000 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.014 : 0), westLon + (midWest - westLon) * (i / 24));
    westIds.push(id);
  }
  westIds.push(9001);
  elements.push({
    type: 'way',
    id: 9100,
    nodes: westIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'West Canyon',
    },
  });

  // Tiny motorway connector.
  elements.push({
    type: 'way',
    id: 9200,
    nodes: [9001, 9002],
    tags: {
      highway: 'motorway',
      lanes: '4',
      surface: 'asphalt',
      maxspeed: '70 mph',
      name: 'Tiny Freeway Hop',
    },
  });

  // East canyon half.
  const eastIds = [9002];
  for (let i = 1; i < 24; i++) {
    const id = 2000 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.014 : 0), midEast + (eastLon - midEast) * (i / 24));
    eastIds.push(id);
  }
  eastIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9300,
    nodes: eastIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'East Canyon',
    },
  });

  // Parallel primary so avoid=highways divergence still has an arterial peel.
  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 20; i++) {
    const id = 3000 + i;
    addNode(id, baseLat - 0.02, westLon + (eastLon - westLon) * (i / 21));
    arterialIds.push(id);
  }
  arterialIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9400,
    nodes: arterialIds,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Arterial Bypass',
    },
  });

  return { elements };
}

/**
 * ~140 km corridor: early mild suburban secondary (~50 km) then a long
 * high-twist canyon (~80 km), each with a parallel primary. When the 9-pin
 * budget is contested, pins must still cover the far high-twist canyon.
 */
function buildLongSuburbanThenBigCanyonNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.5;
  const midLon = -117.0; // ~50 km suburban
  const eastLon = -116.2; // ~80 km more → ~130 km total
  const baseLat = 32.7;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(8001, baseLat, midLon);
  addNode(NODE_B_ID, baseLat, eastLon);

  // Mild suburban secondary (tiny wobble → low twistiness).
  const suburbIds = [NODE_A_ID];
  for (let i = 1; i < 20; i++) {
    const id = 4000 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.002 : 0), westLon + (midLon - westLon) * (i / 20));
    suburbIds.push(id);
  }
  suburbIds.push(8001);
  elements.push({
    type: 'way',
    id: 9500,
    nodes: suburbIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Mild Suburb Rd',
    },
  });

  // Big high-twist canyon.
  const canyonIds = [8001];
  for (let i = 1; i < 36; i++) {
    const id = 5000 + i;
    addNode(id, baseLat + (i % 2 === 1 ? 0.016 : 0), midLon + (eastLon - midLon) * (i / 36));
    canyonIds.push(id);
  }
  canyonIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9600,
    nodes: canyonIds,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '40 mph',
      name: 'Big Twist Canyon',
    },
  });

  // Parallel primary arterial (fastest under avoid=highways).
  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 28; i++) {
    const id = 6000 + i;
    addNode(id, baseLat - 0.02, westLon + (eastLon - westLon) * (i / 29));
    arterialIds.push(id);
  }
  arterialIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9700,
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

/**
 * Long alternative-style corridor: two early short twisty suburb secondaries,
 * a mid unique corridor, then an ~80 km far high-twist loop — all with a
 * parallel primary so divergence sees peels. Used to regress canyon/unique
 * pre-lock starvation of the far loop (Bird Rock → Palomar Option 2).
 */
function buildPreLockStarvationNetwork(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  const westLon = -117.55;
  const afterA = -117.45; // ~10 km short suburb A
  const afterB = -117.35; // ~10 km short suburb B
  const afterUnique = -117.15; // ~20 km unique mid corridor
  const eastLon = -116.35; // ~80 km far loop
  const baseLat = 32.72;

  addNode(NODE_A_ID, baseLat, westLon);
  addNode(8101, baseLat, afterA);
  addNode(8102, baseLat, afterB);
  addNode(8103, baseLat, afterUnique);
  addNode(NODE_B_ID, baseLat, eastLon);

  const pushTwistyWay = (
    wayId: number,
    fromId: number,
    toId: number,
    fromLon: number,
    toLon: number,
    nodeBase: number,
    steps: number,
    wobble: number,
    name: string
  ) => {
    const ids = [fromId];
    for (let i = 1; i < steps; i++) {
      const id = nodeBase + i;
      addNode(id, baseLat + (i % 2 === 1 ? wobble : 0), fromLon + (toLon - fromLon) * (i / steps));
      ids.push(id);
    }
    ids.push(toId);
    elements.push({
      type: 'way',
      id: wayId,
      nodes: ids,
      tags: {
        highway: 'secondary',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '40 mph',
        name,
      },
    });
  };

  pushTwistyWay(9801, NODE_A_ID, 8101, westLon, afterA, 8200, 8, 0.012, 'Short Suburb A');
  pushTwistyWay(9802, 8101, 8102, afterA, afterB, 8300, 8, 0.012, 'Short Suburb B');
  pushTwistyWay(9803, 8102, 8103, afterB, afterUnique, 8400, 14, 0.014, 'Unique Mid Canyon');
  pushTwistyWay(9804, 8103, NODE_B_ID, afterUnique, eastLon, 8500, 36, 0.016, 'Far Loop Canyon');

  // Parallel primary arterial (avoid=highways fastest peel).
  const arterialIds = [NODE_A_ID];
  for (let i = 1; i <= 30; i++) {
    const id = 8600 + i;
    addNode(id, baseLat - 0.025, westLon + (eastLon - westLon) * (i / 31));
    arterialIds.push(id);
  }
  arterialIds.push(NODE_B_ID);
  elements.push({
    type: 'way',
    id: 9900,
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
  const steps = 56;
  for (let i = 1; i < steps; i++) {
    const id = 500 + i;
    const lat = baseLat + (i % 2 === 1 ? 0.007 : 0);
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
 * Approach is long enough that the junction sits past start clearance (~4 km).
 */
function buildCorridorWithSideStreetJunction(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  addNode(1, 32.70, -117.10); // start
  // Long approach so the junction is >4 km from the start endpoint.
  const approach = [1];
  for (let i = 1; i <= 10; i++) {
    const id = 20 + i;
    addNode(id, 32.70, -117.10 + (0.10 * i) / 10);
    approach.push(id);
  }
  addNode(50, 32.70, -117.00); // junction with residential
  approach.push(50);
  addNode(55, 32.708, -117.00); // residential tip
  addNode(60, 32.70, -116.995); // east of short post-junction edge

  // Long uninterrupted stretch toward the end (~10+ km).
  const longNodes = [60];
  for (let i = 1; i <= 16; i++) {
    const id = 100 + i;
    addNode(id, 32.70 + (i % 2 === 1 ? 0.005 : 0), -116.995 + (0.14 * i) / 16);
    longNodes.push(id);
  }
  addNode(2, 32.70, -116.855); // end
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

describe('anti-suburban zig-zag + start clearance', () => {
  test('generateScenicRouteOptions stays on flowing arterial, not suburb peels', async () => {
    const osm = buildArterialVsSuburbanZigZagNetwork();
    const graph = buildRoadGraph(osm);
    const startNode = graph.nodes.get(NODE_A_ID)!;
    const endNode = graph.nodes.get(NODE_B_ID)!;
    const options = await generateScenicRouteOptions(
      osm,
      { lat: startNode.lat, lon: startNode.lon },
      { lat: endNode.lat, lon: endNode.lon },
      { skipDirections: true }
    );
    expect(options.length).toBeGreaterThan(0);
    expect(options[0].name).toMatch(/Flowing Arterial/i);
    expect(options[0].name).not.toMatch(/Suburb Peel/i);
  });

  test('generateScenicRouteOptions still prefers sustained rural canyon', async () => {
    const osm = buildRuralCanyonVsHighwayNetwork();
    const graph = buildRoadGraph(osm);
    const startNode = graph.nodes.get(NODE_A_ID)!;
    const endNode = graph.nodes.get(NODE_B_ID)!;
    const options = await generateScenicRouteOptions(
      osm,
      { lat: startNode.lat, lon: startNode.lon },
      { lat: endNode.lat, lon: endNode.lon },
      { skipDirections: true }
    );
    expect(options.length).toBeGreaterThan(0);
    expect(options[0].name).toMatch(/Rural Canyon/i);
    expect(options[0].name).not.toMatch(/Parallel Highway/i);
  });

  test('large skipped stretch (≥3.5 km) allows start clearance down to 2 km', () => {
    expect(startClearanceMetersForSkip(0)).toBe(4000);
    expect(startClearanceMetersForSkip(3499)).toBe(4000);
    expect(startClearanceMetersForSkip(3500)).toBe(2000);
    expect(startClearanceMetersForSkip(8000)).toBe(2000);
  });
});

describe('auto 2-leg Google Maps split', () => {
  test('generateScenicRouteOptions does not split clean ≤9-pin routes', async () => {
    const options = await generateScenicRouteOptions(buildSyntheticNetwork(), start, end, {
      skipDirections: true,
      originName: 'Hooleys, El Cajon, CA',
      destinationName: 'Farmhouse 78, Santa Ysabel, CA',
    });
    expect(options.length).toBeGreaterThan(0);
    expect(options[0].waypoints.length).toBeLessThanOrEqual(MAX_GOOGLE_MAPS_WAYPOINTS);
    expect(options[0].googleMapsLegs).toBeUndefined();
    expect(shouldSplitIntoGoogleMapsLegs).toBeTypeOf('function');
  });

  test('buildGoogleMapsLegsForPath returns undefined when pins are not saturated', () => {
    const graph = buildRoadGraph(buildSyntheticNetwork());
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph);
    expect(waypoints.length).toBeLessThan(MAX_GOOGLE_MAPS_WAYPOINTS);
    expect(
      buildGoogleMapsLegsForPath({
        path,
        graph,
        profile: CORE_SCENIC_PROFILE,
        waypoints,
        originName: 'Start',
        destinationName: 'End',
      })
    ).toBeUndefined();
  });
});
