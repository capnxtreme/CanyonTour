import { RoadGraph, GraphEdge } from './roadGraph';

/**
 * Cost-based routing over the OSM road graph.
 *
 * Each profile expresses the routing rules as edge-cost multipliers:
 * desirable roads (twisty, secondary, 2-lane, 45-65 mph) cost *less* than
 * their physical length, so the shortest-cost path naturally detours onto
 * them; undesirable roads cost more. Hard exclusions (unpaved, <2 lanes)
 * never make it into the graph at all.
 *
 * Because Dijkstra never revisits a settled node, a path can never retrace
 * itself — the "no out-and-back" rule is guaranteed by construction instead
 * of being detected and rejected after the fact.
 */

export interface RouteProfile {
  name: string;
  description: string;
  /** 0..1 — max cost discount earned by maximum twistiness. */
  twistinessWeight: number;
  /** Cost multiplier per OSM highway class (unlisted classes get 1.2). */
  highwayMultipliers: Record<string, number>;
  /** Multiplier applied to nearly straight edges (twistiness < 0.3). */
  straightPenalty: number;
  /** Multiplier for edges with a 45-65 mph speed limit. */
  idealSpeedMultiplier: number;
  /** Multiplier for 2-lane edges. */
  twoLaneMultiplier: number;
}

/** Freeway classes — available for travel-time routing, priced out of scenic. */
const FREEWAY_SCENIC_COST = {
  motorway: 12,
  trunk: 9,
  motorway_link: 10,
  trunk_link: 8,
};

export const ROUTE_PROFILES: RouteProfile[] = [
  {
    name: 'Twisty Explorer',
    description: 'Maximizes curvy 2-lane secondary roads, accepting longer detours.',
    // Prefer continuous secondary canyon corridors over parallel arterials and
    // low-twist tertiary shortcuts. Tertiary stays cheap enough for canyon
    // approaches but low/mild twist penalties below keep straight shortcuts
    // expensive. Freeways stay in the graph for fastest-path pin checks,
    // costed out here.
    twistinessWeight: 0.7,
    highwayMultipliers: {
      secondary: 0.42,
      tertiary: 0.58,
      unclassified: 1.25,
      residential: 1.9,
      primary: 1.22,
      ...FREEWAY_SCENIC_COST,
    },
    straightPenalty: 1.5,
    idealSpeedMultiplier: 0.8,
    twoLaneMultiplier: 0.85,
  },
  {
    name: 'Balanced Scenic',
    description: 'Prefers scenic roads with a moderate detour budget.',
    twistinessWeight: 0.45,
    highwayMultipliers: {
      secondary: 0.65,
      tertiary: 0.72,
      unclassified: 1.15,
      residential: 1.5,
      primary: 1.05,
      ...FREEWAY_SCENIC_COST,
    },
    straightPenalty: 1.25,
    idealSpeedMultiplier: 0.9,
    twoLaneMultiplier: 0.92,
  },
  {
    name: 'Most Direct',
    description: 'Shortest allowed route (still avoids unpaved and narrow roads).',
    // Travel-length with a mild preference for higher-class roads / freeways.
    twistinessWeight: 0,
    highwayMultipliers: {
      secondary: 1.05,
      tertiary: 1.08,
      unclassified: 1.15,
      residential: 1.25,
      primary: 0.95,
      motorway: 0.85,
      trunk: 0.9,
      motorway_link: 0.95,
      trunk_link: 0.95,
    },
    straightPenalty: 1,
    idealSpeedMultiplier: 1,
    twoLaneMultiplier: 1,
  },
];

export interface GraphPath {
  edges: GraphEdge[];
  /** Node IDs visited, in order (length = edges.length + 1). */
  nodeIds: number[];
  totalLengthMeters: number;
  /** Length-weighted average twistiness of the path. */
  averageTwistiness: number;
}

