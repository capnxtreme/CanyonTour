import { RoadGraph, GraphEdge, GraphNode } from './roadGraph';
import { GraphPath, RouteProfile, findBestPath } from './graphRouter';
import { calculateDistance } from './geoUtils';
import { hasUndirectedRetrace, stripOutAndBackSpurs } from './pathContiguity';

/**
 * Destination scenic-spur completion (name-free).
 *
 * When the destination sits at one end of a long twisty secondary/tertiary
 * corridor, a naive shortest-cost path often cuts in via a local cross-street
 * and skips the corridor's entrance from the through-highway plus the far
 * half of the spur.
 *
 * Fix: locate the spur near the end, route to its far/primary junction while
 * excluding the spur edges themselves, then finish along the spur.
 */

const SPUR_HIGHWAYS = new Set(['secondary', 'tertiary', 'unclassified']);
/** Seed edges near the destination must be at least this twisty. */
const SPUR_SEED_MIN_TWISTINESS = 1.5;
/** Spur must be at least this long to be worth forcing. */
const SPUR_MIN_LENGTH_METERS = 4000;
/** How far from the end node we search for spur seed edges. */
const SPUR_SEARCH_RADIUS_METERS = 4000;
/**
 * Cap spur growth (radial from the destination) so we don't absorb
 * unrelated tertiary corridors into the destination spur.
 */
const SPUR_MAX_EXTENT_METERS = 8000;
/** Soft ban when approaching the spur entrance (must not use the spur itself). */
const SPUR_APPROACH_PENALTY = 40;
/**
 * Near-hard ban for spur edges on the approach-to-entrance leg. Short stubs
 * (~13 m) must not win with a soft ×40 penalty — arriving across a spur edge
 * means the finish leg immediately reverses it (out-and-back). Still finite so
 * a disconnected approach can fall back rather than fail entirely.
 */
const SPUR_APPROACH_ENTRANCE_BAN = 1e6;

/** Edges that may join seed segments into one corridor (incl. short stubs). */
function isSpurCorridorEdge(edge: GraphEdge): boolean {
  if (!SPUR_HIGHWAYS.has(edge.highway)) return false;
  if (edge.twistiness >= SPUR_SEED_MIN_TWISTINESS) return true;
  // Short junction stubs between high-twist segments of the same corridor.
  if (edge.lengthMeters <= 400) return true;
  return false;
}

export interface ScenicSpur {
  /** Node at the far end — typically where a primary meets the spur. */
  entranceNodeId: number;
  /** Edges that make up the spur corridor. */
  edgeIds: Set<string>;
  /** Nodes touched by spur/canyon edges (for approach leak bans). */
  nodeIds: Set<number>;
  totalLengthMeters: number;
}

/**
 * Find a high-twist scenic spur near `endNode` that the destination should
 * traverse end-to-end. Returns null when none qualifies.
 */
export function findDestinationScenicSpur(
  graph: RoadGraph,
  endNode: GraphNode
): ScenicSpur | null {
  // Seed: scenic-class edges whose geometry passes near the end.
  const seedEdgeIds = new Set<string>();
  for (const edge of graph.edges.values()) {
    if (!SPUR_HIGHWAYS.has(edge.highway)) continue;
    if (edge.twistiness < SPUR_SEED_MIN_TWISTINESS) continue;
    if (edgeNearPoint(edge, endNode, SPUR_SEARCH_RADIUS_METERS)) {
      seedEdgeIds.add(edge.id);
    }
  }
  if (seedEdgeIds.size === 0) return null;

  // Grow a connected component of scenic edges from the seeds (bridging
  // short low-twist stubs so segmented OSM ways still form one corridor),
  // staying near the destination so unrelated tertiary roads aren't absorbed.
  const component = growScenicComponent(graph, seedEdgeIds, endNode);
  if (component.totalLengthMeters < SPUR_MIN_LENGTH_METERS) return null;

  // Prefer an entrance that touches a primary/trunk outside the spur —
  // that's the through-highway junction into the spur corridor.
  const entrance = pickSpurEntrance(graph, component, endNode);
  if (entrance === null) return null;

  // Only force the spur when the entrance is meaningfully far from the end
  // (otherwise we'd just be at a stub).
  const entranceNode = graph.nodes.get(entrance)!;
  if (calculateDistance(endNode, entranceNode) < 2000) return null;

  return {
    entranceNodeId: entrance,
    edgeIds: component.edgeIds,
    nodeIds: component.nodeIds,
    totalLengthMeters: component.totalLengthMeters,
  };
}

