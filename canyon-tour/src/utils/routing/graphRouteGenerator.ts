import {
  Coordinates,
  RouteOption,
  SuggestedWaypoint,
} from '../../types';
import {
  buildRoadGraph,
  findNearestNode,
  snapEndpointsToSharedComponent,
  RoadGraph,
} from './roadGraph';
import {
  findBestPath,
  parseMaxSpeedMph,
  DEFAULT_SPEED_KMH,
  GraphPath,
  CORE_SCENIC_PROFILE,
  RouteProfile,
  scenicPathAvoidsHighways,
} from './graphRouter';
import { calculateDistance } from './geoUtils';
import { getDirections, DirectionsOptions } from '../../services/googleMapsService';
import { analyzeRouteForOutAndBack, calculateRouteContinuity } from './routeAnalysis';
import {
  findDestinationScenicSpur,
  findScenicPathThroughVias,
  ScenicSpur,
} from './scenicSpur';
import { stripOutAndBackSpurs } from './pathContiguity';
import { formatMiles } from '../formatRouteCopy';
import { buildAvoidRoadPenalties } from './avoidRoads';
import {
  buildRouteLegLinks,
  mapsPlaceOrCoord,
  shouldSplitIntoGoogleMapsLegs,
  splitGraphPathNearMidpoint,
  MAX_GOOGLE_MAPS_WAYPOINTS,
} from './googleMapsLegs';
import {
  selectCorridorDiversePaths,
  deriveRouteOptionTitles,
  summarizeProminentRoads,
} from './corridorDiversity';
import { pathToWaypoints, pathToPolyline } from './pinPlacement';
import {
  resetPinSession,
  registerDeferredPinOption,
  getPinSession,
  type DeferredPinContext,
} from './pinSession';

/**
 * Graph-based route generation orchestrator:
 *
 * 1. Build a topology road graph from raw Overpass data (shared node IDs).
 * 2. Run one unified scenic cost profile (twisty contiguous canyon taste).
 * 3. Produce up to 3 corridor-diverse options (`corridorDiversity.ts`) by
 *    soft-penalizing interior edges of earlier winners.
 * 4. Emit Google Maps pin waypoints via `pinPlacement.ts` — main's original
 *    multi-pass pipeline: via → spur entrance → divergence → unique corridor
 *    (alts) → canyon locks → densify → refill → large-gap → same-run rebalance
 *    → mid-spur → prune → optimizePinAllocation (≤9 intermediates).
 *    When `deferPins` is set, step 4 is skipped here and run later via
 *    `computePinsForOption` / `ensureRoutePins` so cards + polylines paint first.
 * 5. Label each option from the most distinctive named roads on its path.
 * 6. Fetch real directions per option.
 *
 * Corridor completion / force-via scenic legs live in `scenicSpur.ts`.
 */

/** Snap-to-graph sanity limit: beyond this the OSM data doesn't cover the trip. */
const MAX_SNAP_DISTANCE_METERS = 30000;

/** Staged progress labels reported while generating scenic options. */
export type ScenicRoutingProgressStage =
  | 'Building road graph…'
  | 'Finding canyon routes…'
  | 'Locking Google Maps pins…';

/** Optional force-via stop (geocoded place the scenic path must visit). */
export interface ViaLocation {
  coordinates: Coordinates;
  /** Display label for the stop (UI / Maps URL); optional for pure routing. */
  label?: string;
}

export interface ScenicRoutingOptions extends DirectionsOptions {
  /** Fired as CPU-heavy stages begin (UI spinner copy). */
  onProgress?: (stage: ScenicRoutingProgressStage) => void;
  /**
   * Skip Google Directions lookups (Web Worker / Node). Options still include
   * graph distance/duration estimates and pathGeometry for the keyless map.
   */
  skipDirections?: boolean;
  /**
   * Soft-ban roads by OSM `name` / `ref` (normalized). Matching edges get a
   * ~100× cost penalty so the router detours when an alternate exists
   * (e.g. avoid Old Highway 80 → I-8 → Sunrise). Reuses cached OSM data.
   */
  avoidRoads?: string[];
  /**
   * Force the scenic path through these places in order (Start → vias → End).
   * Legs use the same unified scenic algorithm; vias become protected Maps pins.
   */
  viaLocations?: ViaLocation[];
  /**
   * Readable start place name for Google Maps URLs (and 2-leg Leg 1 origin).
   * When omitted, leg URLs fall back to `lat,lng`.
   */
  originName?: string;
  /**
   * Readable end place name for Google Maps URLs (and 2-leg Leg 2 destination).
   * When omitted, leg URLs fall back to `lat,lng`.
   */
  destinationName?: string;
  /**
   * When true, skip `pathToWaypoints` / 2-leg split during generation so route
   * cards and polylines return immediately. Pins are computed later via
   * `computePinsForOption` against the retained pin session. Default false
   * keeps unit tests and scripts on the eager path.
   */
  deferPins?: boolean;
}

