/**
 * Auto 2-leg Google Maps URL splitting for long routes that saturate the
 * 9-pin intermediate waypoint cap.
 *
 * Trigger is 100% general (OSM geometry / pin coverage only — never street
 * names or regions). Short corridors that fit cleanly in ≤9 pins stay a
 * single Google Maps link.
 *
 * Kept free of imports from `graphRouteGenerator.ts` to avoid a circular
 * dependency (that module calls into these helpers after pin selection).
 */
import { Coordinates, RouteLegLink, SuggestedWaypoint } from '../../types';
import { buildGoogleMapsDirUrl } from '../googleMapsUrl';
import { kmToMiles } from '../formatRouteCopy';
import { normalizeRoadLabel } from '../roadNameNormalize';
import { calculateDistance } from './geoUtils';
import {
  findFastestPath,
  GraphPath,
  scenicPathAvoidsHighways,
} from './graphRouter';
import { GraphEdge, RoadGraph } from './roadGraph';

/** Google Maps share URLs hard-cap intermediate waypoints. */
export const MAX_GOOGLE_MAPS_WAYPOINTS = 9;

/** Synthetic node id for mid-edge handoffs (not present in raw OSM). */
const SYNTHETIC_MIDPOINT_NODE_ID = -7_700_001;

/** Split when a saturated 9-pin set still leaves this much skipped scenic. */
export const SPLIT_SKIPPED_SCENIC_METERS = 8000;

/** Long-route secondary trigger threshold (meters). */
export const SPLIT_LONG_ROUTE_METERS = 150_000;

/** On long routes: remaining unpinned twisty canyon gap that forces a split. */
export const SPLIT_LONG_ROUTE_TWISTY_GAP_METERS = 22_000;

/** On long routes: remaining skipped scenic stretch that forces a split. */
export const SPLIT_LONG_ROUTE_SKIPPED_SCENIC_METERS = 6000;

/** Prefer a handoff node inside this band of total route distance. */
const MIDPOINT_WINDOW_LO = 0.45;
const MIDPOINT_WINDOW_HI = 0.55;

/** Canyon-class highways for twisty-gap scoring (name-free). */
const CANYON_HIGHWAYS = new Set(['secondary', 'tertiary', 'unclassified']);
const MIN_TWISTY_EDGE = 1.2;

export interface UnpinnedGapStats {
  skippedScenicMeters: number;
  twistyGapMeters: number;
}

export interface GraphPathSplit {
  leg1Path: GraphPath;
  leg2Path: GraphPath;
  midpoint: Coordinates;
  midpointName: string;
  /**
   * Graph to use for per-leg pin selection. Equals the input graph for
   * node-based splits; a shallow-augmented copy when the handoff is mid-edge
   * (synthetic midpoint node + half-edges registered for Dijkstra).
   */
  pinGraph: RoadGraph;
}

/**
 * True when the single-link pin set saturates the Google Maps cap AND a large
 * unpinned scenic / twisty stretch remains.
 */
export function shouldSplitIntoGoogleMapsLegs(
  path: GraphPath,
  graph: RoadGraph,
  waypoints: SuggestedWaypoint[]
): boolean {
  if (waypoints.length < MAX_GOOGLE_MAPS_WAYPOINTS) return false;
  if (path.edges.length === 0 || path.totalLengthMeters <= 0) return false;

  const worst = measureWorstUnpinnedGap(path, graph, waypoints);
  if (!worst) return false;

  if (worst.skippedScenicMeters >= SPLIT_SKIPPED_SCENIC_METERS) return true;

  if (
    path.totalLengthMeters >= SPLIT_LONG_ROUTE_METERS &&
    (worst.twistyGapMeters >= SPLIT_LONG_ROUTE_TWISTY_GAP_METERS ||
      worst.skippedScenicMeters >= SPLIT_LONG_ROUTE_SKIPPED_SCENIC_METERS)
  ) {
    return true;
  }

  return false;
}

