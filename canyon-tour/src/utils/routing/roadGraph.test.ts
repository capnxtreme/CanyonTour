import {
  buildRoadGraph,
  findNearestNode,
  snapEndpointsToSharedComponent,
  snapToRoutableComponent,
  sustainedCorridorBonus,
} from './roadGraph';
import { findBestPath, CORE_SCENIC_PROFILE } from './graphRouter';
import { twistinessCalculator } from '../../services/osm/twistinessCalculator';
import lyonsValleyFixture from '../../services/osm/__fixtures__/lyons_valley.json';
import { buildSyntheticNetwork, NODE_A_ID, NODE_B_ID } from '../../testUtils/syntheticOsm';
import { Coordinates } from '../../types';

const lyonsData = lyonsValleyFixture as { elements: any[] };

/** Build a polyline by walking successive segments with signed turns (degrees). */
function buildRoadByTurns(
  start: Coordinates,
  segmentMeters: number,
  turnDegrees: number[]
): Coordinates[] {
  let bearing = 90;
  let lat = start.lat;
  let lon = start.lon;
  const coords: Coordinates[] = [{ lat, lon }];
  const steps = turnDegrees.length + 1;
  for (let i = 0; i < steps; i++) {
    const latRad = (lat * Math.PI) / 180;
    const rad = (bearing * Math.PI) / 180;
    lat += (segmentMeters * Math.cos(rad)) / 111_320;
    lon += (segmentMeters * Math.sin(rad)) / (111_320 * Math.cos(latRad));
    coords.push({ lat, lon });
    if (i < turnDegrees.length) bearing += turnDegrees[i];
  }
  return coords;
}

function osmFromCoords(
  coords: Coordinates[],
  waySpecs: { id: number; startIdx: number; endIdx: number; name?: string; highway?: string }[]
): { elements: any[] } {
  const elements: any[] = coords.map((c, i) => ({
    type: 'node',
    id: i + 1,
    lat: c.lat,
    lon: c.lon,
  }));
  for (const spec of waySpecs) {
    const nodes: number[] = [];
    for (let i = spec.startIdx; i <= spec.endIdx; i++) nodes.push(i + 1);
    elements.push({
      type: 'way',
      id: spec.id,
      nodes,
      tags: {
        highway: spec.highway ?? 'secondary',
        lanes: '2',
        surface: 'asphalt',
        maxspeed: '55 mph',
        ...(spec.name ? { name: spec.name } : {}),
      },
    });
  }
  return { elements };
}

