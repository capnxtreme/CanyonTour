import { Coordinates, RouteOption, SuggestedWaypoint } from '../../types';
import { buildRoadGraph, snapEndpointsToSharedComponent, RoadGraph, GraphEdge } from './roadGraph';
import {
  findBestPath,
  findFastestPath,
  pathOverlapFraction,
  parseMaxSpeedMph,
  DEFAULT_SPEED_KMH,
  GraphPath,
  ROUTE_PROFILES,
  RouteProfile,
} from './graphRouter';
import { calculateDistance, getStrategicRoutingDescription } from './geoUtils';
import { getDirections, DirectionsOptions } from '../../services/googleMapsService';
import { analyzeRouteForOutAndBack, calculateRouteContinuity } from './routeAnalysis';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from './scenicSpur';

/**
 * Graph-based route generation:
 *
 * 1. Build a topology road graph from raw Overpass data (shared node IDs).
 * 2. For each profile, run a cost-based shortest path where scenic roads
 *    are cheap and boring roads are expensive.
 * 3. Emit Google Maps pin waypoints via iterative fastest-path divergence
 *    anchoring — only pin where a travel-time shortest path would skip our
 *    scenic corridor (up to 9 intermediates).
 * 4. Fetch real directions per option and rank the results.
 */

/** Google Maps share URLs reliably accept at most 9 intermediate waypoints. */
const MAX_WAYPOINTS = 9;
/** Don't pin within this distance of start/end; Google handles the approach. */
const ENDPOINT_CLEARANCE_METERS = 1500;
/** Minimum spacing between pins so Google doesn't collapse neighboring stops. */
const MIN_PIN_SEPARATION_METERS = 1600;
/**
 * Stop adding divergence pins once the largest remaining skipped scenic stretch
 * is below this twistiness-weighted length (meters * (1 + twistiness)).
 * Kept tight so long canyons (Lyons) keep getting anchors up to the 9-pin budget.
 */
const SKIP_TOLERANCE_WEIGHTED_METERS = 400;
/**
 * Along long canyon-class runs, place an extra coverage pin at least this often
 * even when our travel-time model thinks Google would already stay on-route
 * (Google's avoid=highways still uses primary arterials our model may not).
 */
const CANYON_COVERAGE_SPACING_METERS = 5500;
/** Snap-to-graph sanity limit: beyond this the OSM data doesn't cover the trip. */
const MAX_SNAP_DISTANCE_METERS = 30000;
/** Alternatives sharing more than this fraction of an existing route are dropped. */
const MAX_OVERLAP_FRACTION = 0.7;
/** Profile results sharing more than this of an existing path are treated as duplicates. */
const PROFILE_DEDUP_OVERLAP = 0.9;