/**
 * Measure the worst consecutive start/pin/end interval: fastest-path skipped
 * scenic meters and unpinned high-twist canyon length.
 */
export function measureWorstUnpinnedGap(
  path: GraphPath,
  graph: RoadGraph,
  waypoints: SuggestedWaypoint[]
): UnpinnedGapStats | null {
  const anchors = projectWaypointsAsAnchors(path, waypoints);
  if (anchors.length < 2) return null;

  const avoidHighways = scenicPathAvoidsHighways(path);
  let worst: UnpinnedGapStats = { skippedScenicMeters: 0, twistyGapMeters: 0 };

  for (let i = 0; i < anchors.length - 1; i++) {
    const from = anchors[i];
    const to = anchors[i + 1];
    if (from.nodeIndex >= to.nodeIndex) continue;

    const gap = measureIntervalGap(path, graph, from, to, avoidHighways);
    if (gap.skippedScenicMeters > worst.skippedScenicMeters) {
      worst = { ...worst, skippedScenicMeters: gap.skippedScenicMeters };
    }
    if (gap.twistyGapMeters > worst.twistyGapMeters) {
      worst = { ...worst, twistyGapMeters: gap.twistyGapMeters };
    }
  }

  return worst;
}

/**
 * Slice a GraphPath near 50% distance into Start→Mid and Mid→End legs.
 * Midpoint coordinate is shared so Leg 1 destination === Leg 2 origin.
 *
 * Prefers an existing path node in the 45–55% band on a named corridor; when
 * the path is a single long edge (no intermediate junctions), splits mid-edge
 * with a synthetic handoff node so pin selection still works.
 */
export function splitGraphPathNearMidpoint(
  path: GraphPath,
  graph: RoadGraph
): GraphPathSplit | null {
  if (path.edges.length === 0 || path.totalLengthMeters <= 0) return null;

  if (path.nodeIds.length >= 3) {
    const nodeSplit = tryNodeBasedSplit(path, graph);
    if (nodeSplit) return nodeSplit;
  }

  return splitPathMidEdge(path, graph, path.totalLengthMeters * 0.5);
}

/**
 * Assemble two RouteLegLink objects from already-selected per-leg pins.
 * Leg 1 destination and Leg 2 origin are the identical midpoint coordinate.
 */
export function buildRouteLegLinks(params: {
  leg1Path: GraphPath;
  leg2Path: GraphPath;
  midpoint: Coordinates;
  midpointName: string;
  leg1Waypoints: SuggestedWaypoint[];
  leg2Waypoints: SuggestedWaypoint[];
  originName: string;
  destinationName: string;
}): RouteLegLink[] {
  const {
    leg1Path,
    leg2Path,
    midpoint,
    midpointName,
    leg1Waypoints,
    leg2Waypoints,
    originName,
    destinationName,
  } = params;

  const midCoordStr = formatLatLng(midpoint);
  const leg1Avoid = scenicPathAvoidsHighways(leg1Path);
  const leg2Avoid = scenicPathAvoidsHighways(leg2Path);

  const leg1Pins = leg1Waypoints
    .filter(wp => wp.coordinates)
    .slice(0, MAX_GOOGLE_MAPS_WAYPOINTS);
  const leg2Pins = leg2Waypoints
    .filter(wp => wp.coordinates)
    .slice(0, MAX_GOOGLE_MAPS_WAYPOINTS);

  return [
    {
      legIndex: 1,
      label: 'Leg 1',
      distanceKm: leg1Path.totalLengthMeters / 1000,
      distanceMiles: kmToMiles(leg1Path.totalLengthMeters / 1000),
      midpointName,
      midpoint,
      waypoints: leg1Pins,
      avoidHighways: leg1Avoid,
      googleMapsUrl: buildGoogleMapsDirUrl({
        origin: originName,
        destination: midCoordStr,
        waypoints: leg1Pins.map(wp => ({
          lat: wp.coordinates!.lat,
          lon: wp.coordinates!.lon,
        })),
        travelmode: 'driving',
        avoidHighways: leg1Avoid,
        avoidTolls: true,
      }),
    },
    {
      legIndex: 2,
      label: 'Leg 2',
      distanceKm: leg2Path.totalLengthMeters / 1000,
      distanceMiles: kmToMiles(leg2Path.totalLengthMeters / 1000),
      midpointName,
      midpoint,
      waypoints: leg2Pins,
      avoidHighways: leg2Avoid,
      googleMapsUrl: buildGoogleMapsDirUrl({
        origin: midCoordStr,
        destination: destinationName,
        waypoints: leg2Pins.map(wp => ({
          lat: wp.coordinates!.lat,
          lon: wp.coordinates!.lon,
        })),
        travelmode: 'driving',
        avoidHighways: leg2Avoid,
        avoidTolls: true,
      }),
    },
  ];
}

