import { Coordinates, RouteOption, SuggestedWaypoint } from '../../types';
import { buildRoadGraph, snapEndpointsToSharedComponent, RoadGraph } from './roadGraph';
import { findBestPath, pathOverlapFraction, parseMaxSpeedMph, GraphPath, ROUTE_PROFILES, RouteProfile } from './graphRouter';
import { calculateDistance, getStrategicRoutingDescription } from './geoUtils';
import { getDirections, DirectionsOptions } from '../../services/googleMapsService';
import { analyzeRouteForOutAndBack, calculateRouteContinuity } from './routeAnalysis';

/**
 * Graph-based route generation:
 *
 * 1. Build a topology road graph from raw Overpass data (shared node IDs).
 * 2. For each profile, run a cost-based shortest path where scenic roads
 *    are cheap and boring roads are expensive.
 * 3. Emit strategic pin waypoints along the chosen path so Google Maps is
 *    forced onto the twisty canyon roads (not back onto I-8 / CA-94 / CA-78).
 * 4. Fetch real directions per option and rank the results.
 */

/** Google Maps share URLs reliably accept at most 9 intermediate waypoints. */
const MAX_WAYPOINTS = 9;
/** Don't pin within this distance of start/end; Google handles the approach. */
const ENDPOINT_CLEARANCE_METERS = 1500;
/** Minimum spacing between pins so Google doesn't collapse neighboring stops. */
const MIN_PIN_SEPARATION_METERS = 2500;
/** Snap-to-graph sanity limit: beyond this the OSM data doesn't cover the trip. */
const MAX_SNAP_DISTANCE_METERS = 30000;
/** Alternatives sharing more than this fraction of an existing route are dropped. */
const MAX_OVERLAP_FRACTION = 0.7;
/** Profile results sharing more than this of an existing path are treated as duplicates. */
const PROFILE_DEDUP_OVERLAP = 0.9;

/** Highway-class bonus for Google Maps pin value (not used in Dijkstra costs). */
const PIN_HIGHWAY_BONUS: Record<string, number> = {
  secondary: 1.6,
  tertiary: 1.4,
  unclassified: 1.2,
  primary: 0.15,
  residential: -0.4,
};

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

  for (const profile of ROUTE_PROFILES) {
    const path = findBestPath(graph, startNode.id, endNode.id, profile);
    if (!path) continue;
    // Always keep Most Direct as a length baseline, even when it shares most
    // of its edges with a scenic profile (common on single-corridor trips).
    const isDirect = profile.name === 'Most Direct';
    const isDuplicate =
      !isDirect &&
      paths.some(existing => pathOverlapFraction(path, existing.path) > PROFILE_DEDUP_OVERLAP);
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
    const alternativePath = findBestPath(graph, startNode.id, endNode.id, scenicBase.profile, penalties);
    if (
      alternativePath &&
      paths.every(existing => pathOverlapFraction(alternativePath, existing.path) < MAX_OVERLAP_FRACTION)
    ) {
      alternativeCount += 1;
      const suffix = alternativeCount === 1 ? ' (Alternative)' : ` (Alternative ${alternativeCount})`;
      paths.push({ profile: scenicBase.profile, path: alternativePath, nameSuffix: suffix });
      alternativePath.edges.forEach(edge => usedEdgeIds.add(edge.id));
    }
  }

  const options: RouteOption[] = [];
  for (const { profile, path, nameSuffix } of paths) {
    const waypoints = pathToWaypoints(path, profile);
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

/** Typical driving speeds (km/h) by OSM road class, used when maxspeed is untagged. */
const DEFAULT_SPEED_KMH: Record<string, number> = {
  primary: 90,
  secondary: 75,
  tertiary: 65,
  unclassified: 55,
  residential: 40,
};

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

/** Scenic value used only for Google Maps pin selection (not Dijkstra). */
export function scenicPinScore(edge: { twistiness: number; highway: string; lengthMeters: number }): number {
  const classBonus = PIN_HIGHWAY_BONUS[edge.highway] ?? 0;
  const lengthBonus = Math.min(edge.lengthMeters / 5000, 1.2);
  return edge.twistiness + classBonus + lengthBonus;
}

interface PinCandidate {
  polylineIndex: number;
  edgeIndex: number;
  distanceAlong: number;
  score: number;
}

/**
 * Picks strategic mid-segment pins on the highest-value twisty /
 * secondary / tertiary / unclassified roads so Google Maps share links
 * preserve canyon corridors instead of snapping back to highways.
 *
 * Strategy:
 * 1. Score every path edge; propose an interior (non-junction) mid-point.
 * 2. Greedily take the best candidates with minimum spacing.
 * 3. Fill remaining budget with coverage pins in the largest gaps so long
 *    connectors still stay constrained.
 */
export function pathToWaypoints(path: GraphPath, profile: RouteProfile): SuggestedWaypoint[] {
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

  const usableStart = ENDPOINT_CLEARANCE_METERS;
  const usableEnd = totalLength - ENDPOINT_CLEARANCE_METERS;
  if (usableEnd <= usableStart) return [];

  // Target pin count: denser than before on long trips, hard-capped at 9.
  const pinBudget = Math.min(MAX_WAYPOINTS, Math.max(1, Math.round(totalLength / 7000)));

  const edgeRanges = buildEdgeDistanceRanges(path, polyline, cumulative);
  const candidates: PinCandidate[] = [];

  edgeRanges.forEach((range, edgeIndex) => {
    const edge = path.edges[edgeIndex];
    if (edge.lengthMeters < 200) return;

    const score = scenicPinScore(edge);
    // Long scenic stretches (Lyons Valley, Wynola, Sunrise) get multiple
    // mid-segment anchors; boring connectors get at most one coverage pin.
    const pinsOnEdge =
      score >= 2.5
        ? Math.max(1, Math.round(edge.lengthMeters / 5000))
        : score >= 1.5
          ? Math.max(1, Math.round(edge.lengthMeters / 8000))
          : 1;

    for (let n = 1; n <= pinsOnEdge; n++) {
      const fraction = n / (pinsOnEdge + 1);
      const targetDistance = range.startDistance + (range.endDistance - range.startDistance) * fraction;
      if (targetDistance < usableStart || targetDistance > usableEnd) continue;

      const interiorIndex = pickInteriorVertex(polyline, cumulative, range, targetDistance);
      if (interiorIndex === null) continue;

      candidates.push({
        polylineIndex: interiorIndex,
        edgeIndex,
        distanceAlong: cumulative[interiorIndex],
        score,
      });
    }
  });

  // Prefer highest scenic value first; break ties by longer spacing from ends.
  candidates.sort((a, b) => b.score - a.score || a.distanceAlong - b.distanceAlong);

  const selected: PinCandidate[] = [];
  const trySelect = (candidate: PinCandidate) => {
    if (selected.some(s => Math.abs(s.distanceAlong - candidate.distanceAlong) < MIN_PIN_SEPARATION_METERS)) {
      return false;
    }
    selected.push(candidate);
    return true;
  };

  for (const candidate of candidates) {
    if (selected.length >= pinBudget) break;
    // Always prefer clearly scenic edges for the first slots.
    if (candidate.score < 1.5 && selected.length >= Math.ceil(pinBudget * 0.6)) continue;
    trySelect(candidate);
  }

  // Coverage fill: place remaining pins in the largest gaps along the path.
  while (selected.length < pinBudget) {
    const gaps = findLargestGaps(selected, usableStart, usableEnd);
    let placed = false;
    for (const gap of gaps) {
      const target = (gap.from + gap.to) / 2;
      if (gap.to - gap.from < MIN_PIN_SEPARATION_METERS * 1.2) continue;
      const fill = nearestCandidateOrVertex(
        candidates,
        selected,
        polyline,
        cumulative,
        target,
        usableStart,
        usableEnd
      );
      if (fill && trySelect(fill)) {
        placed = true;
        break;
      }
    }
    if (!placed) break;
  }

  selected.sort((a, b) => a.distanceAlong - b.distanceAlong);

  return selected.map((pin, i) => {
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
      strategicValue: scenicPinScore(edge),
      tags: edge.tags,
    };
  });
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
  // Guard: still reject if somehow we landed on a shared junction index.
  if (bestIndex === range.startIndex || bestIndex === range.endIndex) return null;
  void polyline;
  return bestIndex;
}