export async function generateScenicRouteOptions(
  osmData: { elements: any[] },
  start: Coordinates,
  end: Coordinates,
  directionsOptions: DirectionsOptions = {}
): Promise<RouteOption[]> {
  const graph = buildRoadGraph(osmData);
  if (graph.edges.size === 0) {
    console.warn('Road graph is empty — no suitable roads in the area.');
    return [];
  }

  const snapped = snapEndpointsToSharedComponent(graph, start, end);
  if (!snapped) {
    console.warn('Could not snap start/end to a connected road network.');
    return [];
  }
  const { startNode, endNode } = snapped;
  const startSnapDistance = calculateDistance(start, { lat: startNode.lat, lon: startNode.lon });
  const endSnapDistance = calculateDistance(end, { lat: endNode.lat, lon: endNode.lon });
  if (startSnapDistance > MAX_SNAP_DISTANCE_METERS || endSnapDistance > MAX_SNAP_DISTANCE_METERS) {
    console.warn('Start or end is too far from any suitable road in the fetched area.');
    return [];
  }

  const paths: { profile: RouteProfile; path: GraphPath; nameSuffix?: string }[] = [];

  // Scenic profiles: if the destination sits on a long twisty spur (Wynola-
  // class), approach via the spur's far/primary junction so local cross-
  // streets can't cut the corridor short.
  const destinationSpur =
    findDestinationScenicSpur(graph, endNode);

  for (const profile of ROUTE_PROFILES) {
    const isDirect = profile.name === 'Most Direct';
    let path = !isDirect
      ? findScenicPathWithCorridorCompletion(
          graph,
          startNode.id,
          endNode.id,
          profile,
          destinationSpur
        )
      : null;
    if (!path) {
      path = findBestPath(graph, startNode.id, endNode.id, profile);
    }
    if (!path) continue;
    // Always keep Most Direct as a length baseline, even when it shares most
    // of its edges with a scenic profile (common on single-corridor trips).
    const isDuplicate =
      !isDirect &&
      paths.some(existing => pathOverlapFraction(path!, existing.path) > PROFILE_DEDUP_OVERLAP);
    if (!isDuplicate) {
      paths.push({ profile, path });
    }
  }

  if (paths.length === 0) {
    console.warn('No path found between start and end in the road graph.');
    return [];
  }

  // Generate meaningfully different scenic alternatives by escalating edge
  // penalties on already-chosen corridors and re-routing. Produces up to two
  // alternatives so the options panel isn't a single card when the corridor
  // has parallel scenic roads.
  const scenicBase = paths.find(p => p.profile.name === 'Twisty Explorer') ?? paths[0];
  const usedEdgeIds = new Set(paths.flatMap(p => p.path.edges.map(edge => edge.id)));
  const penaltyLevels = [2.5, 4.5];
  let alternativeCount = 0;

  for (const penalty of penaltyLevels) {
    const penalties = new Map<string, number>();
    usedEdgeIds.forEach(id => penalties.set(id, penalty));
    // Keep destination-spur approach so alternatives don't regress to local
    // cross-street shortcuts into the end corridor.
    let alternativePath = findScenicPathWithCorridorCompletion(
      graph,
      startNode.id,
      endNode.id,
      scenicBase.profile,
      destinationSpur
    );
    // Re-apply edge penalties on a plain re-route when corridor completion
    // can't diversify away from already-used corridors.
    if (!alternativePath || pathOverlapFraction(alternativePath, scenicBase.path) > MAX_OVERLAP_FRACTION) {
      alternativePath = findBestPath(
        graph,
        startNode.id,
        endNode.id,
        scenicBase.profile,
        penalties
      );
    }
    if (
      alternativePath &&
      paths.every(existing => pathOverlapFraction(alternativePath!, existing.path) < MAX_OVERLAP_FRACTION)
    ) {
      alternativeCount += 1;
      const suffix = alternativeCount === 1 ? ' (Alternative)' : ` (Alternative ${alternativeCount})`;
      paths.push({ profile: scenicBase.profile, path: alternativePath, nameSuffix: suffix });
      alternativePath.edges.forEach(edge => usedEdgeIds.add(edge.id));
    }
  }

  const options: RouteOption[] = [];
  for (const { profile, path, nameSuffix } of paths) {
    const waypoints = pathToWaypoints(path, profile, graph);
    const waypointCoords = waypoints.map(wp => wp.coordinates!);
    const directions = await getDirections(start, end, waypointCoords, directionsOptions);

    const option: RouteOption = {
      name: `${profile.name}${nameSuffix ?? ''}`,
      strategy: profile.name,
      description:
        `${profile.description} ${(path.totalLengthMeters / 1000).toFixed(0)} km of selected roads, ` +
        `average twistiness ${path.averageTwistiness.toFixed(1)}.`,
      waypoints,
      totalTwistiness: path.averageTwistiness,
      pathGeometry: pathToPolyline(path).map(({ point }) => point),
    };

    if (directions) {
      option.directions = directions;
      option.routeAnalysis = analyzeRouteForOutAndBack(directions);
      option.continuityScore = calculateRouteContinuity(directions);
      option.distance = directions.routes[0].legs.reduce((sum, leg) => sum + (leg.distance?.value || 0), 0) / 1000;
      option.duration = directions.routes[0].legs.reduce((sum, leg) => sum + (leg.duration?.value || 0), 0) / 60;
    } else {
      // Keyless / offline mode: Google Directions is unavailable, but the
      // graph path itself gives solid estimates and the share URL + QR code
      // (the app's real output) don't need the Directions API at all.
      console.warn(`Could not fetch directions for ${profile.name}; using graph path estimates.`);
      option.distance = path.totalLengthMeters / 1000;
      option.duration = estimatePathDurationMinutes(path);
    }

    options.push(option);
  }

  // Rank scenic quality first; keep "Most Direct" available as a baseline.
  options.sort((a, b) => rankRoute(b) - rankRoute(a));
  return options;
}