/**
 * Route start→end via the spur entrance: approach without using spur edges,
 * then traverse the spur to the destination.
 */
export function findBestPathViaDestinationSpur(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  profile: RouteProfile,
  spur: ScenicSpur,
  edgePenalties?: Map<string, number>
): GraphPath | null {
  return findScenicPathWithCorridorCompletion(
    graph,
    startNodeId,
    endNodeId,
    profile,
    spur,
    edgePenalties
  );
}

/**
 * Scenic path with name-free corridor completion:
 * 1. Optional destination spur (enter at far primary junction, drive full spur).
 * 2. Optional long high-twist secondary canyon entry from its start-facing
 *    primary/trunk junction so the approach covers the corridor contiguously
 *    without out-and-back mouth tagging.
 *
 * @param edgePenalties optional soft multipliers (>1) merged into every
 *   Dijkstra leg — used to diversify corridor alternatives without changing
 *   the core scenic taste profile.
 */
export function findScenicPathWithCorridorCompletion(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  profile: RouteProfile,
  destinationSpur: ScenicSpur | null,
  edgePenalties?: Map<string, number>
): GraphPath | null {
  // Draft path (with destination spur if available) so we can detect a long
  // high-twist secondary canyon to complete from its primary entrance.
  // Destination-spur edges are near-hard-banned on the approach so Dijkstra
  // cannot enter the entrance across a stub the finish leg would reverse.
  const draft = destinationSpur
    ? routeViaNodes(
        graph,
        startNodeId,
        endNodeId,
        profile,
        [destinationSpur.entranceNodeId],
        [],
        undefined,
        edgePenalties,
        [destinationSpur.edgeIds]
      )
    : findBestPath(graph, startNodeId, endNodeId, profile, edgePenalties);
  if (!draft) return null;

  const canyon = findLongCanyonPrimaryEntrance(graph, draft, startNodeId, endNodeId);
  if (!canyon) {
    return stripOutAndBackSpurs(draft);
  }

  // Approach must reach the canyon mouth without using the canyon itself —
  // otherwise finish retraverses those stubs and creates an out-and-back.
  const canyonApproachBan = buildCanyonApproachBan(graph, canyon);
  const banOnApproach = [canyonApproachBan];
  // Destination spur: hard-ban on first approach leg; soft-ban stays for any
  // additional soft sets. Canyon bans remain soft (large geographic set).
  const hardBanOnApproach: Set<string>[] = [];
  if (destinationSpur) {
    hardBanOnApproach.push(destinationSpur.edgeIds);
  }

  const vias: number[] = [canyon.entranceNodeId];
  const banBetweenVias: Array<Set<string> | undefined> = [undefined];
  // Between canyon entrance and destination spur: ban spur edges so we don't
  // cut in via a local cross-street and drive the spur backwards.
  if (destinationSpur) {
    vias.push(destinationSpur.entranceNodeId);
    banBetweenVias.push(destinationSpur.edgeIds);
  }

  const viaMouth = routeViaNodes(
    graph,
    startNodeId,
    endNodeId,
    profile,
    vias,
    banOnApproach,
    banBetweenVias,
    edgePenalties,
    hardBanOnApproach
  );
  if (!viaMouth) {
    return stripOutAndBackSpurs(draft);
  }

  const cleaned = stripOutAndBackSpurs(viaMouth);
  // If mouth completion still backtracks, prefer the contiguous draft.
  if (hasUndirectedRetrace(cleaned)) {
    return stripOutAndBackSpurs(draft);
  }
  return cleaned;
}

/**
 * Ban every secondary/unclassified edge near the canyon so the approach to
 * the primary mouth cannot leak onto the canyon itself.
 */
function buildCanyonApproachBan(graph: RoadGraph, canyon: ScenicSpur): Set<string> {
  const ban = new Set(canyon.edgeIds);
  const entrance = graph.nodes.get(canyon.entranceNodeId);

  for (const nodeId of canyon.nodeIds) {
    for (const { edgeId } of graph.adjacency.get(nodeId) || []) {
      const edge = graph.edges.get(edgeId);
      if (!edge) continue;
      if (edge.highway === 'secondary' || edge.highway === 'unclassified') {
        ban.add(edgeId);
      }
    }
  }

  // Catch near-mouth secondary stubs that aren't in the high-twist core yet.
  if (entrance) {
    for (const edge of graph.edges.values()) {
      if (edge.highway !== 'secondary' && edge.highway !== 'unclassified') continue;
      const mid = edge.geometry[Math.floor(edge.geometry.length / 2)];
      if (calculateDistance(entrance, mid) <= 10000) {
        ban.add(edge.id);
      }
    }
  }

  return ban;
}