/** Format a coordinate for Google Maps origin/destination / waypoints. */
export function formatLatLng(coord: Coordinates): string {
  return `${coord.lat},${coord.lon}`;
}

/** Fallback Maps place string when a readable name is unavailable. */
export function mapsPlaceOrCoord(name: string | undefined, coord: Coordinates): string {
  const trimmed = name?.trim();
  if (trimmed) return trimmed;
  return formatLatLng(coord);
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

interface PathAnchor {
  nodeIndex: number;
  nodeId: number;
  distanceAlong: number;
}

function tryNodeBasedSplit(path: GraphPath, graph: RoadGraph): GraphPathSplit | null {
  const splitNodeIndex = pickMidpointSplitNodeIndex(path);
  if (splitNodeIndex <= 0 || splitNodeIndex >= path.nodeIds.length - 1) return null;

  const cum = cumulativeNodeDistances(path);
  const total = cum[cum.length - 1] || path.totalLengthMeters;
  const d = cum[splitNodeIndex];
  // Reject node splits that land far outside the mid band when a mid-edge
  // split would be more accurate (e.g. two long edges with a junction at 10%).
  if (d < total * 0.35 || d > total * 0.65) return null;

  const leg1Path = sliceGraphPath(path, 0, splitNodeIndex);
  const leg2Path = sliceGraphPath(path, splitNodeIndex, path.nodeIds.length - 1);
  if (leg1Path.edges.length === 0 || leg2Path.edges.length === 0) return null;

  const nodeId = path.nodeIds[splitNodeIndex];
  const node = graph.nodes.get(nodeId);
  if (!node) return null;

  return {
    leg1Path,
    leg2Path,
    midpoint: { lat: node.lat, lon: node.lon },
    midpointName: midpointRoadName(path, splitNodeIndex),
    pinGraph: graph,
  };
}

/**
 * Split inside the edge that contains `targetMeters`, synthesizing a midpoint
 * node + two half-edges and registering them on a pin-selection graph copy.
 */
function splitPathMidEdge(
  path: GraphPath,
  graph: RoadGraph,
  targetMeters: number
): GraphPathSplit | null {
  let acc = 0;
  let edgeIndex = 0;
  for (; edgeIndex < path.edges.length; edgeIndex++) {
    const edge = path.edges[edgeIndex];
    if (acc + edge.lengthMeters >= targetMeters || edgeIndex === path.edges.length - 1) {
      break;
    }
    acc += edge.lengthMeters;
  }

  const edge = path.edges[edgeIndex];
  if (!edge || edge.geometry.length < 2) return null;

  const localTarget = Math.min(
    Math.max(targetMeters - acc, edge.lengthMeters * 0.05),
    edge.lengthMeters * 0.95
  );
  const split = splitEdgeAtDistance(edge, localTarget, path.nodeIds[edgeIndex], path.nodeIds[edgeIndex + 1]);
  if (!split) return null;

  const { before, after, midpoint } = split;
  const leg1Edges = [...path.edges.slice(0, edgeIndex), before];
  const leg2Edges = [after, ...path.edges.slice(edgeIndex + 1)];
  const leg1NodeIds = [
    ...path.nodeIds.slice(0, edgeIndex + 1),
    SYNTHETIC_MIDPOINT_NODE_ID,
  ];
  const leg2NodeIds = [
    SYNTHETIC_MIDPOINT_NODE_ID,
    ...path.nodeIds.slice(edgeIndex + 1),
  ];

  const leg1Path = pathFromEdges(leg1Edges, leg1NodeIds);
  const leg2Path = pathFromEdges(leg2Edges, leg2NodeIds);
  if (leg1Path.edges.length === 0 || leg2Path.edges.length === 0) return null;

  const pinGraph = augmentGraphForMidpoint(graph, edge, before, after, midpoint);

  return {
    leg1Path,
    leg2Path,
    midpoint,
    midpointName:
      roadLabelFromTags(edge.tags) || edge.highway || 'midpoint',
    pinGraph,
  };
}

function splitEdgeAtDistance(
  edge: GraphEdge,
  localMeters: number,
  fromNodeId: number,
  toNodeId: number
): { before: GraphEdge; after: GraphEdge; midpoint: Coordinates } | null {
  const oriented =
    edge.from === fromNodeId ? edge.geometry : [...edge.geometry].reverse();
  if (oriented.length < 2) return null;

  let traveled = 0;
  let splitIdx = 1;
  for (let i = 1; i < oriented.length; i++) {
    const seg = calculateDistance(oriented[i - 1], oriented[i]);
    if (traveled + seg >= localMeters || i === oriented.length - 1) {
      const remain = localMeters - traveled;
      const frac = seg > 0 ? Math.min(1, Math.max(0, remain / seg)) : 0;
      const midpoint: Coordinates = {
        lat: oriented[i - 1].lat + (oriented[i].lat - oriented[i - 1].lat) * frac,
        lon: oriented[i - 1].lon + (oriented[i].lon - oriented[i - 1].lon) * frac,
      };
      const beforeGeom = [...oriented.slice(0, i), midpoint];
      const afterGeom = [midpoint, ...oriented.slice(i)];
      const beforeLen = polylineLength(beforeGeom);
      const afterLen = polylineLength(afterGeom);
      const before: GraphEdge = {
        ...edge,
        id: `${edge.id}::leg1`,
        from: fromNodeId,
        to: SYNTHETIC_MIDPOINT_NODE_ID,
        geometry: beforeGeom,
        lengthMeters: beforeLen,
        // Inherit parent twistiness — half-edges share the same corridor character.
        twistiness: edge.twistiness,
      };
      const after: GraphEdge = {
        ...edge,
        id: `${edge.id}::leg2`,
        from: SYNTHETIC_MIDPOINT_NODE_ID,
        to: toNodeId,
        geometry: afterGeom,
        lengthMeters: afterLen,
        twistiness: edge.twistiness,
      };
      return { before, after, midpoint };
    }
    traveled += seg;
    splitIdx = i;
  }
  void splitIdx;
  return null;
}

function polylineLength(geometry: Coordinates[]): number {
  let sum = 0;
  for (let i = 1; i < geometry.length; i++) {
    sum += calculateDistance(geometry[i - 1], geometry[i]);
  }
  return sum;
}

function augmentGraphForMidpoint(
  graph: RoadGraph,
  originalEdge: GraphEdge,
  before: GraphEdge,
  after: GraphEdge,
  midpoint: Coordinates
): RoadGraph {
  const nodes = new Map(graph.nodes);
  const edges = new Map(graph.edges);
  const adjacency = new Map<number, { edgeId: string; neighbor: number }[]>();
  for (const [nodeId, entries] of graph.adjacency) {
    adjacency.set(
      nodeId,
      entries.filter(e => e.edgeId !== originalEdge.id)
    );
  }

  nodes.set(SYNTHETIC_MIDPOINT_NODE_ID, {
    id: SYNTHETIC_MIDPOINT_NODE_ID,
    lat: midpoint.lat,
    lon: midpoint.lon,
  });
  edges.delete(originalEdge.id);
  edges.set(before.id, before);
  edges.set(after.id, after);

  const addAdj = (from: number, to: number, edgeId: string) => {
    if (!adjacency.has(from)) adjacency.set(from, []);
    adjacency.get(from)!.push({ edgeId, neighbor: to });
  };
  addAdj(before.from, before.to, before.id);
  addAdj(before.to, before.from, before.id);
  addAdj(after.from, after.to, after.id);
  addAdj(after.to, after.from, after.id);

  return { nodes, edges, adjacency };
}

function sliceGraphPath(
  path: GraphPath,
  fromNodeIndex: number,
  toNodeIndex: number
): GraphPath {
  const edges = path.edges.slice(fromNodeIndex, toNodeIndex);
  const nodeIds = path.nodeIds.slice(fromNodeIndex, toNodeIndex + 1);
  return pathFromEdges(edges, nodeIds);
}

function pathFromEdges(edges: GraphEdge[], nodeIds: number[]): GraphPath {
  let totalLengthMeters = 0;
  let twistSum = 0;
  for (const edge of edges) {
    totalLengthMeters += edge.lengthMeters;
    twistSum += edge.twistiness * edge.lengthMeters;
  }
  return {
    edges,
    nodeIds,
    totalLengthMeters,
    averageTwistiness: totalLengthMeters > 0 ? twistSum / totalLengthMeters : 0,
  };
}

function pickMidpointSplitNodeIndex(path: GraphPath): number {
  const cum = cumulativeNodeDistances(path);
  const total = cum[cum.length - 1] || path.totalLengthMeters;
  const target = total * 0.5;
  const lo = total * MIDPOINT_WINDOW_LO;
  const hi = total * MIDPOINT_WINDOW_HI;

  let bestIdx = Math.max(1, Math.min(path.nodeIds.length - 2, Math.floor(path.nodeIds.length / 2)));
  let bestScore = Number.POSITIVE_INFINITY;

  for (let i = 1; i < path.nodeIds.length - 1; i++) {
    const d = cum[i];
    const inWindow = d >= lo && d <= hi;
    const named = nodeTouchesNamedRoad(path, i) ? 0 : 1;
    // Prefer long incident edges (mid-corridor) over short junction stubs.
    const incidentLen = Math.max(
      path.edges[i - 1]?.lengthMeters ?? 0,
      path.edges[i]?.lengthMeters ?? 0
    );
    const shortEdgePenalty = incidentLen < 400 ? 1e7 : 0;
    const score =
      (inWindow ? 0 : 1e12) + named * 1e9 + shortEdgePenalty + Math.abs(d - target);
    if (score < bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

function midpointRoadName(path: GraphPath, splitNodeIndex: number): string {
  const before = path.edges[splitNodeIndex - 1];
  const after = path.edges[splitNodeIndex];
  return (
    roadLabelFromTags(before?.tags) ||
    roadLabelFromTags(after?.tags) ||
    before?.highway ||
    after?.highway ||
    'midpoint'
  );
}

function roadLabelFromTags(tags: Record<string, unknown> | undefined): string | null {
  if (!tags) return null;
  const name = typeof tags.name === 'string' ? tags.name.trim() : '';
  const ref = typeof tags.ref === 'string' ? tags.ref.trim() : '';
  if (name.length > 40 && ref) return normalizeRoadLabel(ref);
  if (name) return normalizeRoadLabel(name);
  if (ref) return normalizeRoadLabel(ref);
  return null;
}

function nodeTouchesNamedRoad(path: GraphPath, nodeIndex: number): boolean {
  const before = path.edges[nodeIndex - 1];
  const after = path.edges[nodeIndex];
  return Boolean(roadLabelFromTags(before?.tags) || roadLabelFromTags(after?.tags));
}

function cumulativeNodeDistances(path: GraphPath): number[] {
  const cum = [0];
  for (let i = 0; i < path.edges.length; i++) {
    cum.push(cum[i] + path.edges[i].lengthMeters);
  }
  return cum;
}

function projectWaypointsAsAnchors(
  path: GraphPath,
  waypoints: SuggestedWaypoint[]
): PathAnchor[] {
  const samples = samplePathVertices(path);
  if (samples.length < 2) return [];

  const anchors: PathAnchor[] = [
    {
      nodeIndex: 0,
      nodeId: path.nodeIds[0],
      distanceAlong: 0,
    },
  ];

  const placed = waypoints
    .filter(wp => wp.coordinates)
    .map(wp => {
      let best = samples[0];
      let bestDist = Number.POSITIVE_INFINITY;
      for (const sample of samples) {
        const d = calculateDistance(wp.coordinates!, sample.point);
        if (d < bestDist) {
          bestDist = d;
          best = sample;
        }
      }
      const nodeIndex = Math.min(best.edgeIndex + 1, path.nodeIds.length - 1);
      return {
        nodeIndex,
        nodeId: path.nodeIds[nodeIndex],
        distanceAlong: best.distanceAlong,
      } satisfies PathAnchor;
    })
    .sort((a, b) => a.distanceAlong - b.distanceAlong);

  for (const pin of placed) {
    const last = anchors[anchors.length - 1];
    if (pin.nodeIndex <= last.nodeIndex) continue;
    anchors.push(pin);
  }

  const endNodeId = path.nodeIds[path.nodeIds.length - 1];
  const last = anchors[anchors.length - 1];
  if (last.nodeId !== endNodeId) {
    anchors.push({
      nodeIndex: path.nodeIds.length - 1,
      nodeId: endNodeId,
      distanceAlong: samples[samples.length - 1].distanceAlong,
    });
  }

  return anchors;
}

function samplePathVertices(
  path: GraphPath
): { point: Coordinates; edgeIndex: number; distanceAlong: number }[] {
  const samples: { point: Coordinates; edgeIndex: number; distanceAlong: number }[] = [];
  let distanceAlong = 0;

  path.edges.forEach((edge, edgeIndex) => {
    const entryNode = path.nodeIds[edgeIndex];
    const oriented =
      edge.from === entryNode ? edge.geometry : [...edge.geometry].reverse();
    const points = edgeIndex === 0 ? oriented : oriented.slice(1);
    for (let i = 0; i < points.length; i++) {
      const point = points[i];
      if (samples.length > 0) {
        const prev = samples[samples.length - 1].point;
        distanceAlong += calculateDistance(prev, point);
      }
      samples.push({ point, edgeIndex, distanceAlong });
    }
  });

  return samples;
}

function measureIntervalGap(
  path: GraphPath,
  graph: RoadGraph,
  from: PathAnchor,
  to: PathAnchor,
  avoidHighways: boolean
): UnpinnedGapStats {
  let skippedScenicMeters = 0;
  let twistyGapMeters = 0;

  const fastest = findFastestPath(graph, from.nodeId, to.nodeId, { avoidHighways });
  const fastestIds = new Set(fastest?.edges.map(e => e.id) ?? []);

  for (let edgeIndex = from.nodeIndex; edgeIndex < to.nodeIndex; edgeIndex++) {
    const edge = path.edges[edgeIndex];
    if (!edge) continue;
    if (!fastestIds.has(edge.id)) {
      skippedScenicMeters += edge.lengthMeters;
    }
    if (CANYON_HIGHWAYS.has(edge.highway) && edge.twistiness >= MIN_TWISTY_EDGE) {
      twistyGapMeters += edge.lengthMeters;
    }
  }

  return { skippedScenicMeters, twistyGapMeters };
}