function findLargestGaps(
  selected: PinCandidate[],
  usableStart: number,
  usableEnd: number
): { from: number; to: number }[] {
  const points = [usableStart, ...selected.map(s => s.distanceAlong).sort((a, b) => a - b), usableEnd];
  const gaps: { from: number; to: number }[] = [];
  for (let i = 0; i < points.length - 1; i++) {
    gaps.push({ from: points[i], to: points[i + 1] });
  }
  return gaps.sort((a, b) => b.to - b.from - (a.to - a.from));
}

function nearestCandidateOrVertex(
  candidates: PinCandidate[],
  selected: PinCandidate[],
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  target: number,
  usableStart: number,
  usableEnd: number
): PinCandidate | null {
  const isFarEnough = (distanceAlong: number) =>
    selected.every(s => Math.abs(s.distanceAlong - distanceAlong) >= MIN_PIN_SEPARATION_METERS);

  const fromPool = candidates
    .filter(
      c =>
        c.distanceAlong >= usableStart &&
        c.distanceAlong <= usableEnd &&
        isFarEnough(c.distanceAlong)
    )
    .sort((a, b) => Math.abs(a.distanceAlong - target) - Math.abs(b.distanceAlong - target))[0];
  if (fromPool) return { ...fromPool };

  // Fall back to a polyline vertex near the gap midpoint (still on the path).
  let index = cumulative.findIndex(d => d >= target);
  if (index === -1) index = polyline.length - 1;
  if (index <= 0) index = 1;
  if (index >= polyline.length - 1) index = polyline.length - 2;
  if (index < 0) return null;

  // Search nearby vertices for one that respects separation.
  for (let radius = 0; radius < polyline.length; radius++) {
    for (const candidateIndex of [index - radius, index + radius]) {
      if (candidateIndex <= 0 || candidateIndex >= polyline.length - 1) continue;
      const distanceAlong = cumulative[candidateIndex];
      if (distanceAlong < usableStart || distanceAlong > usableEnd) continue;
      if (!isFarEnough(distanceAlong)) continue;
      return {
        polylineIndex: candidateIndex,
        edgeIndex: polyline[candidateIndex].edgeIndex,
        distanceAlong,
        score: 0,
      };
    }
  }
  return null;
}

export type { RoadGraph };