describe('buildRoadGraph', () => {
  test('links the segments of a real road via shared node IDs (Lyons Valley fixture)', () => {
    const graph = buildRoadGraph(lyonsData);

    // The fixture contains 10 consecutive OSM ways of Lyons Valley Road.
    expect(graph.edges.size).toBeGreaterThanOrEqual(10);
    expect(graph.nodes.size).toBeGreaterThan(0);

    // Topology (not names) must connect the whole corridor. The fixture ways
    // are unordered, so find the two true corridor terminals: endpoint nodes
    // that belong to exactly one way.
    const ways = lyonsData.elements.filter(e => e.type === 'way');
    const endpointCounts = new Map<number, number>();
    ways.forEach(way => {
      for (const id of [way.nodes[0], way.nodes[way.nodes.length - 1]]) {
        endpointCounts.set(id, (endpointCounts.get(id) || 0) + 1);
      }
    });
    const terminals = Array.from(endpointCounts.entries())
      .filter(([, count]) => count === 1)
      .map(([id]) => id);
    expect(terminals).toHaveLength(2);

    const path = findBestPath(graph, terminals[0], terminals[1], CORE_SCENIC_PROFILE);
    expect(path).not.toBeNull();
    expect(path!.edges.length).toBeGreaterThanOrEqual(9);
    expect(path!.totalLengthMeters).toBeGreaterThan(10000); // long corridor
  });

  test('edges carry metadata used by the routing rules', () => {
    const graph = buildRoadGraph(lyonsData);
    graph.edges.forEach(edge => {
      expect(edge.highway).toBe('secondary');
      expect(edge.lengthMeters).toBeGreaterThan(0);
      expect(edge.geometry.length).toBeGreaterThanOrEqual(2);
      expect(edge.tags.surface).toBe('asphalt');
    });
  });

  test('excludes unpaved, tracktype, restricted-access, and <2-lane roads from the graph', () => {
    const someNodes = lyonsData.elements.find(e => e.type === 'way').nodes;
    const augmented = {
      elements: [
        ...lyonsData.elements,
        { type: 'way', id: 999901, nodes: someNodes, tags: { highway: 'secondary', surface: 'dirt' } },
        { type: 'way', id: 999902, nodes: someNodes, tags: { highway: 'secondary', surface: 'asphalt', lanes: '1' } },
        { type: 'way', id: 999903, nodes: someNodes, tags: { highway: 'track' } },
        {
          type: 'way',
          id: 999904,
          nodes: someNodes,
          tags: { highway: 'unclassified', surface: 'gravel', lanes: '2' },
        },
        {
          type: 'way',
          id: 999905,
          nodes: someNodes,
          tags: {
            highway: 'unclassified',
            surface: 'asphalt',
            tracktype: 'grade1',
            lanes: '2',
          },
        },
        {
          type: 'way',
          id: 999906,
          nodes: someNodes,
          tags: { highway: 'secondary', surface: 'asphalt', lanes: '2', access: 'private' },
        },
        {
          type: 'way',
          id: 999907,
          nodes: someNodes,
          tags: {
            highway: 'secondary',
            surface: 'asphalt',
            lanes: '2',
            access: 'forestry',
          },
        },
        {
          type: 'way',
          id: 999908,
          nodes: someNodes,
          tags: {
            highway: 'secondary',
            surface: 'asphalt',
            lanes: '2',
            motor_vehicle: 'permit',
          },
        },
      ],
    };

    const graph = buildRoadGraph(augmented);
    const excludedIds = [999901, 999902, 999903, 999904, 999905, 999906, 999907, 999908];
    graph.edges.forEach(edge => {
      expect(excludedIds).not.toContain(edge.wayId);
    });
  });

  test('findNearestNode snaps to a routable node', () => {
    const graph = buildRoadGraph(lyonsData);
    const anyNode = graph.nodes.values().next().value!;
    const nearest = findNearestNode(graph, { lat: anyNode.lat + 0.001, lon: anyNode.lon + 0.001 });
    expect(nearest).not.toBeNull();
    expect(graph.adjacency.get(nearest!.id)!.length).toBeGreaterThan(0);
  });

  test('is deterministic', () => {
    const a = buildRoadGraph(lyonsData);
    const b = buildRoadGraph(lyonsData);
    expect(Array.from(b.edges.keys())).toEqual(Array.from(a.edges.keys()));
  });
});

describe('buildRoadGraph (synthetic network)', () => {
  test('creates one edge per road between shared endpoints', () => {
    const graph = buildRoadGraph(buildSyntheticNetwork());
    // Two parallel roads, each a single edge between junctions A and B.
    expect(graph.edges.size).toBe(2);
    const adjacencyAtA = graph.adjacency.get(NODE_A_ID)!;
    expect(adjacencyAtA.length).toBe(2);
  });

  test('computes higher twistiness for the zigzag road', () => {
    const graph = buildRoadGraph(buildSyntheticNetwork());
    const edges = Array.from(graph.edges.values());
    const straight = edges.find(e => e.wayId === 1000)!;
    const twisty = edges.find(e => e.wayId === 2000)!;

    expect(straight.twistiness).toBeLessThan(0.5);
    // Degrees/km scoring: synthetic zigzag lands in flowing-canyon band (~1.5–2.5).
    expect(twisty.twistiness).toBeGreaterThan(1.5);
    expect(twisty.twistiness).toBeGreaterThan(straight.twistiness * 3);
    expect(twisty.lengthMeters).toBeGreaterThan(straight.lengthMeters);
  });
});