export async function generateScenicRouteOptions(
  osmData: { elements: any[] },
  start: Coordinates,
  end: Coordinates,
  directionsOptions: ScenicRoutingOptions = {}
): Promise<RouteOption[]> {
  const {
    onProgress,
    skipDirections = false,
    deferPins = false,
    avoidRoads,
    viaLocations,
    originName,
    destinationName,
    ...dirOpts
  } = directionsOptions;

  onProgress?.('Building road graph…');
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

  const viaNodeIds = snapViaLocations(graph, viaLocations ?? [], startNode.id);
  const avoidPenalties = buildAvoidRoadPenalties(graph, avoidRoads);

  onProgress?.('Finding canyon routes…');
  const profile = CORE_SCENIC_PROFILE;
  const destinationSpur = findDestinationScenicSpur(graph, endNode);

  const primary =
    findScenicPathThroughVias(
      graph,
      startNode.id,
      endNode.id,
      profile,
      destinationSpur,
      viaNodeIds,
      avoidPenalties.size > 0 ? avoidPenalties : undefined
    ) ??
    findBestPath(
      graph,
      startNode.id,
      endNode.id,
      profile,
      avoidPenalties.size > 0 ? avoidPenalties : undefined
    );

  if (!primary) {
    console.warn('No path found between start and end in the road graph.');
    return [];
  }

  // Strip Option 1 before diversity so spur-join reverse stubs cannot linger.
  const primaryClean = stripOutAndBackSpurs(primary);

  const keptPaths = selectCorridorDiversePaths(
    graph,
    startNode.id,
    endNode.id,
    profile,
    destinationSpur,
    primaryClean,
    {
      viaNodeIds,
      basePenalties: avoidPenalties.size > 0 ? avoidPenalties : undefined,
    }
  );

  if (!deferPins) {
    onProgress?.('Locking Google Maps pins…');
  } else {
    resetPinSession(graph, profile);
  }

  const titles = deriveRouteOptionTitles(keptPaths);
  const options: RouteOption[] = [];
  const originLabel = mapsPlaceOrCoord(originName, start);
  const destinationLabel = mapsPlaceOrCoord(destinationName, end);

  for (let i = 0; i < keptPaths.length; i++) {
    const path = keptPaths[i];
    // Paths that use a motorway bridge omit avoid=highways so Google (and our
    // divergence check) may follow that short freeway link; pure canyon paths
    // keep avoid=highways so arterials cannot skip Lyons / Sunrise.
    const avoidHighways = scenicPathAvoidsHighways(path);
    const title = titles[i] ?? `Scenic option ${i + 1}`;
    const prominentRoads = summarizeProminentRoads(path, 5);
    const roadSummary = prominentRoads.slice(0, 3).join(', ');
    const distanceKm = path.totalLengthMeters / 1000;
    const milesLabel = formatMiles(distanceKm) ?? `${distanceKm.toFixed(0)} mi`;
    const freewayMeters = path.edges
      .filter(e => e.highway === 'motorway' || e.highway === 'motorway_link')
      .reduce((sum, e) => sum + e.lengthMeters, 0);
    const freewayPct =
      path.totalLengthMeters > 0
        ? Math.round((freewayMeters / path.totalLengthMeters) * 1000) / 10
        : 0;

    let waypoints: SuggestedWaypoint[] = [];
    let googleMapsLegs: RouteOption['googleMapsLegs'];
    let pinOptionIndex: number | undefined;
    let pinsStatus: RouteOption['pinsStatus'];

    if (deferPins) {
      pinOptionIndex = registerDeferredPinOption({
        path,
        previousPaths: keptPaths.slice(0, i),
        destinationSpur,
        viaNodeIds,
        originName: originLabel,
        destinationName: destinationLabel,
        start,
        end,
      });
      pinsStatus = 'pending';
    } else {
      waypoints = pathToWaypoints(
        path,
        profile,
        graph,
        destinationSpur,
        keptPaths.slice(0, i),
        viaNodeIds
      );
      googleMapsLegs = buildGoogleMapsLegsForPath({
        path,
        graph,
        profile,
        waypoints,
        destinationSpur,
        viaNodeIds,
        originName: originLabel,
        destinationName: destinationLabel,
      });
      pinsStatus = 'ready';
    }

    const waypointCoords = waypoints.map(wp => wp.coordinates!);
    const directions =
      skipDirections || deferPins
        ? null
        : await getDirections(start, end, waypointCoords, {
            ...dirOpts,
            avoidHighways,
          });

    const option: RouteOption = {
      name: title,
      strategy: 'scenic',
      description:
        `${milesLabel} of selected roads` +
        (roadSummary ? ` along ${roadSummary}` : '') +
        `, average twistiness ${path.averageTwistiness.toFixed(1)}.`,
      waypoints,
      start,
      end,
      totalTwistiness: path.averageTwistiness,
      freewayPct,
      pathGeometry: pathToPolyline(path).map(({ point }) => point),
      avoidHighways,
      prominentRoads,
      pinsStatus,
      pinOptionIndex,
    };

    if (googleMapsLegs) {
      option.googleMapsLegs = googleMapsLegs;
    }

    if (directions) {
      option.directions = directions;
      option.routeAnalysis = analyzeRouteForOutAndBack(directions);
      option.continuityScore = calculateRouteContinuity(directions);
      option.distance =
        directions.routes[0].legs.reduce((sum, leg) => sum + (leg.distance?.value || 0), 0) / 1000;
      option.duration =
        directions.routes[0].legs.reduce((sum, leg) => sum + (leg.duration?.value || 0), 0) / 60;
    } else {
      // Keyless / offline / worker / deferred-pin mode: Google Directions is
      // unavailable (or intentionally skipped until pins exist), but the graph
      // path itself gives solid estimates and the share URL + QR don't need
      // the Directions API at all.
      if (!skipDirections && !deferPins) {
        console.warn(`Could not fetch directions for ${title}; using graph path estimates.`);
      }
      option.distance = path.totalLengthMeters / 1000;
      option.duration = estimatePathDurationMinutes(path);
    }

    options.push(option);
  }

  // Preserve discovery order: option 1 = optimal scenic, then diverse alts.
  return options;
}

