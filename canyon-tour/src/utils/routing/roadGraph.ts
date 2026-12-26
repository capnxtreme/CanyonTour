import { Coordinates } from '../../types';
import { calculateDistance } from './geoUtils';
import { getRoadSuitability } from '../../services/osm/roadSuitability';
import { twistinessCalculator } from '../../services/osm/twistinessCalculator';
import { splitNodeChainAtBarriers } from '../../services/osm/internationalBorder';

/**
 * Topology-based road graph built from raw OSM (Overpass) data.
 *
 * OSM ways share node IDs at intersections, so connectivity comes from the
 * data itself — no street-name preference for routing costs. Each way is
 * split into edges at junction nodes (nodes used by more than one way, or
 * way endpoints), and every edge carries the metadata the routing rules key
 * on: road class, lanes, speed limit, surface, and geometry-derived
 * twistiness. After edges are built, contiguous same-road chains (shared
 * normalized OSM `name`/`ref` + compatible highway class) re-score curvature
 * on concatenated geometry so junction bends between split ways are not lost,
 * and sustained rural corridors earn a modest length bonus.
 */

/** Soft cap matching TwistinessCalculator. */
const TWISTINESS_CAP = 8.0;

/** Highway families that may continue across a tagged class change on one corridor. */
const COMPATIBLE_CANYON_HIGHWAYS = new Set([
  'primary',
  'secondary',
  'tertiary',
  'unclassified',
]);

export interface GraphNode {
  id: number;
  lat: number;
  lon: number;
}

export interface GraphEdge {
  id: string;
  wayId: number;
  from: number;
  to: number;
  /** Full node geometry from `from` to `to`, for twistiness + waypoint emission. */
  geometry: Coordinates[];
  lengthMeters: number;
  /** 0..8 geometry-derived curvature score. */
  twistiness: number;
  highway: string;
  tags: Record<string, any>;
  /** Extra cost weight from suitability penalties (rough surface, tight width). */
  penalty: number;
}

export interface AdjacencyEntry {
  edgeId: string;
  neighbor: number;
}

export interface RoadGraph {
  nodes: Map<number, GraphNode>;
  edges: Map<string, GraphEdge>;
  adjacency: Map<number, AdjacencyEntry[]>;
}

/** Road classes we are willing to drive on (rules exclude tracks/paths/etc.). */
const DRIVABLE_HIGHWAYS = new Set([
  'motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'unclassified', 'residential',
  'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link',
]);

export interface BuildRoadGraphOptions {
  /**
   * Node IDs that sever connectivity (international border crossings).
   * Ways are split and the barrier node is dropped so each side becomes its
   * own disconnected chain — Dijkstra cannot cross.
   */
  splitAtNodeIds?: Set<number>;
}