/** Short edges are junction stubs — twistiness is unreliable, so skip straight penalty. */
const MIN_STRAIGHT_PENALTY_LENGTH_METERS = 500;

/** Below this length, twistiness discounts are scaled down (suburban wiggles). */
const MIN_FULL_TWISTINESS_LENGTH_METERS = 800;

/**
 * Floor for edge cost multipliers. Must sit below the deepest twistiness
 * discount on long canyon secondaries (otherwise a shorter parallel corridor
 * can win when the scenic secondary's discount is capped).
 */
const MIN_COST_MULTIPLIER = 0.1;

/** Scenic-only: almost-straight roads (e.g. Skyline) stay expensive. */
const LOW_TWIST_THRESHOLD = 1.0;
const LOW_TWIST_PENALTY = 1.5;
/** Scenic-only: mildly twisty roads get a lighter deprioritization. */
const MILD_TWIST_THRESHOLD = 1.5;
const MILD_TWIST_PENALTY = 1.15;

export function edgeCost(edge: GraphEdge, profile: RouteProfile, edgePenalties?: Map<string, number>): number {
  let multiplier = profile.highwayMultipliers[edge.highway] ?? 1.2;

  // Short edges get a dampened twistiness discount so Alpine suburban
  // micro-detours (Riverside / Viejas) can't outrank a continuous secondary.
  let twistinessFactor = Math.min(edge.twistiness, 4) / 4; // 0..1
  if (edge.lengthMeters < MIN_FULL_TWISTINESS_LENGTH_METERS) {
    twistinessFactor *= edge.lengthMeters / MIN_FULL_TWISTINESS_LENGTH_METERS;
  }
  multiplier *= 1 - profile.twistinessWeight * twistinessFactor;

  // Only penalize sustained straight stretches. Short junction stubs on an
  // otherwise twisty secondary used to accumulate so much straightPenalty
  // that Twisty Explorer preferred parallel corridors.
  if (edge.twistiness < 0.3 && edge.lengthMeters >= MIN_STRAIGHT_PENALTY_LENGTH_METERS) {
    multiplier *= profile.straightPenalty;
  }

  // Scenic profiles: further deprioritize low/mild twist so tertiary canyon
  // approaches stay usable while low-twist shortcuts and medium-twist
  // parallel corridors lose to long twisty secondaries.
  if (profile.twistinessWeight > 0 && edge.lengthMeters >= MIN_STRAIGHT_PENALTY_LENGTH_METERS) {
    if (edge.twistiness < LOW_TWIST_THRESHOLD) {
      multiplier *= LOW_TWIST_PENALTY;
    } else if (edge.twistiness < MILD_TWIST_THRESHOLD) {
      multiplier *= MILD_TWIST_PENALTY;
    }
  }

  const speedMph = parseMaxSpeedMph(edge.tags.maxspeed);
  if (speedMph !== null && speedMph >= 45 && speedMph <= 65) {
    multiplier *= profile.idealSpeedMultiplier;
  }

  const lanes = parseInt(edge.tags.lanes, 10);
  if (lanes === 2) {
    multiplier *= profile.twoLaneMultiplier;
  }

  // Soft suitability penalties (rough surface, tight width restrictions).
  multiplier += edge.penalty * 0.1;

  // Scenic profiles: discourage mild-twist residential parallels that leave a
  // primary and return. High-twist residential is rare; destination spurs are
  // tertiary/secondary, not residential.
  if (
    profile.twistinessWeight > 0 &&
    edge.highway === 'residential' &&
    edge.twistiness < 2.5
  ) {
    multiplier *= 1.7;
  }

  // Penalty used to force alternative routes away from already-used edges.
  const extraPenalty = edgePenalties?.get(edge.id) ?? 1;

  // Keep costs strictly positive and bounded below so search always terminates.
  return edge.lengthMeters * Math.max(multiplier, MIN_COST_MULTIPLIER) * extraPenalty;
}

