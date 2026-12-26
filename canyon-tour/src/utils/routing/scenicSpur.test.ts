import { buildRoadGraph, RoadGraph } from './roadGraph';
import { findBestPath, GraphPath, CORE_SCENIC_PROFILE } from './graphRouter';
import {
  findDestinationScenicSpur,
  findLongCanyonPrimaryEntrance,
  findScenicPathWithCorridorCompletion,
  travelProjection,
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
    const profile = CORE_SCENIC_PROFILE;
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

/**
 * Long high-twist secondary canyon with primary mouths at both ends and a
 * mid-corridor tertiary approach. Orientation is parameterized so the same
 * topology can run west→east, east→west, or south→north.
 *
 *   MouthA ── Primary arterial ──────────────────────── MouthB
 *      │                                                   │
 *      └──────── Canyon (twisty secondary) ────────────────┘
 *                          │
 *                     Mid junction
 *                          │
 *                    Approach tertiary
 */
function buildOrientedCanyon(axis: 'ew' | 'ns'): {
  elements: any[];
  mouthA: number;
  mouthB: number;
  mid: number;
  startNearA: number;
  startNearB: number;
} {
  const elements: any[] = [];
  const addNode = (id: number, lat: number, lon: number) => {
    elements.push({ type: 'node', id, lat, lon });
  };

  // Place along major axis with enough length for ≥8 km canyon + ≥1.5 km seed edges.
  const origin = { lat: 32.70, lon: -117.00 };
  const along = (t: number, zigzag = 0) => {
    if (axis === 'ew') {
      return { lat: origin.lat + zigzag, lon: origin.lon + t };
    }
    return { lat: origin.lat + t, lon: origin.lon + zigzag };
  };

  const mouthA = 1;
  const mid = 2;
  const mouthB = 3;
  const startNearA = 4;
  const startNearB = 5;

  const a = along(0);
  const m = along(0.08);
  const b = along(0.16);
  addNode(mouthA, a.lat, a.lon);
  addNode(mid, m.lat, m.lon);
  addNode(mouthB, b.lat, b.lon);

  // Start nodes slightly off-axis toward the approach side.
  const startA = along(-0.01, axis === 'ew' ? -0.02 : 0.02);
  const startB = along(0.17, axis === 'ew' ? -0.02 : 0.02);
  addNode(startNearA, startA.lat, startA.lon);
  addNode(startNearB, startB.lat, startB.lon);

  // Twisty canyon mouthA → mid (high-twist seed, dense zigzags for °/km).
  const canyonANodes = [mouthA];
  for (let i = 1; i <= 24; i++) {
    const id = 100 + i;
    const t = (0.08 * i) / 25;
    const zig = i % 2 === 1 ? 0.007 : 0;
    const p = along(t, zig);
    addNode(id, p.lat, p.lon);
    canyonANodes.push(id);
  }
  canyonANodes.push(mid);
  elements.push({
    type: 'way',
    id: 1000,
    nodes: canyonANodes,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Canyon Corridor',
    },
  });

  // Twisty canyon mid → mouthB.
  const canyonBNodes = [mid];
  for (let i = 1; i <= 24; i++) {
    const id = 200 + i;
    const t = 0.08 + (0.08 * i) / 25;
    const zig = i % 2 === 1 ? 0.007 : 0;
    const p = along(t, zig);
    addNode(id, p.lat, p.lon);
    canyonBNodes.push(id);
  }
  canyonBNodes.push(mouthB);
  elements.push({
    type: 'way',
    id: 2000,
    nodes: canyonBNodes,
    tags: {
      highway: 'secondary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '45 mph',
      name: 'Canyon Corridor',
    },
  });

  // Primary arterial linking the mouths (and beyond).
  const primaryNodes = [mouthA];
  for (let i = 1; i <= 8; i++) {
    const id = 300 + i;
    const t = (0.16 * i) / 9;
    const p = along(t, axis === 'ew' ? 0.03 : -0.03);
    addNode(id, p.lat, p.lon);
    primaryNodes.push(id);
  }
  primaryNodes.push(mouthB);
  elements.push({
    type: 'way',
    id: 3000,
    nodes: primaryNodes,
    tags: {
      highway: 'primary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '55 mph',
      name: 'Through Highway',
    },
  });

  // Tertiary approach from startNearA into mid (models a local canyon shortcut).
  const approachA = [startNearA];
  for (let i = 1; i <= 4; i++) {
    const id = 400 + i;
    const t = -0.01 + ((0.08 - -0.01) * i) / 5;
    const zig = axis === 'ew' ? -0.02 + (0.02 * i) / 5 : 0.02 - (0.02 * i) / 5;
    const p = along(t, zig);
    addNode(id, p.lat, p.lon);
    approachA.push(id);
  }
  approachA.push(mid);
  elements.push({
    type: 'way',
    id: 4000,
    nodes: approachA,
    tags: {
      highway: 'tertiary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '35 mph',
      name: 'Approach A',
    },
  });

  // Tertiary approach from startNearB into mid.
  const approachB = [startNearB];
  for (let i = 1; i <= 4; i++) {
    const id = 500 + i;
    const t = 0.17 - ((0.17 - 0.08) * i) / 5;
    const zig = axis === 'ew' ? -0.02 + (0.02 * i) / 5 : 0.02 - (0.02 * i) / 5;
    const p = along(t, zig);
    addNode(id, p.lat, p.lon);
    approachB.push(id);
  }
  approachB.push(mid);
  elements.push({
    type: 'way',
    id: 5000,
    nodes: approachB,
    tags: {
      highway: 'tertiary',
      lanes: '2',
      surface: 'asphalt',
      maxspeed: '35 mph',
      name: 'Approach B',
    },
  });

  return { elements, mouthA, mouthB, mid, startNearA, startNearB };
}