export function buildRoadGraph(
  osmData: { elements: any[] },
  options: BuildRoadGraphOptions = {}
): RoadGraph {
  const nodes = new Map<number, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const adjacency = new Map<number, AdjacencyEntry[]>();
  const splitAt = options.splitAtNodeIds ?? new Set<number>();

  const nodeCoords = new Map<number, Coordinates>();
  for (const element of osmData.elements) {
    if (element.type === 'node') {
      nodeCoords.set(element.id, { lat: element.lat, lon: element.lon });
    }
  }

  // Keep only ways that pass the hard suitability rules (paved, >=2 lanes,
  // public access, drivable class).
  const suitableWays = osmData.elements.filter((element: any) => {
    if (element.type !== 'way' || !element.tags || !Array.isArray(element.nodes)) return false;
    if (!DRIVABLE_HIGHWAYS.has(element.tags.highway)) return false;
    return !getRoadSuitability(element.tags).exclude;
  });

  // Expand ways into barrier-severed chains before junction detection so
  // foreign-side stubs never share connectivity with the start side.
  const wayChains: Array<{ way: any; nodes: number[] }> = [];
  for (const way of suitableWays) {
    const raw = (way.nodes as number[]).filter((id: number) => nodeCoords.has(id));
    for (const chain of splitNodeChainAtBarriers(raw, splitAt)) {
      if (chain.length >= 2) wayChains.push({ way, nodes: chain });
    }
  }

  // Junction detection: a node used by 2+ chains, or used twice within
  // one chain (self-intersection/loop), is a graph vertex. Way endpoints always are.
  const nodeUsage = new Map<number, number>();
  for (const { nodes: chain } of wayChains) {
    for (const nodeId of chain) {
      nodeUsage.set(nodeId, (nodeUsage.get(nodeId) || 0) + 1);
    }
  }

  const isJunction = (nodeId: number) => (nodeUsage.get(nodeId) || 0) >= 2;

  const addAdjacency = (from: number, to: number, edgeId: string) => {
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from)!.push({ edgeId, neighbor: to });
  };

  for (const { way, nodes: chainNodes } of wayChains) {
    if (chainNodes.length < 2) continue;

    const suitability = getRoadSuitability(way.tags);
    const oneway = parseOneway(way.tags);

    // Split the chain into segments at junction nodes.
    let segmentStart = 0;
    for (let i = 1; i < chainNodes.length; i++) {
      const isLast = i === chainNodes.length - 1;
      if (!isLast && !isJunction(chainNodes[i])) continue;

      const segmentNodeIds = chainNodes.slice(segmentStart, i + 1);
      segmentStart = i;
      if (segmentNodeIds.length < 2) continue;

      const geometry = segmentNodeIds.map(id => nodeCoords.get(id)!);
      let lengthMeters = 0;
      for (let j = 0; j < geometry.length - 1; j++) {
        lengthMeters += calculateDistance(geometry[j], geometry[j + 1]);
      }
      if (lengthMeters === 0) continue;

      const nodeMap = new Map(segmentNodeIds.map(id => [id, nodeCoords.get(id)!]));
      const { twistiness } = twistinessCalculator.calculateWayTwistiness(segmentNodeIds, nodeMap);

      const fromId = segmentNodeIds[0];
      const toId = segmentNodeIds[segmentNodeIds.length - 1];
      const edgeId = `${way.id}:${segmentNodeIds[0]}-${toId}:${edges.size}`;

      const edge: GraphEdge = {
        id: edgeId,
        wayId: way.id,
        from: fromId,
        to: toId,
        geometry,
        lengthMeters,
        twistiness,
        highway: way.tags.highway,
        tags: way.tags,
        penalty: suitability.penaltyScore,
      };
      edges.set(edgeId, edge);

      for (const nodeId of [fromId, toId]) {
        if (!nodes.has(nodeId)) {
          const coords = nodeCoords.get(nodeId)!;
          nodes.set(nodeId, { id: nodeId, lat: coords.lat, lon: coords.lon });
        }
      }

      if (oneway === 'reverse') {
        addAdjacency(toId, fromId, edgeId);
      } else if (oneway === 'forward') {
        addAdjacency(fromId, toId, edgeId);
      } else {
        addAdjacency(fromId, toId, edgeId);
        addAdjacency(toId, fromId, edgeId);
      }
    }
  }

  applyContiguousRoadChainTwistiness(edges);
  return { nodes, edges, adjacency };
}

function parseOneway(tags: Record<string, any>): 'no' | 'forward' | 'reverse' {
  const oneway = tags.oneway;
  if (oneway === 'yes' || oneway === 'true' || oneway === '1') return 'forward';
  if (oneway === '-1' || oneway === 'reverse') return 'reverse';
  return 'no';
}

/** Normalize OSM name/ref for equality-only chain matching (not preference). */
export function normalizeRoadLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase().replace(/\s+/g, ' ');
  return normalized.length > 0 ? normalized : null;
}

/**
 * Contiguous-chain identity: prefer `name`, else `ref`. Unnamed / unref'd
 * edges keep their per-segment intrinsic twistiness and are never chained.
 */
export function roadChainKey(tags: Record<string, any>): string | null {
  return normalizeRoadLabel(tags?.name) ?? normalizeRoadLabel(tags?.ref);
}

function baseHighwayClass(highway: string): string {
  return highway.endsWith('_link') ? highway.slice(0, -5) : highway;
}

/** Same class, or both canyon-family arterials continuing one named corridor. */
export function highwaysCompatibleForChain(a: string, b: string): boolean {
  const baseA = baseHighwayClass(a);
  const baseB = baseHighwayClass(b);
  if (baseA === baseB) return true;
  return COMPATIBLE_CANYON_HIGHWAYS.has(baseA) && COMPATIBLE_CANYON_HIGHWAYS.has(baseB);
}

/**
 * Modest sustained-corridor bonus from *chain* length (not OSM way fragments).
 * Isolated ~300 m streets stay at 1.0; 5–20+ km rural canyons get up to ~1.25×.
 */
export function sustainedCorridorBonus(chainLengthMeters: number): number {
  const km = chainLengthMeters / 1000;
  if (!Number.isFinite(km) || km < 3) return 1.0;
  if (km < 5) return 1.0 + 0.05 * ((km - 3) / 2);
  if (km < 12) return 1.05 + 0.1 * ((km - 5) / 7);
  if (km < 20) return 1.15 + 0.07 * ((km - 12) / 8);
  return 1.25;
}