/**
 * Max graph-distance (meters) from seed *nodes* when growing the canyon.
 * Covers a full long secondary corridor from a mid-path seed without a
 * compass-biased lat/lon box.
 */
const CANYON_GROWTH_METERS = 25000;

/**
 * Long high-twist secondary canyon on `path` + its start-facing primary/trunk
 * junction. Direction-agnostic: grows by graph distance (not a lat/lon box)
 * and picks the primary junction closest to `start` along the travel vector.
 */
export function findLongCanyonPrimaryEntrance(
  graph: RoadGraph,
  path: GraphPath,
  startNodeId: number,
  endNodeId: number
): ScenicSpur | null {
  const startNode = graph.nodes.get(startNodeId);
  const endNode = graph.nodes.get(endNodeId);
  if (!startNode || !endNode) return null;

  const coreSeeds = path.edges.filter(
    e => e.highway === 'secondary' && e.twistiness >= 2.2 && e.lengthMeters >= 1500
  );
  if (coreSeeds.length === 0) return null;

  const seedIds = new Set(coreSeeds.map(e => e.id));
  for (const edge of graph.edges.values()) {
    for (const id of [...seedIds]) {
      const seed = graph.edges.get(id)!;
      if (edge.from === seed.to && edge.to === seed.from) seedIds.add(edge.id);
    }
  }

  // Grow along secondary/unclassified by graph distance from seed nodes
  // (isotropic — no compass-direction bbox). Seed nodes sit at distance 0.
  const edgeIds = new Set(seedIds);
  const nodeIds = new Set<number>();
  const nodeDist = new Map<number, number>();
  const queue: number[] = [];

  seedIds.forEach(id => {
    const edge = graph.edges.get(id)!;
    for (const nodeId of [edge.from, edge.to]) {
      if (nodeDist.has(nodeId)) continue;
      nodeDist.set(nodeId, 0);
      nodeIds.add(nodeId);
      queue.push(nodeId);
    }
  });

  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    const baseDist = nodeDist.get(nodeId) ?? 0;
    for (const { edgeId: nextId, neighbor } of graph.adjacency.get(nodeId) || []) {
      const next = graph.edges.get(nextId)!;
      if (next.highway !== 'secondary' && next.highway !== 'unclassified') continue;
      const nextDist = baseDist + next.lengthMeters;
      if (nextDist > CANYON_GROWTH_METERS) continue;
      edgeIds.add(nextId);
      nodeIds.add(neighbor);
      const prev = nodeDist.get(neighbor);
      if (prev !== undefined && prev <= nextDist) continue;
      nodeDist.set(neighbor, nextDist);
      queue.push(neighbor);
    }
  }

  let totalLengthMeters = 0;
  const seen = new Set<string>();
  edgeIds.forEach(id => {
    const edge = graph.edges.get(id)!;
    const key = `${Math.min(edge.from, edge.to)}-${Math.max(edge.from, edge.to)}`;
    if (seen.has(key)) return;
    seen.add(key);
    totalLengthMeters += edge.lengthMeters;
  });
  if (totalLengthMeters < 8000) return null;

  // Draft's first high-twist canyon node — mouth is only useful if it sits
  // further toward the start than this entry (more corridor coverage).
  const firstSeedIndex = path.edges.findIndex(e => seedIds.has(e.id));
  const draftEntryNode =
    firstSeedIndex >= 0 ? graph.nodes.get(path.nodeIds[firstSeedIndex]) : null;
  const draftEntryProj = draftEntryNode
    ? travelProjection(draftEntryNode, startNode, endNode)
    : Infinity;

  // Start-facing primary/trunk junction: minimum projection onto start→end.
  let best: { nodeId: number; proj: number } | null = null;
  for (const nodeId of nodeIds) {
    const touchesPrimary = (graph.adjacency.get(nodeId) || []).some(({ edgeId }) => {
      if (edgeIds.has(edgeId)) return false;
      const edge = graph.edges.get(edgeId)!;
      return edge.highway === 'primary' || edge.highway === 'trunk';
    });
    if (!touchesPrimary) continue;
    const node = graph.nodes.get(nodeId)!;
    const proj = travelProjection(node, startNode, endNode);
    // Must sit toward the start relative to where the draft already entered.
    if (proj >= draftEntryProj - 1e-6) continue;
    if (!best || proj < best.proj) best = { nodeId, proj };
  }
  if (!best) return null;

  // Mouth must be meaningfully ahead of the draft entry along the corridor.
  if (draftEntryNode) {
    const entranceNode = graph.nodes.get(best.nodeId)!;
    if (calculateDistance(entranceNode, draftEntryNode) < 1500) return null;
  }

  return {
    entranceNodeId: best.nodeId,
    edgeIds,
    nodeIds,
    totalLengthMeters,
  };
}