function rankRoute(option: RouteOption): number {
  const twistiness = option.totalTwistiness || 0;
  const continuity = option.continuityScore || 0.5;
  return twistiness * 3 + continuity * 10;
}

/** Estimates driving time along a graph path from edge speed limits / road class. */
export function estimatePathDurationMinutes(path: GraphPath): number {
  let minutes = 0;
  for (const edge of path.edges) {
    const taggedMph = parseMaxSpeedMph(edge.tags.maxspeed);
    const speedKmh = taggedMph !== null
      ? taggedMph * 1.60934
      : DEFAULT_SPEED_KMH[edge.highway] ?? 55;
    minutes += (edge.lengthMeters / 1000 / speedKmh) * 60;
  }
  return minutes;
}

/**
 * Builds the oriented polyline of a path, honoring edge direction, and keeps
 * a reference to the edge that produced each polyline point.
 */
export function pathToPolyline(path: GraphPath): { point: Coordinates; edgeIndex: number }[] {
  const polyline: { point: Coordinates; edgeIndex: number }[] = [];

  path.edges.forEach((edge, edgeIndex) => {
    const entryNode = path.nodeIds[edgeIndex];
    const oriented = edge.from === entryNode ? edge.geometry : [...edge.geometry].reverse();
    // Skip the first point of subsequent edges (same as previous edge's last point).
    const points = edgeIndex === 0 ? oriented : oriented.slice(1);
    points.forEach(point => polyline.push({ point, edgeIndex }));
  });

  return polyline;
}

interface DivergencePin {
  /** Index into path.edges for the edge we pinned mid-segment. */
  edgeIndex: number;
  /** Distance along the scenic polyline. */
  distanceAlong: number;
  polylineIndex: number;
  /** Scenic-path node used as the Dijkstra anchor for this pin. */
  anchorNodeId: number;
}

interface SkippedStretch {
  edgeIndices: number[];
  weightedLength: number;
  rawLength: number;
}

/**
 * Places Google Maps waypoints only where a travel-time ("fastest") path on
 * the OSM graph would diverge from our scenic route.
 *
 * Algorithm:
 * 1. Start with [origin, destination] (0 intermediate pins).
 * 2. For each consecutive pin pair, compare fastest(A→B) vs the scenic subpath.
 * 3. Find the largest skipped scenic stretch (twisty-weighted length).
 * 4. Drop one mid-segment pin on that stretch (away from junctions).
 * 5. Repeat until the fastest stitch follows the scenic route (within
 *    tolerance) or we hit the 9-waypoint cap.
 */