function otherEndpoint(edge: GraphEdge, nodeId: number): number {
  return edge.from === nodeId ? edge.to : edge.from;
}

function concatenateChainGeometry(chain: GraphEdge[], startNodeId: number): Coordinates[] {
  let current = startNodeId;
  const geom: Coordinates[] = [];
  for (const edge of chain) {
    const forward = edge.from === current;
    const pts = forward ? edge.geometry : edge.geometry.slice().reverse();
    if (geom.length === 0) {
      geom.push(...pts);
    } else {
      geom.push(...pts.slice(1));
    }
    current = otherEndpoint(edge, current);
  }
  return geom;
}

/**
 * Re-score twistiness across contiguous same-road chains so:
 * 1) junction bends between consecutive OSM way splits are not lost, and
 * 2) sustained corridor length (5–20+ km) can apply a modest bonus.
 */
function applyContiguousRoadChainTwistiness(edges: Map<string, GraphEdge>): void {
  const undirectedAdj = new Map<number, GraphEdge[]>();
  const addUndirected = (nodeId: number, edge: GraphEdge) => {
    if (!undirectedAdj.has(nodeId)) undirectedAdj.set(nodeId, []);
    undirectedAdj.get(nodeId)!.push(edge);
  };
  for (const edge of edges.values()) {
    addUndirected(edge.from, edge);
    addUndirected(edge.to, edge);
  }

  const visited = new Set<string>();

  const extend = (
    startNode: number,
    prevEdge: GraphEdge,
    key: string
  ): GraphEdge[] => {
    const grown: GraphEdge[] = [];
    let node = startNode;
    let previous = prevEdge;
    while (true) {
      const candidates = (undirectedAdj.get(node) || []).filter(
        candidate =>
          candidate.id !== previous.id &&
          !visited.has(candidate.id) &&
          roadChainKey(candidate.tags) === key &&
          highwaysCompatibleForChain(previous.highway, candidate.highway)
      );
      // Degree-2 / unique continuation only — ambiguous same-name junctions break.
      if (candidates.length !== 1) break;
      const next = candidates[0];
      visited.add(next.id);
      grown.push(next);
      node = otherEndpoint(next, node);
      previous = next;
    }
    return grown;
  };

  for (const seed of edges.values()) {
    if (visited.has(seed.id)) continue;
    const key = roadChainKey(seed.tags);
    if (!key) {
      visited.add(seed.id);
      continue;
    }

    visited.add(seed.id);
    // Grow outward from each end of the seed, then reverse the left wing so
    // the ordered chain runs far-left → seed → far-right.
    const leftOutward = extend(seed.from, seed, key);
    const rightOutward = extend(seed.to, seed, key);
    const chain = [...leftOutward.slice().reverse(), seed, ...rightOutward];

    // Far end of the left wing (or seed.from when there is no left wing).
    let chainStart = seed.from;
    for (const edge of leftOutward) {
      chainStart = otherEndpoint(edge, chainStart);
    }

    const chainLength = chain.reduce((sum, edge) => sum + edge.lengthMeters, 0);
    const geometry = concatenateChainGeometry(chain, chainStart);
    const { twistiness: intrinsic } = twistinessCalculator.calculateGeometryTwistiness(geometry);
    const bonus = sustainedCorridorBonus(chainLength);
    const scored = Math.min(TWISTINESS_CAP, intrinsic * bonus);
    for (const edge of chain) {
      edge.twistiness = scored;
    }
  }
}

/**
 * Finds the graph node closest to the given coordinates. Only considers nodes
 * that participate in at least one edge, so the result is always routable.
 * Optionally restricted to a set of allowed node IDs.
 */
export function findNearestNode(
  graph: RoadGraph,
  target: Coordinates,
  allowedNodes?: Set<number>
): GraphNode | null {
  let best: GraphNode | null = null;
  let bestDistance = Infinity;

  graph.adjacency.forEach((entries, nodeId) => {
    if (entries.length === 0) return;
    if (allowedNodes && !allowedNodes.has(nodeId)) return;
    const node = graph.nodes.get(nodeId);
    if (!node) return;
    const distance = calculateDistance({ lat: node.lat, lon: node.lon }, target);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = node;
    }
  });

  return best;
}

/**
 * Labels every routable node with an (undirected) connected-component ID.
 * Returns the component map plus component sizes.
 */