/**
 * Scalar projection of `point` onto the start→end travel direction.
 * Smaller values are closer to the start along the trip axis (direction-agnostic).
 */
export function travelProjection(
  point: { lat: number; lon: number },
  start: { lat: number; lon: number },
  end: { lat: number; lon: number }
): number {
  const cosLat = Math.cos((start.lat * Math.PI) / 180);
  const dx = (end.lon - start.lon) * cosLat;
  const dy = end.lat - start.lat;
  const len = Math.hypot(dx, dy) || 1;
  const px = (point.lon - start.lon) * cosLat;
  const py = point.lat - start.lat;
  return (px * dx + py * dy) / len;
}

/**
 * Route start → via1 → via2 → … → end.
 * `banOnFirstLeg` applies only to start→first via.
 * `banBetweenVias[i]` applies to the leg arriving at vias[i] (i>=1) / from previous.
 * `hardBanOnFirstLeg` edges are near-hard-banned on the approach leg (destination
 * spur corridor) so Dijkstra cannot arrive at the entrance across an edge the
 * finish leg would immediately reverse.
 */
function routeViaNodes(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  profile: RouteProfile,
  vias: number[],
  banOnFirstLeg: Set<string>[] = [],
  banBetweenVias: Array<Set<string> | undefined> = [],
  softEdgePenalties?: Map<string, number>,
  hardBanOnFirstLeg: Set<string>[] = []
): GraphPath | null {
  const waypoints = [...vias, endNodeId];
  let from = startNodeId;
  let combined: GraphPath | null = null;

  for (let i = 0; i < waypoints.length; i++) {
    const to = waypoints[i];
    const penalties = new Map<string, number>();
    softEdgePenalties?.forEach((mult, id) => penalties.set(id, mult));
    if (i === 0) {
      banOnFirstLeg.forEach(set =>
        set.forEach(id =>
          penalties.set(id, Math.max(penalties.get(id) ?? 1, SPUR_APPROACH_PENALTY))
        )
      );
      hardBanOnFirstLeg.forEach(set =>
        set.forEach(id =>
          penalties.set(id, Math.max(penalties.get(id) ?? 1, SPUR_APPROACH_ENTRANCE_BAN))
        )
      );
    } else {
      // Legs that arrive at a destination-spur entrance: near-hard-ban spur
      // edges so we never enter across a stub the finish leg reverses.
      const ban = banBetweenVias[i];
      ban?.forEach(id =>
        penalties.set(id, Math.max(penalties.get(id) ?? 1, SPUR_APPROACH_ENTRANCE_BAN))
      );
    }
    const leg = findBestPath(
      graph,
      from,
      to,
      profile,
      penalties.size > 0 ? penalties : undefined
    );
    if (!leg) return null;
    // Strip at each join so approach→finish reverse stubs (including those
    // walked opposite OSM from/to) never survive into diversity filtering.
    combined = stripOutAndBackSpurs(combined ? concatenatePaths(combined, leg) : leg);
    from = to;
  }
  return combined;
}

interface SpurComponent {
  edgeIds: Set<string>;
  nodeIds: Set<number>;
  totalLengthMeters: number;
}

function edgeNearPoint(
  edge: GraphEdge,
  point: { lat: number; lon: number },
  radiusMeters: number
): boolean {
  // Check endpoints + midpoint (enough for corridor proximity).
  const mid = edge.geometry[Math.floor(edge.geometry.length / 2)];
  const samples = [edge.geometry[0], mid, edge.geometry[edge.geometry.length - 1]];
  return samples.some(p => calculateDistance(point, p) <= radiusMeters);
}