describe('contiguous same-road chain twistiness', () => {
  test('sustainedCorridorBonus is modest and length-based', () => {
    expect(sustainedCorridorBonus(300)).toBe(1);
    expect(sustainedCorridorBonus(2_500)).toBe(1);
    expect(sustainedCorridorBonus(4_000)).toBeGreaterThan(1);
    expect(sustainedCorridorBonus(4_000)).toBeLessThan(1.06);
    expect(sustainedCorridorBonus(10_000)).toBeGreaterThan(1.1);
    expect(sustainedCorridorBonus(10_000)).toBeLessThan(1.2);
    expect(sustainedCorridorBonus(25_000)).toBe(1.25);
  });

  test('split-way invariance: 20×500 m ways ≈ one 10 km way', () => {
    // 40 × 250 m segments = 10 km; group into 20 OSM ways of 2 segments each.
    const denseTurns = Array.from({ length: 39 }, (_, i) => (i % 2 === 0 ? 35 : -35));
    const dense = buildRoadByTurns({ lat: 32.75, lon: -116.85 }, 250, denseTurns);
    const splitSpecs = [];
    for (let w = 0; w < 20; w++) {
      splitSpecs.push({
        id: 300 + w,
        startIdx: w * 2,
        endIdx: w * 2 + 2,
        name: 'Canyon Road',
      });
    }
    const unsplitGraph = buildRoadGraph(
      osmFromCoords(dense, [
        { id: 100, startIdx: 0, endIdx: dense.length - 1, name: 'Canyon Road' },
      ])
    );
    const splitGraph = buildRoadGraph(osmFromCoords(dense, splitSpecs));

    const unsplitTwist = Array.from(unsplitGraph.edges.values())[0].twistiness;
    const splitTwists = Array.from(splitGraph.edges.values()).map(e => e.twistiness);

    expect(unsplitTwist).toBeGreaterThan(1.5);
    expect(splitTwists.length).toBe(20);
    for (const t of splitTwists) {
      expect(Math.abs(t - unsplitTwist)).toBeLessThan(0.2);
    }
  });

  test('captures junction bend between consecutive same-road way splits', () => {
    // Two almost-straight ways meeting at a sharp ~90° bend — per-way scoring
    // would miss the bend; chain scoring must include it.
    const start = { lat: 32.9, lon: -116.7 };
    const mid = { lat: 32.9, lon: -116.65 }; // ~4.7 km east
    const end = { lat: 32.94, lon: -116.65 }; // ~4.4 km north
    const elements: any[] = [
      { type: 'node', id: 1, lat: start.lat, lon: start.lon },
      { type: 'node', id: 2, lat: mid.lat, lon: mid.lon },
      { type: 'node', id: 3, lat: end.lat, lon: end.lon },
      {
        type: 'way',
        id: 10,
        nodes: [1, 2],
        tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', name: 'Hairpin Canyon' },
      },
      {
        type: 'way',
        id: 11,
        nodes: [2, 3],
        tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', name: 'Hairpin Canyon' },
      },
    ];

    const graph = buildRoadGraph({ elements });
    const edges = Array.from(graph.edges.values());
    expect(edges).toHaveLength(2);

    const perWayOnly = twistinessCalculator.calculateGeometryTwistiness([start, mid]);
    expect(perWayOnly.twistiness).toBeLessThan(0.3);

    // Chain score should reflect the ~90° turn (~10 °/km over ~9 km → low but
    // clearly above a straight per-way score, and identical on both edges).
    expect(edges[0].twistiness).toBe(edges[1].twistiness);
    expect(edges[0].twistiness).toBeGreaterThan(perWayOnly.twistiness + 0.15);
  });

  test('short isolated named street does not get a sustained-corridor boost', () => {
    const short = buildRoadByTurns({ lat: 32.6, lon: -117.1 }, 100, [40, -40, 40]);
    const osm = osmFromCoords(short, [
      { id: 1, startIdx: 0, endIdx: short.length - 1, name: 'Cul-de-Sac Lane' },
    ]);
    const graph = buildRoadGraph(osm);
    const edge = Array.from(graph.edges.values())[0];
    const intrinsic = twistinessCalculator.calculateGeometryTwistiness(short).twistiness;
    expect(edge.lengthMeters).toBeLessThan(500);
    expect(Math.abs(edge.twistiness - intrinsic)).toBeLessThan(0.05);
  });

  test('long named corridor receives a sustained-corridor bonus', () => {
    const turns = Array.from({ length: 23 }, (_, i) => (i % 2 === 0 ? 55 : -55));
    const coords = buildRoadByTurns({ lat: 32.6, lon: -117.1 }, 500, turns); // ~12 km
    const osm = osmFromCoords(coords, [
      { id: 1, startIdx: 0, endIdx: coords.length - 1, name: 'Long Canyon Road' },
    ]);
    const graph = buildRoadGraph(osm);
    const edge = Array.from(graph.edges.values())[0];
    const intrinsic = twistinessCalculator.calculateGeometryTwistiness(coords).twistiness;
    expect(edge.lengthMeters).toBeGreaterThan(10_000);
    expect(edge.twistiness).toBeGreaterThan(intrinsic * 1.08);
    expect(edge.twistiness).toBeLessThanOrEqual(intrinsic * 1.26);
  });
});

