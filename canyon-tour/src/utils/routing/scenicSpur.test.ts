import { buildRoadGraph } from './roadGraph';
import { findBestPath, ROUTE_PROFILES } from './graphRouter';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from './scenicSpur';

/**
 * Destination at the west end of a twisty tertiary spur; a cheap tertiary
 * cross-street cuts in mid-spur from the north-south primary. Spur completion
 * must approach via the east primary junction and drive the full spur.
 *
 *   Start ── Primary Trunk ──────────────────────── East junction
 *                │                                      │
 *                │ Cross Cut (short tertiary)           │ Spur (twisty tertiary)
 *                │                                      │
 *                └────────── Mid spur ──────────────────┘
 *                              │
 *                           End (west tip)
 */
function buildSpurWithCrossCut(): { elements: any[] } {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  addNode(1, 32.70, -117.05); // start
  addNode(3, 32.74, -117.05); // cross-cut leave primary
  addNode(5, 32.76, -116.90); // east spur/primary junction
  addNode(7, 32.76, -116.96); // mid spur (cross-cut lands here)
  addNode(8, 32.76, -117.00); // spur west tip = end

  // Primary trunk start → east junction (with intermediate for cross-cut leave).
  addNode(2, 32.72, -117.05);
  addNode(4, 32.76, -117.00); // along primary toward east — keep primary longer
  // Rebuild primary as start → … → east junction with enough length
  const primaryNodes = [1];
  for (let i = 1; i <= 8; i++) {
    const id = 10 + i;
    addNode(id, 32.70 + (0.06 * i) / 8, -117.05 + (0.15 * i) / 8);
    primaryNodes.push(id);
  }
  // Ensure node 3 is on primary for cross-cut departure: use primaryNodes[3]
  // Instead attach cross-cut from primaryNodes[3] (id 13).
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

  // Twisty spur east junction → mid (7) → west tip (8).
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

  // Cross-cut from early primary node (13) to mid spur (7).
  const leavePrimary = 13;
  const cutNodes = [leavePrimary];
  for (let i = 1; i <= 8; i++) {
    const id = 200 + i;
    addNode(id, 32.73 + (i % 2 === 1 ? 0.01 : 0), -117.02 + (0.06 * i) / 9);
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

describe('destination scenic spur', () => {
  test('approaches via the far primary junction instead of a mid-spur cross-cut', () => {
    const osm = buildSpurWithCrossCut();
    const graph = buildRoadGraph(osm);
    const profile = ROUTE_PROFILES[0];
    const startNode = graph.nodes.get(1)!;
    const endNode = graph.nodes.get(8)!;
    expect(startNode).toBeDefined();
    expect(endNode).toBeDefined();

    const naive = findBestPath(graph, startNode.id, endNode.id, profile)!;
    expect(naive).toBeDefined();
    expect(naive.edges.some(e => e.tags.name === 'Cross Cut')).toBe(true);

    const spur = findDestinationScenicSpur(graph, endNode);
    expect(spur).not.toBeNull();
    expect(spur!.entranceNodeId).toBe(5);

    const viaSpur = findScenicPathWithCorridorCompletion(
      graph,
      startNode.id,
      endNode.id,
      profile,
      spur
    )!;
    expect(viaSpur.edges.some(e => e.tags.name === 'Cross Cut')).toBe(false);
    expect(viaSpur.edges.some(e => e.tags.name === 'Through Highway')).toBe(true);
    expect(viaSpur.edges.some(e => e.tags.name === 'Canyon Spur')).toBe(true);

    const spurKm =
      viaSpur.edges
        .filter(e => e.tags.name === 'Canyon Spur')
        .reduce((s, e) => s + e.lengthMeters, 0) / 1000;
    expect(spurKm).toBeGreaterThan(8);
  });
});