/** Draft path that enters the canyon at mid and drives toward `towardMouth`. */
function draftFromMidToward(
  graph: RoadGraph,
  mid: number,
  towardMouth: number
): GraphPath {
  const path = findBestPath(graph, mid, towardMouth, CORE_SCENIC_PROFILE);
  if (!path) throw new Error('expected mid→mouth path');
  // Ensure we only keep canyon-class edges for a clean seed set.
  expect(path.edges.every(e => e.highway === 'secondary')).toBe(true);
  expect(path.totalLengthMeters).toBeGreaterThan(1500);
  return path;
}

describe('findLongCanyonPrimaryEntrance (direction-agnostic)', () => {
  test('travelProjection ranks points by start→end axis, not compass', () => {
    const start = { lat: 32.7, lon: -117.1 };
    const end = { lat: 32.7, lon: -116.9 }; // due east
    const west = { lat: 32.7, lon: -117.08 };
    const east = { lat: 32.7, lon: -116.95 };
    expect(travelProjection(west, start, end)).toBeLessThan(travelProjection(east, start, end));

    // Rotate: travel westbound — eastern point now faces the start.
    expect(travelProjection(east, end, start)).toBeLessThan(travelProjection(west, end, start));

    // Rotate: south→north.
    const south = { lat: 32.68, lon: -117.0 };
    const north = { lat: 32.72, lon: -117.0 };
    const s = { lat: 32.65, lon: -117.0 };
    const n = { lat: 32.75, lon: -117.0 };
    expect(travelProjection(south, s, n)).toBeLessThan(travelProjection(north, s, n));
  });

  test('west→east travel picks the western (start-facing) primary mouth', () => {
    const { elements, mouthA, mouthB, mid, startNearA, startNearB } = buildOrientedCanyon('ew');
    const graph = buildRoadGraph({ elements });
    const draft = draftFromMidToward(graph, mid, mouthB);

    const canyon = findLongCanyonPrimaryEntrance(
      graph,
      draft,
      startNearA,
      startNearB
    );
    expect(canyon).not.toBeNull();
    expect(canyon!.entranceNodeId).toBe(mouthA);
  });

  test('east→west travel picks the eastern (start-facing) primary mouth', () => {
    const { elements, mouthA, mouthB, mid, startNearA, startNearB } = buildOrientedCanyon('ew');
    const graph = buildRoadGraph({ elements });
    const draft = draftFromMidToward(graph, mid, mouthA);

    const canyon = findLongCanyonPrimaryEntrance(
      graph,
      draft,
      startNearB,
      startNearA
    );
    expect(canyon).not.toBeNull();
    expect(canyon!.entranceNodeId).toBe(mouthB);
  });

  test('south→north travel picks the southern (start-facing) primary mouth', () => {
    const { elements, mouthA, mouthB, mid, startNearA, startNearB } = buildOrientedCanyon('ns');
    const graph = buildRoadGraph({ elements });
    const draft = draftFromMidToward(graph, mid, mouthB);

    const canyon = findLongCanyonPrimaryEntrance(
      graph,
      draft,
      startNearA,
      startNearB
    );
    expect(canyon).not.toBeNull();
    expect(canyon!.entranceNodeId).toBe(mouthA);
  });

  test('never prefers westernmost junction when travel faces the opposite mouth', () => {
    // Same geometry as west→east, but travel is east→west: a lon-min rule
    // would still pick mouthA; travel-vector rule must pick mouthB.
    const { elements, mouthA, mouthB, mid, startNearA, startNearB } = buildOrientedCanyon('ew');
    const graph = buildRoadGraph({ elements });
    const draft = draftFromMidToward(graph, mid, mouthA);

    const mouthANode = graph.nodes.get(mouthA)!;
    const mouthBNode = graph.nodes.get(mouthB)!;
    expect(mouthANode.lon).toBeLessThan(mouthBNode.lon); // A is westernmost

    const canyon = findLongCanyonPrimaryEntrance(
      graph,
      draft,
      startNearB,
      startNearA
    );
    expect(canyon).not.toBeNull();
    expect(canyon!.entranceNodeId).not.toBe(mouthA);
    expect(canyon!.entranceNodeId).toBe(mouthB);
  });
});