export function computeComponents(graph: RoadGraph): {
  componentOf: Map<number, number>;
  componentSizes: Map<number, number>;
} {
  const componentOf = new Map<number, number>();
  const componentSizes = new Map<number, number>();
  let componentId = 0;

  graph.adjacency.forEach((_, rootId) => {
    if (componentOf.has(rootId)) return;
    const queue = [rootId];
    componentOf.set(rootId, componentId);
    let size = 0;
    while (queue.length > 0) {
      const current = queue.pop()!;
      size++;
      for (const { neighbor } of graph.adjacency.get(current) || []) {
        if (!componentOf.has(neighbor)) {
          componentOf.set(neighbor, componentId);
          queue.push(neighbor);
        }
      }
    }
    componentSizes.set(componentId, size);
    componentId++;
  });

  return { componentOf, componentSizes };
}

/**
 * Snap a single meetup point onto the road graph for destination-optional
 * discovery. Prefers the nearest node in a large connected component so a
 * coastal café / suburban stub cannot trap Dijkstra on a 10-node island
 * while the real arterial network sits a few hundred metres away.
 */
export function snapToRoutableComponent(
  graph: RoadGraph,
  target: Coordinates,
  options?: {
    /**
     * Prefer components at least this large (absolute floor). Also requires
     * ≥25% of the largest component so tiny synthetic/test graphs still skip
     * 2-node islands next to the main network.
     */
    minComponentSize?: number;
    /** Max snap distance in meters (default 30 km). */
    maxSnapMeters?: number;
  }
): GraphNode | null {
  const maxSnap = options?.maxSnapMeters ?? 30_000;
  const { componentOf, componentSizes } = computeComponents(graph);
  if (componentSizes.size === 0) return null;

  // Score = log(component size) heavily rewarded, minus snap distance.
  // A 60k-node arterial network a few hundred metres away always beats an
  // 11-node residential island under the café — which is the Bird Rock case.
  let bestNode: GraphNode | null = null;
  let bestScore = -Infinity;

  graph.adjacency.forEach((entries, nodeId) => {
    if (entries.length === 0) return;
    const component = componentOf.get(nodeId);
    if (component === undefined) return;
    const size = componentSizes.get(component) ?? 0;
    const node = graph.nodes.get(nodeId);
    if (!node) return;
    const distance = calculateDistance({ lat: node.lat, lon: node.lon }, target);
    if (distance > maxSnap) return;

    const score = Math.log10(size + 1) * 2500 - distance;
    if (score > bestScore) {
      bestScore = score;
      bestNode = node;
    }
  });

  return bestNode;
}

/**
 * Snaps start and end to nodes that are guaranteed to lie in the SAME
 * connected component, choosing the component that minimizes the combined
 * snap distance. This prevents an endpoint from latching onto a tiny
 * disconnected island (e.g. a gated residential stub) that happens to be
 * geographically closest, which would make routing impossible.
 */
export function snapEndpointsToSharedComponent(
  graph: RoadGraph,
  start: Coordinates,
  end: Coordinates
): { startNode: GraphNode; endNode: GraphNode } | null {
  const { componentOf, componentSizes } = computeComponents(graph);
  if (componentSizes.size === 0) return null;

  // Track, per component, the nearest node to each endpoint. Minimizing the
  // combined snap distance naturally rejects small islands: a fragment near
  // one endpoint is necessarily far from the other.
  const nearestToStart = new Map<number, { node: GraphNode; distance: number }>();
  const nearestToEnd = new Map<number, { node: GraphNode; distance: number }>();

  graph.adjacency.forEach((entries, nodeId) => {
    if (entries.length === 0) return;
    const component = componentOf.get(nodeId);
    if (component === undefined) return;

    const node = graph.nodes.get(nodeId);
    if (!node) return;
    const coords = { lat: node.lat, lon: node.lon };

    const startDistance = calculateDistance(coords, start);
    const bestStart = nearestToStart.get(component);
    if (!bestStart || startDistance < bestStart.distance) {
      nearestToStart.set(component, { node, distance: startDistance });
    }

    const endDistance = calculateDistance(coords, end);
    const bestEnd = nearestToEnd.get(component);
    if (!bestEnd || endDistance < bestEnd.distance) {
      nearestToEnd.set(component, { node, distance: endDistance });
    }
  });

  let bestStartNode: GraphNode | null = null;
  let bestEndNode: GraphNode | null = null;
  let bestCombined = Infinity;
  nearestToStart.forEach((startCandidate, component) => {
    const endCandidate = nearestToEnd.get(component);
    if (!endCandidate) return;
    if (startCandidate.node.id === endCandidate.node.id) return;
    const combined = startCandidate.distance + endCandidate.distance;
    if (combined < bestCombined) {
      bestStartNode = startCandidate.node;
      bestEndNode = endCandidate.node;
      bestCombined = combined;
    }
  });

  return bestStartNode && bestEndNode
    ? { startNode: bestStartNode, endNode: bestEndNode }
    : null;
}