export function pathToWaypoints(
  path: GraphPath,
  profile: RouteProfile,
  graph: RoadGraph
): SuggestedWaypoint[] {
  if (path.edges.length === 0 || path.nodeIds.length < 2) return [];

  const polyline = pathToPolyline(path);
  if (polyline.length < 2) return [];

  const cumulative: number[] = [0];
  for (let i = 1; i < polyline.length; i++) {
    cumulative.push(
      cumulative[i - 1] + calculateDistance(polyline[i - 1].point, polyline[i].point)
    );
  }
  const totalLength = cumulative[cumulative.length - 1];
  if (totalLength === 0) return [];

  // Scenic share links use avoid=highways; Most Direct does not.
  const avoidHighways = profile.name !== 'Most Direct';

  const edgeRanges = buildEdgeDistanceRanges(path, polyline, cumulative);
  const pins: DivergencePin[] = [];

  while (pins.length < MAX_WAYPOINTS) {
    const stretch = findLargestSkippedStretch(path, graph, pins, avoidHighways);
    if (!stretch || stretch.weightedLength < SKIP_TOLERANCE_WEIGHTED_METERS) {
      break;
    }

    const pin = placePinOnStretch(path, polyline, cumulative, edgeRanges, stretch, pins, totalLength);
    if (!pin) break;
    pins.push(pin);
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
  }

  // Coverage pass: when divergence already proved Google would leave the
  // corridor, keep anchoring long canyon runs up to the 9-pin budget so a
  // primary arterial can't peel off between sparse mid-canyon pins.
  if (pins.length > 0) {
    ensureCanyonCoveragePins(path, polyline, cumulative, edgeRanges, pins, totalLength);
  }

  return pins.map((pin, i) => {
    const edge = path.edges[pin.edgeIndex];
    const point = polyline[pin.polylineIndex].point;
    const roadName =
      typeof edge.tags.name === 'string' && edge.tags.name.length > 0
        ? edge.tags.name
        : `${edge.highway} road`;

    return {
      id: `graph-${profile.name}-${i + 1}`,
      location: roadName,
      description: getStrategicRoutingDescription(edge.tags),
      checked: true,
      type: 'strategic_routing',
      coordinates: { lat: point.lat, lon: point.lon },
      roadType: edge.highway,
      twistiness: edge.twistiness,
      strategicValue: stretchScore(edge),
      tags: edge.tags,
    };
  });
}

function stretchScore(edge: GraphEdge): number {
  return edge.lengthMeters * (1 + edge.twistiness);
}

/** Canyon-class roads we must force Google onto (not freeways / arterials). */
function isCanyonClass(edge: GraphEdge): boolean {
  return edge.highway === 'secondary' || edge.highway === 'tertiary' || edge.highway === 'unclassified';
}

/**
 * Among all consecutive anchor pairs, find the biggest high-value scenic
 * stretch that the travel-time path skips. When the whole scenic path is
 * skipped (typical once motorways are in the fastest graph), we score
 * canyon-class sub-runs (secondary/tertiary/unclassified) so the pin lands
 * mid-Lyons rather than mid-route on CA-79.
 */
function findLargestSkippedStretch(
  path: GraphPath,
  graph: RoadGraph,
  pins: DivergencePin[],
  avoidHighways: boolean
): SkippedStretch | null {
  const anchors = buildAnchors(path, pins);
  const alreadyPinned = new Set(pins.map(p => p.edgeIndex));
  let best: SkippedStretch | null = null;

  for (let i = 0; i < anchors.length - 1; i++) {
    const from = anchors[i];
    const to = anchors[i + 1];
    if (from.nodeIndex >= to.nodeIndex) continue;

    const scenicEdgeIndices: number[] = [];
    for (let edgeIndex = from.nodeIndex; edgeIndex < to.nodeIndex; edgeIndex++) {
      // Pins already force Google through these edges — don't re-count them.
      if (!alreadyPinned.has(edgeIndex)) scenicEdgeIndices.push(edgeIndex);
    }
    if (scenicEdgeIndices.length === 0) continue;

    // With avoid=highways, divergence only fights non-freeway shortcuts
    // (CA-94 / CA-78 skipping Lyons or Wynola) — not I-8.
    const fastest = findFastestPath(graph, from.nodeId, to.nodeId, { avoidHighways });
    if (!fastest) continue;

    const fastestIds = new Set(fastest.edges.map(e => e.id));
    const skipped = scenicEdgeIndices.filter(idx => !fastestIds.has(path.edges[idx].id));
    if (skipped.length === 0) continue;

    // Prefer contiguous canyon-class sub-runs inside the skipped set.
    for (const run of contiguousRuns(skipped)) {
      const canyonRun = run.filter(idx => isCanyonClass(path.edges[idx]));
      const candidateIndices = canyonRun.length > 0 ? extractMaximalSubRun(canyonRun) : run;
      const candidate = scoreStretch(path, candidateIndices);
      if (!best || candidate.weightedLength > best.weightedLength) {
        best = candidate;
      }
    }
  }

  return best;
}