export function parseMaxSpeedMph(maxspeed: unknown): number | null {
  if (typeof maxspeed !== 'string' || maxspeed.length === 0) return null;
  const match = maxspeed.match(/(\d+)/);
  if (!match) return null;
  const value = parseInt(match[1], 10);
  if (isNaN(value)) return null;
  // OSM maxspeed without units is km/h; "NN mph" is miles per hour.
  return /mph/i.test(maxspeed) ? value : value * 0.621371;
}

/** Typical driving speeds (km/h) by OSM road class when maxspeed is untagged. */
export const DEFAULT_SPEED_KMH: Record<string, number> = {
  motorway: 110,
  trunk: 100,
  primary: 90,
  secondary: 75,
  tertiary: 65,
  unclassified: 55,
  residential: 40,
  motorway_link: 70,
  trunk_link: 70,
  primary_link: 70,
  secondary_link: 60,
  tertiary_link: 50,
};

/** Estimated free-flow travel time for an edge (Google-Maps-like "fastest"). */
export function edgeTravelTimeSeconds(edge: GraphEdge): number {
  const taggedMph = parseMaxSpeedMph(edge.tags.maxspeed);
  const speedKmh =
    taggedMph !== null ? taggedMph * 1.60934 : DEFAULT_SPEED_KMH[edge.highway] ?? 55;
  const safeKmh = Math.max(speedKmh, 5);
  return (edge.lengthMeters / 1000 / safeKmh) * 3600;
}

interface QueueEntry {
  nodeId: number;
  cost: number;
}

/** Minimal binary min-heap keyed on cost. */
class MinHeap {
  private items: QueueEntry[] = [];

  get size(): number {
    return this.items.length;
  }

  push(entry: QueueEntry): void {
    this.items.push(entry);
    let i = this.items.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[parent].cost <= this.items[i].cost) break;
      [this.items[parent], this.items[i]] = [this.items[i], this.items[parent]];
      i = parent;
    }
  }

  pop(): QueueEntry | undefined {
    const top = this.items[0];
    const last = this.items.pop();
    if (this.items.length > 0 && last) {
      this.items[0] = last;
      let i = 0;
      for (;;) {
        const left = 2 * i + 1;
        const right = 2 * i + 2;
        let smallest = i;
        if (left < this.items.length && this.items[left].cost < this.items[smallest].cost) smallest = left;
        if (right < this.items.length && this.items[right].cost < this.items[smallest].cost) smallest = right;
        if (smallest === i) break;
        [this.items[smallest], this.items[i]] = [this.items[i], this.items[smallest]];
        i = smallest;
      }
    }
    return top;
  }
}

function reconstructPath(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  previous: Map<number, { nodeId: number; edgeId: string }>
): GraphPath | null {
  if (!previous.has(endNodeId) && startNodeId !== endNodeId) {
    return null;
  }

  const edges: GraphEdge[] = [];
  const nodeIds: number[] = [endNodeId];
  let cursor = endNodeId;
  while (cursor !== startNodeId) {
    const step = previous.get(cursor);
    if (!step) return null;
    edges.unshift(graph.edges.get(step.edgeId)!);
    nodeIds.unshift(step.nodeId);
    cursor = step.nodeId;
  }

  const totalLengthMeters = edges.reduce((sum, edge) => sum + edge.lengthMeters, 0);
  const weightedTwistiness = edges.reduce(
    (sum, edge) => sum + edge.twistiness * edge.lengthMeters,
    0
  );

  return {
    edges,
    nodeIds,
    totalLengthMeters,
    averageTwistiness: totalLengthMeters > 0 ? weightedTwistiness / totalLengthMeters : 0,
  };
}

/**
 * Dijkstra shortest-cost path between two graph nodes under a profile.
 * Returns null when start and end are not connected.
 *
 * @param edgePenalties optional per-edge multipliers (>1) used to push
 *   alternative routes away from edges already used by earlier routes.
 */