function growScenicComponent(
  graph: RoadGraph,
  seedEdgeIds: Set<string>,
  endNode: GraphNode
): SpurComponent {
  const edgeIds = new Set<string>(seedEdgeIds);
  const nodeIds = new Set<number>();
  const queue = [...seedEdgeIds];

  const withinExtent = (nodeId: number): boolean => {
    const node = graph.nodes.get(nodeId);
    if (!node) return false;
    return calculateDistance(endNode, node) <= SPUR_MAX_EXTENT_METERS;
  };

  const enqueueTouching = (edge: GraphEdge) => {
    nodeIds.add(edge.from);
    nodeIds.add(edge.to);
  };
  seedEdgeIds.forEach(id => enqueueTouching(graph.edges.get(id)!));

  while (queue.length > 0) {
    const edgeId = queue.pop()!;
    const edge = graph.edges.get(edgeId)!;
    for (const endpoint of [edge.from, edge.to]) {
      for (const { edgeId: nextId } of graph.adjacency.get(endpoint) || []) {
        if (edgeIds.has(nextId)) continue;
        const next = graph.edges.get(nextId)!;
        if (!isSpurCorridorEdge(next)) continue;
        if (!withinExtent(next.from) || !withinExtent(next.to)) continue;
        edgeIds.add(nextId);
        enqueueTouching(next);
        queue.push(nextId);
      }
    }
  }

  let totalLengthMeters = 0;
  // Count each undirected geometry once (graph stores both directions).
  const seenWaySeg = new Set<string>();
  edgeIds.forEach(id => {
    const edge = graph.edges.get(id)!;
    const key = [edge.wayId, ...edge.geometry.map(p => `${p.lat},${p.lon}`)].join('|');
    const rev = [edge.wayId, ...[...edge.geometry].reverse().map(p => `${p.lat},${p.lon}`)].join('|');
    if (seenWaySeg.has(key) || seenWaySeg.has(rev)) return;
    seenWaySeg.add(key);
    totalLengthMeters += edge.lengthMeters;
  });

  return { edgeIds, nodeIds, totalLengthMeters };
}

function pickSpurEntrance(
  graph: RoadGraph,
  component: SpurComponent,
  endNode: GraphNode
): number | null {
  let best: { nodeId: number; score: number } | null = null;

  for (const nodeId of component.nodeIds) {
    const node = graph.nodes.get(nodeId);
    if (!node) continue;

    const touchesThroughHighway = (graph.adjacency.get(nodeId) || []).some(({ edgeId }) => {
      if (component.edgeIds.has(edgeId)) return false;
      const edge = graph.edges.get(edgeId)!;
      return edge.highway === 'primary' || edge.highway === 'trunk';
    });
    if (!touchesThroughHighway) continue;

    // Farthest primary junction from the destination wins.
    const distance = calculateDistance(endNode, node);
    const score = distance;
    if (!best || score > best.score) {
      best = { nodeId, score };
    }
  }

  return best?.nodeId ?? null;
}

export function concatenatePaths(a: GraphPath, b: GraphPath): GraphPath {
  // b starts at a's end — drop b's duplicate start node.
  const edges = [...a.edges, ...b.edges];
  const nodeIds = [...a.nodeIds, ...b.nodeIds.slice(1)];
  const totalLengthMeters = a.totalLengthMeters + b.totalLengthMeters;
  const twistSum =
    a.averageTwistiness * a.totalLengthMeters + b.averageTwistiness * b.totalLengthMeters;
  return {
    edges,
    nodeIds,
    totalLengthMeters,
    averageTwistiness: totalLengthMeters > 0 ? twistSum / totalLengthMeters : 0,
  };
}

/**
 * Scenic path Start → optional vias → End. Each leg uses corridor completion;
 * destination-spur logic applies only on the final leg. Soft penalties
 * (avoid-roads / diversity) apply on every leg.
 */
export function findScenicPathThroughVias(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  profile: RouteProfile,
  destinationSpur: ScenicSpur | null,
  viaNodeIds: number[] = [],
  edgePenalties?: Map<string, number>
): GraphPath | null {
  const stops = [startNodeId, ...viaNodeIds.filter(id => id !== startNodeId && id !== endNodeId), endNodeId];
  // Drop consecutive duplicates after filtering.
  const uniqueStops = stops.filter((id, i) => i === 0 || id !== stops[i - 1]);
  if (uniqueStops.length < 2) return null;

  let combined: GraphPath | null = null;
  for (let i = 0; i < uniqueStops.length - 1; i++) {
    const from = uniqueStops[i];
    const to = uniqueStops[i + 1];
    const isLast = i === uniqueStops.length - 2;
    const leg =
      findScenicPathWithCorridorCompletion(
        graph,
        from,
        to,
        profile,
        isLast ? destinationSpur : null,
        edgePenalties
      ) ?? findBestPath(graph, from, to, profile, edgePenalties);
    if (!leg) return null;
    combined = combined ? concatenatePaths(combined, leg) : leg;
  }
  return combined ? stripOutAndBackSpurs(combined) : null;
}