/** Split a sorted list of edge indices into maximal contiguous runs. */
function contiguousRuns(indices: number[]): number[][] {
  if (indices.length === 0) return [];
  const sorted = [...indices].sort((a, b) => a - b);
  const runs: number[][] = [[sorted[0]]];
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] === sorted[i - 1] + 1) runs[runs.length - 1].push(sorted[i]);
    else runs.push([sorted[i]]);
  }
  return runs;
}

/** Longest contiguous sub-run (by count) within an already-filtered index list. */
function extractMaximalSubRun(indices: number[]): number[] {
  const runs = contiguousRuns(indices);
  return runs.reduce((best, run) => (run.length > best.length ? run : best), runs[0] ?? []);
}

function scoreStretch(path: GraphPath, edgeIndices: number[]): SkippedStretch {
  let rawLength = 0;
  let weightedLength = 0;
  for (const idx of edgeIndices) {
    const edge = path.edges[idx];
    rawLength += edge.lengthMeters;
    // Boost secondary so a Lyons Valley run beats a shorter tertiary spur.
    const classBoost = edge.highway === 'secondary' ? 1.4 : edge.highway === 'tertiary' ? 1.1 : 1;
    weightedLength += stretchScore(edge) * classBoost;
  }
  return { edgeIndices, weightedLength, rawLength };
}

interface PathAnchor {
  /** Index into path.nodeIds / path.edges boundary. */
  nodeIndex: number;
  nodeId: number;
  distanceAlong: number;
}

/**
 * Place additional mid-edge pins along long canyon-class runs so Google stays
 * glued to the corridor even when our avoid=highways travel-time model already
 * agrees with the scenic path (and divergence therefore stops early).
 */
function ensureCanyonCoveragePins(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number
): void {
  const canyonRuns: number[][] = [];
  let current: number[] = [];
  path.edges.forEach((edge, index) => {
    if (isCanyonClass(edge)) {
      current.push(index);
    } else if (current.length > 0) {
      canyonRuns.push(current);
      current = [];
    }
  });
  if (current.length > 0) canyonRuns.push(current);

  for (const run of canyonRuns) {
    if (pins.length >= MAX_WAYPOINTS) break;
    const runStart = edgeRanges[run[0]]?.startDistance ?? 0;
    const runEnd = edgeRanges[run[run.length - 1]]?.endDistance ?? 0;
    const runLength = runEnd - runStart;
    if (runLength < CANYON_COVERAGE_SPACING_METERS) continue;

    // Target distances along the polyline at even spacing inside the run,
    // staying clear of endpoints so we don't fight junction ambiguity.
    const targets: number[] = [];
    for (
      let d = runStart + CANYON_COVERAGE_SPACING_METERS / 2;
      d < runEnd - CANYON_COVERAGE_SPACING_METERS / 4;
      d += CANYON_COVERAGE_SPACING_METERS
    ) {
      targets.push(d);
    }

    for (const targetDistance of targets) {
      if (pins.length >= MAX_WAYPOINTS) break;
      if (
        targetDistance < ENDPOINT_CLEARANCE_METERS ||
        totalLength - targetDistance < ENDPOINT_CLEARANCE_METERS
      ) {
        continue;
      }
      if (pins.some(p => Math.abs(p.distanceAlong - targetDistance) < MIN_PIN_SEPARATION_METERS)) {
        continue;
      }

      // Map target distance onto a run edge.
      let edgeIndex = run[0];
      for (const idx of run) {
        const range = edgeRanges[idx];
        if (range && targetDistance >= range.startDistance && targetDistance <= range.endDistance) {
          edgeIndex = idx;
          break;
        }
      }
      const pin = placePinAtDistance(
        path,
        polyline,
        cumulative,
        edgeRanges,
        edgeIndex,
        targetDistance,
        pins,
        totalLength
      );
      if (pin && !isDuplicatePin(pin, pins, polyline)) {
        pins.push(pin);
        pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
      }
    }
  }
}