export function findBestPath(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  profile: RouteProfile,
  edgePenalties?: Map<string, number>
): GraphPath | null {
  const distances = new Map<number, number>();
  const previous = new Map<number, { nodeId: number; edgeId: string }>();
  const settled = new Set<number>();
  const heap = new MinHeap();

  distances.set(startNodeId, 0);
  heap.push({ nodeId: startNodeId, cost: 0 });

  while (heap.size > 0) {
    const current = heap.pop()!;
    if (settled.has(current.nodeId)) continue;
    settled.add(current.nodeId);

    if (current.nodeId === endNodeId) break;

    const neighbors = graph.adjacency.get(current.nodeId) || [];
    for (const { edgeId, neighbor } of neighbors) {
      if (settled.has(neighbor)) continue;
      const edge = graph.edges.get(edgeId)!;
      const cost = current.cost + edgeCost(edge, profile, edgePenalties);
      if (cost < (distances.get(neighbor) ?? Infinity)) {
        distances.set(neighbor, cost);
        previous.set(neighbor, { nodeId: current.nodeId, edgeId });
        heap.push({ nodeId: neighbor, cost });
      }
    }
  }

  return reconstructPath(graph, startNodeId, endNodeId, previous);
}

const FREEWAY_HIGHWAYS = new Set(['motorway', 'trunk', 'motorway_link', 'trunk_link']);

export interface FastestPathOptions {
  /**
   * When true, skip motorway/trunk edges — matches Google Maps Universal URL
   * `avoid=highways` so pin divergence targets non-freeway arterial shortcuts.
   */
  avoidHighways?: boolean;
}

/**
 * Dijkstra shortest *travel-time* path — approximates Google Maps' default
 * "fastest route" using OSM maxspeed / highway-class speeds (not scenic weights).
 */
export function findFastestPath(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  options: FastestPathOptions = {}
): GraphPath | null {
  if (startNodeId === endNodeId) {
    return { edges: [], nodeIds: [startNodeId], totalLengthMeters: 0, averageTwistiness: 0 };
  }

  const distances = new Map<number, number>();
  const previous = new Map<number, { nodeId: number; edgeId: string }>();
  const settled = new Set<number>();
  const heap = new MinHeap();

  distances.set(startNodeId, 0);
  heap.push({ nodeId: startNodeId, cost: 0 });

  while (heap.size > 0) {
    const current = heap.pop()!;
    if (settled.has(current.nodeId)) continue;
    settled.add(current.nodeId);

    if (current.nodeId === endNodeId) break;

    const neighbors = graph.adjacency.get(current.nodeId) || [];
    for (const { edgeId, neighbor } of neighbors) {
      if (settled.has(neighbor)) continue;
      const edge = graph.edges.get(edgeId)!;
      if (options.avoidHighways && FREEWAY_HIGHWAYS.has(edge.highway)) continue;
      const cost = current.cost + edgeTravelTimeSeconds(edge);
      if (cost < (distances.get(neighbor) ?? Infinity)) {
        distances.set(neighbor, cost);
        previous.set(neighbor, { nodeId: current.nodeId, edgeId });
        heap.push({ nodeId: neighbor, cost });
      }
    }
  }

  return reconstructPath(graph, startNodeId, endNodeId, previous);
}

/**
 * Fraction of `a`'s edges (by length) that also appear in `b`.
 * Used to discard alternative routes that are not meaningfully different.
 */
export function pathOverlapFraction(a: GraphPath, b: GraphPath): number {
  if (a.totalLengthMeters === 0) return 1;
  const bEdgeIds = new Set(b.edges.map(edge => edge.id));
  const sharedLength = a.edges
    .filter(edge => bEdgeIds.has(edge.id))
    .reduce((sum, edge) => sum + edge.lengthMeters, 0);
  return sharedLength / a.totalLengthMeters;
}