describe('findBestPath (synthetic network)', () => {
  const graph = buildRoadGraph(buildSyntheticNetwork());

  test('unified scenic core takes the longer, curvier road', () => {
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE);
    expect(path).not.toBeNull();
    expect(path!.edges[0].wayId).toBe(2000);
  });

  test('never revisits a node (no retraced steps by construction)', () => {
    const path = findBestPath(graph, NODE_A_ID, NODE_B_ID, CORE_SCENIC_PROFILE)!;
    const uniqueNodes = new Set(path.nodeIds);
    expect(uniqueNodes.size).toBe(path.nodeIds.length);
  });

  test('endpoint snapping skips disconnected islands (regression: Jamul stub roads)', () => {
    // Add a tiny isolated residential stub RIGHT at the start coordinates.
    // Naive nearest-node snapping would pick it and make routing impossible.
    const network = buildSyntheticNetwork();
    network.elements.push(
      { type: 'node', id: 950, lat: 32.70001, lon: -116.90001 },
      { type: 'node', id: 951, lat: 32.70050, lon: -116.90050 },
      {
        type: 'way',
        id: 4000,
        nodes: [950, 951],
        tags: { highway: 'residential', surface: 'asphalt' },
      }
    );
    const graphWithIsland = buildRoadGraph(network);

    const start = { lat: 32.7, lon: -116.9 };   // exactly between island and main network
    const end = { lat: 32.7, lon: -116.8 };     // only reachable via main network

    // Naive snapping picks the island node (it is at least as close)...
    const naive = findNearestNode(graphWithIsland, { lat: 32.70001, lon: -116.90001 });
    expect([950, 951]).toContain(naive!.id);

    // ...but component-aware snapping picks nodes that can actually reach each other.
    const snapped = snapEndpointsToSharedComponent(graphWithIsland, start, end);
    expect(snapped).not.toBeNull();
    const path = findBestPath(graphWithIsland, snapped!.startNode.id, snapped!.endNode.id, CORE_SCENIC_PROFILE);
    expect(path).not.toBeNull();
    expect(path!.totalLengthMeters).toBeGreaterThan(1000);
  });

  test('snapToRoutableComponent prefers a large arterial component over a café stub island', () => {
    // Main corridor: many junction nodes (large component). Island: 2-node stub
    // sitting on the meetup coordinates (Bird Rock–class coastal trap).
    const elements: any[] = [];
    const addNode = (id: number, lat: number, lon: number) => {
      elements.push({ type: 'node', id, lat, lon });
    };
    addNode(1, 32.7, -116.9);
    const mainNodes = [1];
    for (let i = 1; i <= 20; i++) {
      const id = 100 + i;
      addNode(id, 32.7 + i * 0.001, -116.9 + i * 0.01);
      mainNodes.push(id);
      // Cross street so interior nodes become junctions (component size grows).
      if (i % 2 === 0) {
        const spur = 500 + i;
        addNode(spur, 32.7 + i * 0.001 + 0.002, -116.9 + i * 0.01);
        elements.push({
          type: 'way',
          id: 2000 + i,
          nodes: [id, spur],
          tags: { highway: 'tertiary', lanes: '2', surface: 'asphalt' },
        });
      }
    }
    elements.push({
      type: 'way',
      id: 1000,
      nodes: mainNodes,
      tags: { highway: 'secondary', lanes: '2', surface: 'asphalt', name: 'Main Canyon' },
    });
    addNode(950, 32.70001, -116.90001);
    addNode(951, 32.7004, -116.9004);
    elements.push({
      type: 'way',
      id: 4000,
      nodes: [950, 951],
      tags: { highway: 'residential', lanes: '2', surface: 'asphalt' },
    });

    const graph = buildRoadGraph({ elements });
    const naive = findNearestNode(graph, { lat: 32.70001, lon: -116.90001 });
    expect([950, 951]).toContain(naive!.id);

    const discoverySnap = snapToRoutableComponent(graph, { lat: 32.70001, lon: -116.90001 });
    expect(discoverySnap).not.toBeNull();
    expect([950, 951]).not.toContain(discoverySnap!.id);
  });

  test('returns null for disconnected nodes', () => {
    const disconnected = buildSyntheticNetwork();
    disconnected.elements.push(
      { type: 'node', id: 900, lat: 40.0, lon: -100.0 },
      { type: 'node', id: 901, lat: 40.1, lon: -100.0 },
      {
        type: 'way',
        id: 3000,
        nodes: [900, 901],
        tags: { highway: 'secondary', surface: 'asphalt' },
      }
    );
    const islandGraph = buildRoadGraph(disconnected);
    expect(findBestPath(islandGraph, NODE_A_ID, 900, CORE_SCENIC_PROFILE)).toBeNull();
  });
});