function isDuplicatePin(
  candidate: DivergencePin,
  existing: DivergencePin[],
  polyline: { point: Coordinates; edgeIndex: number }[]
): boolean {
  const point = polyline[candidate.polylineIndex]?.point;
  if (!point) return false;
  return existing.some(p => {
    if (Math.abs(p.distanceAlong - candidate.distanceAlong) < MIN_PIN_SEPARATION_METERS) {
      return true;
    }
    const other = polyline[p.polylineIndex]?.point;
    if (!other) return false;
    return calculateDistance(point, other) < MIN_PIN_SEPARATION_METERS * 0.5;
  });
}

function placePinAtDistance(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  edgeIndex: number,
  targetDistance: number,
  existing: DivergencePin[],
  totalLength: number
): DivergencePin | null {
  if (
    targetDistance < ENDPOINT_CLEARANCE_METERS ||
    totalLength - targetDistance < ENDPOINT_CLEARANCE_METERS
  ) {
    return null;
  }
  if (existing.some(p => Math.abs(p.distanceAlong - targetDistance) < MIN_PIN_SEPARATION_METERS)) {
    return null;
  }

  const range = edgeRanges[edgeIndex];
  if (!range || range.startIndex < 0) return null;
  const clamped = Math.min(Math.max(targetDistance, range.startDistance), range.endDistance);
  const interiorIndex = pickInteriorVertex(polyline, cumulative, range, clamped);
  if (interiorIndex === null) return null;

  const entryNode = path.nodeIds[edgeIndex];
  const exitNode = path.nodeIds[edgeIndex + 1];
  const edge = path.edges[edgeIndex];
  const anchorNodeId = edge.from === entryNode || edge.to === exitNode ? exitNode : entryNode;

  return {
    edgeIndex,
    distanceAlong: cumulative[interiorIndex],
    polylineIndex: interiorIndex,
    anchorNodeId,
  };
}

function buildAnchors(path: GraphPath, pins: DivergencePin[]): PathAnchor[] {
  const start: PathAnchor = {
    nodeIndex: 0,
    nodeId: path.nodeIds[0],
    distanceAlong: 0,
  };
  const end: PathAnchor = {
    nodeIndex: path.edges.length,
    nodeId: path.nodeIds[path.nodeIds.length - 1],
    distanceAlong: Infinity,
  };

  const pinAnchors: PathAnchor[] = pins.map(pin => ({
    nodeIndex: pin.edgeIndex + 1, // node at the end of the pinned edge
    nodeId: pin.anchorNodeId,
    distanceAlong: pin.distanceAlong,
  }));

  return [start, ...pinAnchors.sort((a, b) => a.distanceAlong - b.distanceAlong), end];
}