export interface ComputedPins {
  waypoints: SuggestedWaypoint[];
  googleMapsLegs?: RouteOption['googleMapsLegs'];
}

/**
 * Run main's exact pinPlacement + optional 2-leg split for one deferred option
 * against the active pin session (main thread or routing worker).
 */
export function computePinsForOption(optionIndex: number): ComputedPins | null {
  const active = getPinSession();
  if (!active) return null;
  const ctx = active.entries[optionIndex];
  if (!ctx) return null;
  return computePinsFromContext(active.graph, active.profile, ctx);
}

function computePinsFromContext(
  graph: RoadGraph,
  profile: RouteProfile,
  ctx: DeferredPinContext
): ComputedPins {
  const waypoints = pathToWaypoints(
    ctx.path,
    profile,
    graph,
    ctx.destinationSpur,
    ctx.previousPaths,
    ctx.viaNodeIds
  );
  const googleMapsLegs = buildGoogleMapsLegsForPath({
    path: ctx.path,
    graph,
    profile,
    waypoints,
    destinationSpur: ctx.destinationSpur,
    viaNodeIds: ctx.viaNodeIds,
    originName: ctx.originName,
    destinationName: ctx.destinationName,
  });
  return googleMapsLegs ? { waypoints, googleMapsLegs } : { waypoints };
}

/**
 * Materialize deferred pins onto a RouteOption (main-thread pin session).
 * No-op when pins are already ready or the option was generated eagerly.
 */
export function materializeOptionPins(option: RouteOption): RouteOption {
  if (option.pinsStatus !== 'pending' || option.pinOptionIndex === undefined) {
    return option.pinsStatus ? option : { ...option, pinsStatus: 'ready' };
  }
  const computed = computePinsForOption(option.pinOptionIndex);
  if (!computed) {
    return { ...option, pinsStatus: 'error' };
  }
  return {
    ...option,
    waypoints: computed.waypoints,
    googleMapsLegs: computed.googleMapsLegs,
    pinsStatus: 'ready',
  };
}

/**
 * When single-link pins saturate the Google Maps 9-pin cap with a large
 * remaining unpinned scenic stretch, split the GraphPath near 50% distance
 * and select up to 9 pins independently per leg (≤18 total).
 */
export function buildGoogleMapsLegsForPath(params: {
  path: GraphPath;
  graph: RoadGraph;
  profile: RouteProfile;
  waypoints: SuggestedWaypoint[];
  destinationSpur?: ScenicSpur | null;
  viaNodeIds?: number[];
  originName: string;
  destinationName: string;
}): RouteOption['googleMapsLegs'] {
  const {
    path,
    graph,
    profile,
    waypoints,
    destinationSpur = null,
    viaNodeIds = [],
    originName,
    destinationName,
  } = params;

  if (!shouldSplitIntoGoogleMapsLegs(path, graph, waypoints)) {
    return undefined;
  }

  const split = splitGraphPathNearMidpoint(path, graph);
  if (!split) return undefined;

  const { leg1Path, leg2Path, midpoint, midpointName, pinGraph } = split;

  const leg1Vias = viaNodeIds.filter(id => leg1Path.nodeIds.slice(1).includes(id));
  const handoffId = leg1Path.nodeIds[leg1Path.nodeIds.length - 1];
  const leg2Vias = viaNodeIds.filter(
    id =>
      leg2Path.nodeIds.slice(0, -1).includes(id) ||
      (id === handoffId && !leg1Vias.includes(id))
  );

  const leg1Waypoints = pathToWaypoints(leg1Path, profile, pinGraph, null, [], leg1Vias).slice(
    0,
    MAX_GOOGLE_MAPS_WAYPOINTS
  );

  const leg2Spur =
    destinationSpur &&
    destinationSpur.entranceNodeId !== handoffId &&
    leg2Path.nodeIds.includes(destinationSpur.entranceNodeId)
      ? destinationSpur
      : null;

  const leg2Waypoints = pathToWaypoints(
    leg2Path,
    profile,
    pinGraph,
    leg2Spur,
    [],
    leg2Vias
  ).slice(0, MAX_GOOGLE_MAPS_WAYPOINTS);

  return buildRouteLegLinks({
    leg1Path,
    leg2Path,
    midpoint,
    midpointName,
    leg1Waypoints,
    leg2Waypoints,
    originName,
    destinationName,
  });
}

/**
 * Snap user via locations onto the road graph, skipping vias outside the
 * snap radius. Uses nearest-node (same component preference is enforced later
 * by Dijkstra failing disconnected vias).
 */
export function snapViaLocations(
  graph: RoadGraph,
  vias: ViaLocation[],
  startNodeId: number
): number[] {
  const nodeIds: number[] = [];
  for (const via of vias) {
    const nearest = findNearestNode(graph, via.coordinates);
    if (!nearest) continue;
    const dist = calculateDistance(via.coordinates, {
      lat: nearest.lat,
      lon: nearest.lon,
    });
    if (dist > MAX_SNAP_DISTANCE_METERS) continue;
    if (nearest.id === startNodeId) continue;
    if (nodeIds[nodeIds.length - 1] === nearest.id) continue;
    nodeIds.push(nearest.id);
  }
  return nodeIds;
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

// ── Re-exports so existing imports from graphRouteGenerator keep working ──

export {
  selectCorridorDiversePaths,
  buildDiversityPenaltyMaps,
  buildDiversityPenaltySpecs,
  escalateUntilDistinct,
  OVERLAP_ESCALATION_MULTIPLIERS,
  arterialSoftPenalties,
  mildDetourSoftPenalties,
  interiorPenalizableEdges,
  passesScenicQualityBar,
  roadLabelFromTags,
  summarizeProminentRoads,
  deriveRouteOptionTitles,
} from './corridorDiversity';
export type { CorridorDiversityOptions, DiversityPassOutcome } from './corridorDiversity';

export {
  pathToWaypoints,
  pathToPolyline,
  optimizePinAllocation,
  pruneRedundantPins,
  findUniqueCorridorRuns,
  collectJunctionCoordinates,
  clearanceToJunctions,
  pickJunctionSafePin,
  placeSafeWaypointNear,
  startClearanceMetersForSkip,
} from './pinPlacement';
export type { DivergencePin } from './pinPlacement';

export { findScenicPathThroughVias } from './scenicSpur';

export type { RoadGraph };