function placePinOnStretch(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  stretch: SkippedStretch,
  existing: DivergencePin[],
  totalLength: number
): DivergencePin | null {
  // Pin at the geographic midpoint of the whole skipped stretch (not the
  // single highest-scoring edge). The old max-edge heuristic parked the
  // Lyons pin on the far east stub so Google could reach it via I-8/CA-94
  // without driving Lyons at all.
  const firstRange = edgeRanges[stretch.edgeIndices[0]];
  const lastRange = edgeRanges[stretch.edgeIndices[stretch.edgeIndices.length - 1]];
  if (!firstRange || !lastRange || firstRange.startIndex < 0 || lastRange.endIndex < 0) {
    return null;
  }

  const stretchMidDistance = (firstRange.startDistance + lastRange.endDistance) / 2;
  if (
    stretchMidDistance < ENDPOINT_CLEARANCE_METERS ||
    totalLength - stretchMidDistance < ENDPOINT_CLEARANCE_METERS
  ) {
    return null;
  }
  if (existing.some(p => Math.abs(p.distanceAlong - stretchMidDistance) < MIN_PIN_SEPARATION_METERS)) {
    return null;
  }

  // Find which stretch edge contains the midpoint; fall back across neighbors.
  let targetEdgeIndex = stretch.edgeIndices[0];
  for (const edgeIndex of stretch.edgeIndices) {
    const range = edgeRanges[edgeIndex];
    if (range && stretchMidDistance >= range.startDistance && stretchMidDistance <= range.endDistance) {
      targetEdgeIndex = edgeIndex;
      break;
    }
  }

  const tryEdge = (edgeIndex: number): DivergencePin | null => {
    const range = edgeRanges[edgeIndex];
    if (!range || range.startIndex < 0) return null;
    const targetDistance = Math.min(
      Math.max(stretchMidDistance, range.startDistance),
      range.endDistance
    );
    const interiorIndex = pickInteriorVertex(polyline, cumulative, range, targetDistance);
    if (interiorIndex === null) return null;

    const entryNode = path.nodeIds[edgeIndex];
    const exitNode = path.nodeIds[edgeIndex + 1];
    const edge = path.edges[edgeIndex];
    const anchorNodeId = edge.from === entryNode || edge.to === exitNode ? exitNode : entryNode;

    return {
      edgeIndex,
      distanceAlong: cumulative[interiorIndex],
      polylineIndex: interiorIndex,
      anchorNodeId,
    };
  };

  const ordered = [
    targetEdgeIndex,
    ...stretch.edgeIndices.filter(i => i !== targetEdgeIndex),
  ];
  for (const edgeIndex of ordered) {
    const pin = tryEdge(edgeIndex);
    if (pin) return pin;
  }
  return null;
}

interface EdgeDistanceRange {
  startDistance: number;
  endDistance: number;
  startIndex: number;
  endIndex: number;
}

function buildEdgeDistanceRanges(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[]
): EdgeDistanceRange[] {
  const ranges: EdgeDistanceRange[] = path.edges.map(() => ({
    startDistance: Infinity,
    endDistance: -Infinity,
    startIndex: -1,
    endIndex: -1,
  }));

  polyline.forEach((vertex, index) => {
    const range = ranges[vertex.edgeIndex];
    if (range.startIndex === -1) {
      range.startIndex = index;
      range.startDistance = cumulative[index];
    }
    range.endIndex = index;
    range.endDistance = cumulative[index];
  });

  return ranges;
}

/** Prefer an interior geometry vertex so the pin is not on an ambiguous junction. */
function pickInteriorVertex(
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  range: EdgeDistanceRange,
  targetDistance: number
): number | null {
  if (range.startIndex < 0 || range.endIndex < 0) return null;

  const span = range.endIndex - range.startIndex;
  if (span <= 1) {
    // Degenerate / two-point edge: only endpoints exist; skip to avoid junctions.
    return null;
  }

  let bestIndex = range.startIndex + 1;
  let bestDelta = Infinity;
  for (let i = range.startIndex + 1; i < range.endIndex; i++) {
    const delta = Math.abs(cumulative[i] - targetDistance);
    if (delta < bestDelta) {
      bestDelta = delta;
      bestIndex = i;
    }
  }
  if (bestIndex === range.startIndex || bestIndex === range.endIndex) return null;
  void polyline;
  return bestIndex;
}

export type { RoadGraph };
