import {
  Coordinates,
  PinPlacementReason,
  RouteOption,
  SuggestedWaypoint,
} from '../../types';
import {
  buildRoadGraph,
  findNearestNode,
  snapEndpointsToSharedComponent,
  RoadGraph,
  GraphEdge,
} from './roadGraph';
import {
  findBestPath,
  findFastestPath,
  pathOverlapFraction,
  parseMaxSpeedMph,
  DEFAULT_SPEED_KMH,
  GraphPath,
  CORE_SCENIC_PROFILE,
  RouteProfile,
  scenicPathAvoidsHighways,
} from './graphRouter';
import { calculateDistance, getStrategicRoutingDescription } from './geoUtils';
import { getDirections, DirectionsOptions } from '../../services/googleMapsService';
import { analyzeRouteForOutAndBack, calculateRouteContinuity } from './routeAnalysis';
import {
  concatenatePaths,
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
  ScenicSpur,
} from './scenicSpur';
import { hasUndirectedRetrace, stripOutAndBackSpurs } from './pathContiguity';
import { normalizeRoadLabel, roadLabelDedupeKey } from '../roadNameNormalize';
import { formatMiles } from '../formatRouteCopy';
import {
  buildAvoidRoadPenalties,
  mergeEdgePenalties,
} from './avoidRoads';
import {
  buildRouteLegLinks,
  mapsPlaceOrCoord,
  shouldSplitIntoGoogleMapsLegs,
  splitGraphPathNearMidpoint,
  MAX_GOOGLE_MAPS_WAYPOINTS,
} from './googleMapsLegs';

/**
 * Graph-based route generation:
 *
 * 1. Build a topology road graph from raw Overpass data (shared node IDs).
 * 2. Run one unified scenic cost profile (twisty contiguous canyon taste).
 * 3. Produce up to 3 corridor-diverse options by soft-penalizing interior
 *    edges of earlier winners (never watering down the taste profile).
 * 4. Emit Google Maps pin waypoints via iterative fastest-path divergence
 *    anchoring — only pin where a travel-time shortest path would skip our
 *    scenic corridor (up to 9 intermediates), densify long canyon runs, then
 *    backward-prune any pin whose neighbors already lock the corridor.
 * 5. Label each option from the most distinctive named roads on its path.
 * 6. Fetch real directions per option.
 */

/** Google Maps share URLs reliably accept at most 9 intermediate waypoints. */
const MAX_WAYPOINTS = 9;
/**
 * Don't pin this close to Start — Google handles the approach, and short
 * start-approach connectors (Steele Canyon–class spurs off the arterial)
 * must never get a divergence pin that forces a U-turn back onto CA-94.
 * Anti-suburban continuity costs usually keep the scenic path on the flowing
 * arterial so no pin is needed; the large-skip exception below covers the
 * rare case where a ≥3.5 km peel still starts inside this window.
 */
const START_ENDPOINT_CLEARANCE_METERS = 4000;
/**
 * When a skipped scenic stretch is itself long (≥ LARGE_START_SKIP_METERS),
 * allow a divergence pin this close to Start. Direction-aware
 * stripOutAndBackSpurs already removes U-turn stubs, so the historical 4 km
 * blanket is overly conservative for genuine multi-km approach peels.
 */
const START_ENDPOINT_CLEARANCE_LARGE_SKIP_METERS = 2000;
/** Skipped stretch length that unlocks the tighter start clearance. */
const LARGE_START_SKIP_METERS = 3500;
/**
 * Don't pin this close to End. Kept tighter than Start so a destination
 * spur (Wynola-class, ~6–7 km) can still host a mid-spur / entrance lock.
 */
const END_ENDPOINT_CLEARANCE_METERS = 1500;

/**
 * True when `distanceAlong` is too close to Start or End for a pin.
 * Pass `skippedStretchMeters` for divergence candidates so a large peel
 * (≥3.5 km) may pin down to ~2 km from Start.
 */
function tooCloseToEndpoints(
  distanceAlong: number,
  totalLength: number,
  skippedStretchMeters = 0
): boolean {
  const startClearance =
    skippedStretchMeters >= LARGE_START_SKIP_METERS
      ? START_ENDPOINT_CLEARANCE_LARGE_SKIP_METERS
      : START_ENDPOINT_CLEARANCE_METERS;
  return (
    distanceAlong < startClearance ||
    totalLength - distanceAlong < END_ENDPOINT_CLEARANCE_METERS
  );
}

/** Exported for unit tests of start-clearance large-skip exception. */
export function startClearanceMetersForSkip(skippedStretchMeters: number): number {
  return skippedStretchMeters >= LARGE_START_SKIP_METERS
    ? START_ENDPOINT_CLEARANCE_LARGE_SKIP_METERS
    : START_ENDPOINT_CLEARANCE_METERS;
}
/** Minimum spacing between pins so Google doesn't collapse neighboring stops. */
const MIN_PIN_SEPARATION_METERS = 1600;
/**
 * On long corridors near the 9-pin cap, keep non-protected divergence pins at
 * least this far apart so a huge remaining high-twist gap is not starved by
 * tightly packed 5–9 km suburban peels.
 */
const LONG_ROUTE_DIVERGENCE_SEPARATION_METERS = 12000;
/** Routes at/above this length use the long-route divergence spacing guard. */
const LONG_ROUTE_PIN_BUDGET_METERS = 120000;
/**
 * Protected canyon / unique-corridor locks on Options 2–3 must stay this far
 * apart (and not stack on top of each other) so lean 5–7 pin sets stay
 * contiguous without redundant Dehesa / Old Hwy 80 doubles.
 */
const MIN_PROTECTED_CORRIDOR_SEPARATION_METERS = 4500;
/** Unique stretch must exceed this before placing a second unique-corridor lock. */
const LONG_UNIQUE_SECOND_LOCK_METERS = 28000;
/**
 * Stop adding divergence pins once the largest remaining skipped scenic stretch
 * is below this twistiness-weighted length (meters * (1 + twistiness)).
 * Kept tight so long canyon corridors keep getting anchors up to the 9-pin budget.
 */
const SKIP_TOLERANCE_WEIGHTED_METERS = 400;
/**
 * Along long canyon-class runs, place an extra coverage pin at least this often
 * even when our travel-time model thinks Google would already stay on-route
 * (Google's avoid=highways still uses primary arterials our model may not).
 * Wider than protected lock spacing so densify stays lean before prune.
 */
const CANYON_COVERAGE_SPACING_METERS = 8000;
/**
 * Substantial contiguous canyon runs (secondary/tertiary/unclassified) at or
 * above this length get at least one protected anchor pin — independent of
 * whether findFastestPath already diverged — so Google cannot peel onto
 * CA-94 / CA-67 / Dehesa when our local travel-time model agrees.
 * Kept at multi-km scenic scale so short suburban secondaries (Linea-del-
 * Cielo–class) never burn protected pin slots.
 */
const MIN_PROTECTED_CANYON_METERS = 8000;
/** Protected canyon locks: roughly one pin per this spacing on long runs. */
const PROTECTED_CANYON_SPACING_METERS = 15000;
/** Hard cap: canyon locks must never swallow the 9-pin Google Maps budget. */
const MAX_CANYON_LOCK_PINS = 3;
/** Leaner canyon-lock cap on Options 2–3 (unique + divergence need room). */
const MAX_CANYON_LOCK_PINS_ALT = 2;
/** Length-weighted average twistiness required to treat a run as a canyon lock. */
const MIN_PROTECTED_CANYON_TWISTINESS = 1.2;
/**
 * Within a canyon-class run, only place canyon-lock / densify pins on edges
 * at or above this twistiness so mild suburban secondaries chained onto a
 * real canyon never absorb protected slots (name-free geometry check).
 */
const MIN_CANYON_LOCK_EDGE_TWISTINESS = 2.0;
/**
 * After pre-locks, a remaining skipped stretch at/above this twistiness-
 * weighted length may evict a weaker canyon lock so divergence can cover it.
 */
const GAP_REFILL_WEIGHTED_METERS = 25000;
/**
 * Even when local fastest already agrees with the scenic path, force a
 * coverage pin into any consecutive pin gap whose twistiness-weighted length
 * is at/above this threshold (~22–25 km raw on a mild stretch; shorter when
 * the gap is very twisty) so Couser / Mulholland / West-Potrero–class holes
 * (~21–41 km) cannot stay unpinned when spare pins remain.
 */
const LARGE_GAP_COVERAGE_METERS = 23000;
/**
 * Minimum spacing between two non-via pins that sit on the same contiguous
 * high-twist canyon-class run when other large unpinned stretches still exist.
 * Prevents stacking Lyons Valley pins ~2.4 km apart while a 20+ km corridor
 * elsewhere stays bare. Name-free: topology run membership, not street names.
 */
const SAME_RUN_MIN_SEPARATION_METERS = 9000;
/**
 * Destination spur (entrance→end) longer than this with elevated twistiness
 * gets a mid-spur coverage pin when spare slots remain, so Google cannot
 * skip Wynola-class final legs onto a parallel primary.
 */
const MIN_MID_SPUR_COVERAGE_METERS = 5000;
/**
 * Final global pin reallocation stops when every interval has skipped scenic
 * length below this AND twisty unpinned gap below OPTIMIZE_TWISTY_STOP_METERS.
 */
const OPTIMIZE_SKIP_STOP_METERS = 4000;
/** Twisty-gap stop floor for the final reallocation pass (~18 km). */
const OPTIMIZE_TWISTY_STOP_METERS = 18000;
/**
 * Weight for unpinned twisty gaps in the unified gap score so a ~40 km
 * West-Potrero–class hole (local fastest agrees) still outranks minor 5–8 km
 * peels: score = max(skippedScenicMeters, twistyGapMeters * this).
 */
const OPTIMIZE_TWISTY_GAP_WEIGHT = 0.45;
/**
 * Require this improvement ratio before swapping a weak pin for a worse gap
 * (hysteresis so reallocation converges without oscillation).
 */
const OPTIMIZE_SWAP_HYSTERESIS = 1.35;
/** Bound on global reallocation iterations. */
const OPTIMIZE_MAX_ITERATIONS = 10;
/**
 * Refuse same-run rebalance drops that would open a skipped scenic stretch
 * longer than this (Bird Rock Opt 1 Highland Valley regression).
 */
const REBALANCE_LOAD_BEARING_SKIP_METERS = 5000;
/** Very long unique corridors get a third lock past the usual 33/67 pair. */
const VERY_LONG_UNIQUE_CORRIDOR_METERS = 80000;
/**
 * Keep pins this far from snap-risk junctions (degree≥3 nodes that touch a
 * residential / tertiary / unclassified side street). Primary through-
 * junctions alone do not count — canyon-mouth anchors near a state route
 * must remain placeable. 200 m rejects side-street snaps within ~150 m.
 */
const MIN_JUNCTION_CLEARANCE_METERS = 200;
/** Prefer uninterrupted edges at least this long when placing a pin. */
const PREFERRED_EDGE_LENGTH_METERS = 1500;
/** Search this far from the target distance for a safer long edge. */
const PIN_SEARCH_WINDOW_METERS = 4000;
/**
 * How far before the destination-spur entrance we search for an approach
 * lock pin (on the through-road leading into the far junction).
 */
const SPUR_APPROACH_LOCK_WINDOW_METERS = 4500;
/**
 * Prefer the lock this far before the entrance along the approach (keeps
 * Google committed to the through-road before the spur mouth).
 */
const SPUR_APPROACH_LOCK_OFFSET_METERS = 900;
/**
 * Fallback: place the lock this far into the spur from the far entrance
 * (first third of the spur, never the destination half).
 */
const SPUR_EARLY_LOCK_FRACTION = 0.28;

/** Unique corridor stretch must be at least this long to force a lock pin. */
const MIN_UNIQUE_CORRIDOR_METERS = 3000;
/** Extra lock pins when the unique stretch is long enough that Google can peel off. */
const LONG_UNIQUE_CORRIDOR_METERS = 20000;
/** Unique-corridor highways we are willing to pin (name-free). */
const UNIQUE_CORRIDOR_HIGHWAYS = new Set([
  'secondary',
  'tertiary',
  'unclassified',
  'primary',
  'secondary_link',
  'tertiary_link',
  'primary_link',
]);

/** Highway classes Google tends to snap a nearby pin onto. */
const SNAP_RISK_HIGHWAYS = new Set([
  'residential',
  'unclassified',
  'service',
  'track',
  'living_street',
  'tertiary',
  'tertiary_link',
]);
/** Snap-to-graph sanity limit: beyond this the OSM data doesn't cover the trip. */
const MAX_SNAP_DISTANCE_METERS = 30000;
/** Max corridor-diverse scenic options returned to the UI. */
const MAX_ROUTE_OPTIONS = 3;
/** Kept options must differ by at least ~25% of edge length. */
const MAX_OVERLAP_FRACTION = 0.75;
/**
 * Soft-penalize only edges whose midpoints sit this far from both endpoints
 * (and never destination-spur edges) so shared approach legs stay available.
 */
const ENDPOINT_PROTECT_METERS = 4000;
/** Soft multiplier applied to interior edges of prior options. */
/**
 * Soft-penalize Option 1's full interior when searching for a completely
 * different canyon. Slightly stronger than segment penalties' floor so
 * long corridors (Bird Rock→Palomar) can escape Highland Valley onto
 * Couser / San Pasqual despite approach friction.
 */
const FULL_INTERIOR_PENALTY = 3.6;
/** Slightly stronger when selectively knocking out half / major segments. */
const SEGMENT_INTERIOR_PENALTY = 3.5;
/** Escalate when stacking penalties from multiple kept options. */
const STACKED_INTERIOR_PENALTY = 4.5;
/**
 * Soft-penalize travel-time (avoid=highways) arterials that the scenic path
 * already avoided — stops diversity search from collapsing onto Route-67-style
 * shortcuts when a scenic northern corridor (e.g. Sunrise Hwy) is the real
 * alternative to CA-79.
 */
const FASTEST_ARTERIAL_PENALTY = 2.6;
/**
 * Soft-penalize mild/low-twist edges that option 1 did not use, so diversity
 * search cannot fill gaps with Alpine suburban connectors (name-free).
 */
const MILD_DETOUR_TWIST_THRESHOLD = 1.6;
const MILD_DETOUR_MIN_LENGTH_METERS = 300;
const MILD_DETOUR_PENALTY = 6;
/**
 * Quality bar: reject alts that add this much new sustained low-twist mileage.
 * Raised from 2.5→4.0 km after degrees/km twistiness: suburban approaches that
 * previously false-scored ≥1.2 (node-density bias) now correctly sit below the
 * garbage floor, and short canyon-mouth connectors must not veto an otherwise
 * high-twist alternate corridor.
 */
const MAX_NEW_LOW_TWIST_METERS = 4000;
const LOW_TWIST_GARBAGE_THRESHOLD = 1.2;
/** Ignore short junction stubs when scoring new low-twist garbage. */
const LOW_TWIST_GARBAGE_MIN_EDGE_METERS = 800;
/** Reject alternatives whose twistiness falls below this fraction of option 1. */
const MIN_TWISTINESS_RATIO = 0.45;
/** Reject alternatives that spend this fraction of length on freeways. */
const MAX_FREEWAY_LENGTH_FRACTION = 0.25;
const FREEWAY_HIGHWAYS = new Set(['motorway', 'trunk', 'motorway_link', 'trunk_link']);
/** Major named corridor segment must be at least this long to penalize alone. */
const MIN_MAJOR_SEGMENT_METERS = 4000;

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

  onProgress?.('Locking Google Maps pins…');
  const titles = deriveRouteOptionTitles(keptPaths);
  const options: RouteOption[] = [];

  for (let i = 0; i < keptPaths.length; i++) {
    const path = keptPaths[i];
    // Paths that use a motorway bridge omit avoid=highways so Google (and our
    // divergence check) may follow that short freeway link; pure canyon paths
    // keep avoid=highways so arterials cannot skip Lyons / Sunrise.
    const avoidHighways = scenicPathAvoidsHighways(path);
    const waypoints = pathToWaypoints(
      path,
      profile,
      graph,
      destinationSpur,
      keptPaths.slice(0, i),
      viaNodeIds
    );
    const waypointCoords = waypoints.map(wp => wp.coordinates!);
    const directions = skipDirections
      ? null
      : await getDirections(start, end, waypointCoords, {
          ...dirOpts,
          avoidHighways,
        });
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
    };

    // Auto 2-leg Google Maps split when 9 pins are saturated with a large
    // remaining unpinned scenic stretch (long canyon drives). Short / clean
    // ≤9-pin routes stay a single link — no extra UI.
    const googleMapsLegs = buildGoogleMapsLegsForPath({
      path,
      graph,
      profile,
      waypoints,
      destinationSpur,
      viaNodeIds,
      originName: mapsPlaceOrCoord(originName, start),
      destinationName: mapsPlaceOrCoord(destinationName, end),
    });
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
      // Keyless / offline / worker mode: Google Directions is unavailable, but
      // the graph path itself gives solid estimates and the share URL + QR
      // (the app's real output) don't need the Directions API at all.
      if (!skipDirections) {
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

export interface CorridorDiversityOptions {
  /** User force-via graph nodes (Start → vias → End on every candidate). */
  viaNodeIds?: number[];
  /** Soft penalties always applied (e.g. avoidRoads ×100). */
  basePenalties?: Map<string, number>;
}

/**
 * Option 1 is `primary`. Options 2–3 come from soft-penalizing interior
 * corridor edges (full interior, half-corridor slices, and major named
 * segments) and re-running the same core scenic algorithm.
 */
export function selectCorridorDiversePaths(
  graph: RoadGraph,
  startNodeId: number,
  endNodeId: number,
  profile: RouteProfile,
  destinationSpur: ScenicSpur | null,
  primary: GraphPath,
  diversityOptions: CorridorDiversityOptions = {}
): GraphPath[] {
  const viaNodeIds = diversityOptions.viaNodeIds ?? [];
  const basePenalties = diversityOptions.basePenalties;

  // Strip Option 1 before diversity/quality checks so opposite-OSM reverse
  // stubs from spur joins cannot poison overlap math or leave a dirty primary.
  primary = stripOutAndBackSpurs(primary);

  const fastestAvoidHw = findFastestPath(graph, startNodeId, endNodeId, {
    avoidHighways: true,
  });
  const penaltyMaps = buildDiversityPenaltyMaps(
    graph,
    primary,
    destinationSpur,
    fastestAvoidHw
  );

  const routeWith = (penalties?: Map<string, number>): GraphPath | null =>
    findScenicPathThroughVias(
      graph,
      startNodeId,
      endNodeId,
      profile,
      destinationSpur,
      viaNodeIds,
      mergeEdgePenalties(basePenalties, penalties)
    );

  // Evaluate every diversity strategy, then greedily keep the best distinct
  // candidates (prefers partial-corridor swaps that retain scenic mileage
  // from option 1 over boring full replacements).
  const candidates: GraphPath[] = [];
  const consider = (candidate: GraphPath | null): void => {
    if (!candidate) return;
    // Spur-completed alternates are stripped again here so any residual
    // out-and-back stub is gone before retrace / quality / overlap filters.
    candidate = stripOutAndBackSpurs(candidate);
    if (!passesScenicQualityBar(candidate, primary)) return;
    if (hasUndirectedRetrace(candidate)) return;
    if (pathOverlapFraction(candidate, primary) > MAX_OVERLAP_FRACTION) return;
    // Dedup against already-collected candidates.
    if (candidates.some(existing => pathOverlapFraction(candidate, existing) > MAX_OVERLAP_FRACTION)) {
      return;
    }
    candidates.push(candidate);
  };

  for (const penalties of penaltyMaps) {
    consider(routeWith(penalties));
  }

  // Rank: high twist, meaningful uniqueness vs primary, but reward sharing
  // some scenic primary mileage (partial corridor swaps score higher than
  // total replacements that abandon the best canyon).
  candidates.sort((a, b) => diversityScore(b, primary) - diversityScore(a, primary));

  const kept: GraphPath[] = [primary];
  for (const candidate of candidates) {
    if (kept.length >= MAX_ROUTE_OPTIONS) break;
    if (kept.some(existing => pathOverlapFraction(candidate, existing) > MAX_OVERLAP_FRACTION)) {
      continue;
    }
    kept.push(candidate);
  }

  // Stack interiors of kept options once more if we still have a free slot.
  if (kept.length < MAX_ROUTE_OPTIONS && kept.length >= 2) {
    const stacked = mergePenaltyMaps([
      (() => {
        const map = new Map<string, number>();
        for (const path of kept) {
          for (const edge of interiorPenalizableEdges(path, destinationSpur)) {
            map.set(edge.id, STACKED_INTERIOR_PENALTY);
          }
        }
        return map;
      })(),
      arterialSoftPenalties(fastestAvoidHw, kept),
      mildDetourSoftPenalties(graph, kept),
    ]);
    const extraRaw = routeWith(stacked);
    const extra = extraRaw ? stripOutAndBackSpurs(extraRaw) : null;
    if (
      extra &&
      passesScenicQualityBar(extra, primary) &&
      !hasUndirectedRetrace(extra) &&
      kept.every(existing => pathOverlapFraction(extra, existing) <= MAX_OVERLAP_FRACTION)
    ) {
      kept.push(extra);
    }
  }

  return kept.slice(0, MAX_ROUTE_OPTIONS);
}

/**
 * Higher is better. Rewards twistiness and unique scenic length, with a bonus
 * for retaining a useful share of option 1's corridor (partial swaps).
 */
function diversityScore(candidate: GraphPath, primary: GraphPath): number {
  const overlap = pathOverlapFraction(candidate, primary);
  const uniqueFraction = 1 - overlap;
  // Sweet spot ~40–70% overlap = swapped a major leg but kept another.
  const partialBonus = overlap >= 0.35 && overlap <= 0.7 ? 1.25 : overlap > 0.7 ? 0.4 : 0.85;
  return candidate.averageTwistiness * 2 + uniqueFraction * partialBonus * 3;
}

/** Soft-penalty maps that push the router onto partial- and full-corridor variants. */
export function buildDiversityPenaltyMaps(
  graph: RoadGraph,
  primary: GraphPath,
  destinationSpur: ScenicSpur | null,
  fastestAvoidHw: GraphPath | null = null
): Map<string, number>[] {
  const maps: Map<string, number>[] = [];
  const interior = interiorPenalizableEdges(primary, destinationSpur);
  if (interior.length === 0) return maps;

  const sharedSoft = mergePenaltyMaps([
    arterialSoftPenalties(fastestAvoidHw, [primary]),
    mildDetourSoftPenalties(graph, [primary]),
  ]);

  // Prefer partial-corridor strategies first in the list (ranking still
  // decides keep order, but this keeps generation intentional).
  const mid = Math.max(1, Math.floor(interior.length / 2));
  maps.push(
    mergePenaltyMaps([
      penaltyMapForEdges(interior.slice(mid), SEGMENT_INTERIOR_PENALTY),
      sharedSoft,
    ])
  );
  maps.push(
    mergePenaltyMaps([
      penaltyMapForEdges(interior.slice(0, mid), SEGMENT_INTERIOR_PENALTY),
      sharedSoft,
    ])
  );

  for (const segment of majorInteriorSegments(interior)) {
    maps.push(
      mergePenaltyMaps([penaltyMapForEdges(segment, SEGMENT_INTERIOR_PENALTY), sharedSoft])
    );
  }

  // Full interior last → completely different canyon corridor.
  maps.push(
    mergePenaltyMaps([penaltyMapForEdges(interior, FULL_INTERIOR_PENALTY), sharedSoft])
  );

  return maps;
}

/**
 * Soft-penalize edges on the avoid=highways fastest path that no scenic option
 * already uses. Name-free: topology + travel-time only.
 */
export function arterialSoftPenalties(
  fastestAvoidHw: GraphPath | null,
  scenicPaths: GraphPath[]
): Map<string, number> {
  const map = new Map<string, number>();
  if (!fastestAvoidHw) return map;
  const scenicIds = new Set(scenicPaths.flatMap(p => p.edges.map(e => e.id)));
  for (const edge of fastestAvoidHw.edges) {
    if (scenicIds.has(edge.id)) continue;
    map.set(edge.id, FASTEST_ARTERIAL_PENALTY);
  }
  return map;
}

/**
 * Soft-penalize mild/low-twist edges unused by scenic options so diversity
 * fills cannot slip through suburban connectors. Name-free: twistiness +
 * length only.
 */
export function mildDetourSoftPenalties(
  graph: RoadGraph,
  scenicPaths: GraphPath[]
): Map<string, number> {
  const map = new Map<string, number>();
  const scenicIds = new Set(scenicPaths.flatMap(p => p.edges.map(e => e.id)));
  for (const edge of graph.edges.values()) {
    if (scenicIds.has(edge.id)) continue;
    if (
      edge.twistiness < MILD_DETOUR_TWIST_THRESHOLD &&
      edge.lengthMeters >= MILD_DETOUR_MIN_LENGTH_METERS
    ) {
      map.set(edge.id, MILD_DETOUR_PENALTY);
    }
  }
  return map;
}

function mergePenaltyMaps(maps: Map<string, number>[]): Map<string, number> {
  const merged = new Map<string, number>();
  for (const map of maps) {
    map.forEach((mult, id) => {
      merged.set(id, Math.max(merged.get(id) ?? 1, mult));
    });
  }
  return merged;
}

/**
 * Edges whose midpoints sit clear of start/end approaches and outside the
 * destination scenic spur — safe to soft-penalize for diversity.
 */
export function interiorPenalizableEdges(
  path: GraphPath,
  destinationSpur: ScenicSpur | null,
  protectMeters: number = ENDPOINT_PROTECT_METERS
): GraphEdge[] {
  const total = path.totalLengthMeters;
  if (total <= protectMeters * 2) return [];

  const result: GraphEdge[] = [];
  let walked = 0;
  for (const edge of path.edges) {
    const mid = walked + edge.lengthMeters / 2;
    walked += edge.lengthMeters;
    if (mid < protectMeters) continue;
    if (total - mid < protectMeters) continue;
    if (destinationSpur?.edgeIds.has(edge.id)) continue;
    result.push(edge);
  }
  return result;
}

function penaltyMapForEdges(edges: GraphEdge[], multiplier: number): Map<string, number> {
  const map = new Map<string, number>();
  for (const edge of edges) map.set(edge.id, multiplier);
  return map;
}

/** Contiguous runs of the same OSM name/ref (or wayId) that are long enough to matter. */
function majorInteriorSegments(interior: GraphEdge[]): GraphEdge[][] {
  if (interior.length === 0) return [];
  const runs: GraphEdge[][] = [];
  let current: GraphEdge[] = [interior[0]];
  let currentKey = roadKey(interior[0]);

  for (let i = 1; i < interior.length; i++) {
    const key = roadKey(interior[i]);
    if (key === currentKey) {
      current.push(interior[i]);
    } else {
      runs.push(current);
      current = [interior[i]];
      currentKey = key;
    }
  }
  runs.push(current);

  return runs
    .filter(run => run.reduce((sum, e) => sum + e.lengthMeters, 0) >= MIN_MAJOR_SEGMENT_METERS)
    .sort(
      (a, b) =>
        b.reduce((sum, e) => sum + e.lengthMeters, 0) -
        a.reduce((sum, e) => sum + e.lengthMeters, 0)
    )
    .slice(0, 4);
}

function roadKey(edge: GraphEdge): string {
  const label = roadLabelFromTags(edge.tags);
  if (label) return `name:${label.toLowerCase()}`;
  return `way:${edge.wayId}`;
}

export function passesScenicQualityBar(candidate: GraphPath, primary: GraphPath): boolean {
  if (candidate.edges.length === 0) return false;
  if (hasUndirectedRetrace(candidate)) return false;

  const freewayMeters = candidate.edges
    .filter(e => FREEWAY_HIGHWAYS.has(e.highway))
    .reduce((sum, e) => sum + e.lengthMeters, 0);
  if (freewayMeters / candidate.totalLengthMeters > MAX_FREEWAY_LENGTH_FRACTION) {
    return false;
  }

  const minTwist = Math.max(0.4, primary.averageTwistiness * MIN_TWISTINESS_RATIO);
  if (candidate.averageTwistiness < minTwist) return false;

  // Reject alts that invent sustained stretches of new low-twist connector
  // roads (suburban peels the scenic core already avoided). Short junction
  // stubs on an otherwise scenic corridor do not count.
  const primaryIds = new Set(primary.edges.map(e => e.id));
  let newLowTwistMeters = 0;
  for (const edge of candidate.edges) {
    if (primaryIds.has(edge.id)) continue;
    if (
      edge.twistiness < LOW_TWIST_GARBAGE_THRESHOLD &&
      edge.lengthMeters >= LOW_TWIST_GARBAGE_MIN_EDGE_METERS
    ) {
      newLowTwistMeters += edge.lengthMeters;
    }
  }
  if (newLowTwistMeters > MAX_NEW_LOW_TWIST_METERS) return false;

  return true;
}

/** OSM display label from tags.name / tags.ref (never used for routing decisions). */
export function roadLabelFromTags(tags: Record<string, unknown> | undefined): string | null {
  if (!tags) return null;
  const name = typeof tags.name === 'string' ? tags.name.trim() : '';
  const ref = typeof tags.ref === 'string' ? tags.ref.trim() : '';
  // Prefer a concise ref when the official name is a long memorial title.
  if (name.length > 40 && ref) return normalizeRoadLabel(ref);
  if (name) return normalizeRoadLabel(name);
  if (ref) return normalizeRoadLabel(ref);
  return null;
}

/** Top N roads on a path by length (named or ref'd only), with equivalent designations merged. */
export function summarizeProminentRoads(path: GraphPath, limit: number = 3): string[] {
  const mileage = new Map<string, { label: string; meters: number }>();
  for (const edge of path.edges) {
    const label = roadLabelFromTags(edge.tags);
    if (!label) continue;
    const key = roadLabelDedupeKey(label);
    const existing = mileage.get(key);
    if (existing) {
      existing.meters += edge.lengthMeters;
    } else {
      mileage.set(key, { label, meters: edge.lengthMeters });
    }
  }
  return [...mileage.values()]
    .sort((a, b) => b.meters - a.meters)
    .slice(0, limit)
    .map((entry) => entry.label);
}

/**
 * Derive UI titles like "via Lyons Valley Rd & CA-79", preferring roads that
 * distinguish each option from the others when possible.
 */
export function deriveRouteOptionTitles(paths: GraphPath[]): string[] {
  const mileages = paths.map(path => {
    const map = new Map<string, { label: string; meters: number }>();
    for (const edge of path.edges) {
      const label = roadLabelFromTags(edge.tags);
      if (!label) continue;
      const key = roadLabelDedupeKey(label);
      const existing = map.get(key);
      if (existing) {
        existing.meters += edge.lengthMeters;
      } else {
        map.set(key, { label, meters: edge.lengthMeters });
      }
    }
    return map;
  });

  return paths.map((_, index) => {
    const own = mileages[index];
    if (own.size === 0) return `Scenic option ${index + 1}`;

    const scored = [...own.entries()].map(([key, { label, meters }]) => {
      let sharedElse = 0;
      let uniqueBonus = 0;
      for (let j = 0; j < mileages.length; j++) {
        if (j === index) continue;
        const other = mileages[j].get(key)?.meters ?? 0;
        sharedElse += other;
        if (other < meters * 0.35) uniqueBonus += meters;
      }
      // Prefer long roads that are distinctive vs sibling options.
      const distinctiveness =
        mileages.length <= 1 ? meters : meters + uniqueBonus - sharedElse * 0.35;
      return { label, score: distinctiveness, meters };
    });

    scored.sort((a, b) => b.score - a.score || b.meters - a.meters);
    const picked = scored.slice(0, 3).map(s => s.label);
    if (picked.length === 0) return `Scenic option ${index + 1}`;
    if (picked.length === 1) return `via ${picked[0]}`;
    if (picked.length === 2) return `via ${picked[0]} & ${picked[1]}`;
    return `via ${picked[0]}, ${picked[1]} & ${picked[2]}`;
  });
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

type PinProtectReason = 'spur_entrance' | 'canyon' | 'unique_corridor' | 'via';

/** Internal placement tag before mapping onto SuggestedWaypoint.pinReason. */
type PinPlacementTag =
  | 'divergence'
  | 'densify'
  | 'canyon'
  | 'spur_entrance'
  | 'unique_corridor'
  | 'via'
  | 'fallback';

function toPinPlacementReason(tag: PinPlacementTag | undefined): PinPlacementReason {
  switch (tag) {
    case 'canyon':
      return 'canyon-lock';
    case 'spur_entrance':
      return 'far-entrance';
    case 'unique_corridor':
      return 'unique-corridor';
    case 'via':
      return 'force-via';
    case 'densify':
      return 'densify';
    case 'divergence':
      return 'divergence';
    case 'fallback':
      return 'fallback';
    default:
      return 'fallback';
  }
}

function protectReasonToPlacement(reason: PinProtectReason): PinPlacementTag {
  return reason;
}

interface DivergencePin {
  /** Index into path.edges for the edge we pinned mid-segment. */
  edgeIndex: number;
  /** Distance along the scenic polyline. */
  distanceAlong: number;
  polylineIndex: number;
  /** Scenic-path node used as the Dijkstra anchor for this pin. */
  anchorNodeId: number;
  /**
   * Never prune — locks the far-junction approach into a destination spur so
   * Google Maps cannot reach a destination-side pin from the near side and
   * U-turn back.
   */
  protected?: boolean;
  /**
   * Why the pin is protected. Destination-spur entrance outranks canyon locks
   * when freeing a Google Maps pin slot under the 9-pin cap.
   */
  protectReason?: PinProtectReason;
  /** Why this pin was originally placed (propagated to SuggestedWaypoint.pinReason). */
  placementReason?: PinPlacementTag;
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
 * Algorithm (divergence-first — canyon/unique locks must not starve gaps):
 * 1. Force-via + destination-spur far-entrance locks first (truly protected).
 * 2. Iterative fastest-path divergence across the ENTIRE route up to the
 *    9-pin budget (minus slots already held by via/spur, and at most one
 *    reserved unique-corridor slot on Options 2–3). Never reserve a large
 *    canyon-lock budget that leaves only 1 divergence pin on a 200+ km route.
 * 3. Unique-corridor lock for alternatives (dedupes against pins already on
 *    the same contiguous unique run — never stack unique + canyon on one road).
 * 4. Canyon-corridor locks only with remaining slots: multi-km twisty runs
 *    only (≥~8 km), longest-first, hard-capped (≤3 / ≤2 on alts), skip any
 *    run that already has a pin.
 * 5. Densify long canyon-class runs on Option 1 (unprotected coverage pass).
 * 6. Gap refill: if a huge skipped stretch remains, evict a weaker canyon
 *    lock and place a divergence pin on the gap.
 * 7. Backward-prune redundant mid-corridor pins. Protected via / spur /
 *    unique-corridor / canyon locks are kept (spur_entrance outranks canyon
 *    when a slot must be freed under the 9-pin cap).
 */
export function pathToWaypoints(
  path: GraphPath,
  profile: RouteProfile,
  graph: RoadGraph,
  destinationSpur: ScenicSpur | null = null,
  priorPaths: GraphPath[] = [],
  viaNodeIds: number[] = []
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

  // Match the share-URL avoid=highways flag exactly (including the trivial
  // freeway-hop threshold): pure / near-pure canyon paths keep avoidHighways
  // so pins fight CA-94-style shortcuts; substantial motorway-bridge paths
  // open freeways in the divergence check so Google is not forced onto a
  // rough frontage that parallels a real freeway leg.
  const avoidHighways = scenicPathAvoidsHighways(path);
  const isAlternative = priorPaths.length > 0;

  const edgeRanges = buildEdgeDistanceRanges(path, polyline, cumulative);
  const junctions = collectJunctionCoordinates(graph);
  const pins: DivergencePin[] = [];

  // Force-via stops first — Google Maps must visit each via.
  if (viaNodeIds.length > 0) {
    ensureViaNodePins(path, viaNodeIds, polyline, cumulative, pins, totalLength);
  }

  // Destination-spur far-entrance next: a pin only on the destination half
  // of the spur can be approached from the near side (out-and-back). Force a
  // junction-cleared pin on the far approach / early spur and protect it
  // before divergence / canyon locks compete for slots.
  if (destinationSpur) {
    ensureDestinationSpurEntranceLock(
      path,
      destinationSpur,
      polyline,
      cumulative,
      edgeRanges,
      pins,
      totalLength,
      junctions
    );
  }

  // Divergence owns the pin budget. Only hold back slots already taken by
  // via/spur plus at most one unique-corridor anchor on Options 2–3 — never
  // a large canyon-lock reservation that starves an 80+ km unpinned loop.
  const reservedForLaterLocks = Math.min(
    pins.filter(p => p.protected).length + (isAlternative ? 1 : 0),
    3
  );
  const divergenceBudget = Math.max(1, MAX_WAYPOINTS - reservedForLaterLocks);
  runDivergencePass(
    path,
    graph,
    polyline,
    cumulative,
    edgeRanges,
    pins,
    totalLength,
    junctions,
    avoidHighways,
    divergenceBudget
  );

  // Alternative options: lock the longest unique stretch vs earlier options
  // before canyon locks fill leftovers (dedupes same-run pins).
  if (isAlternative) {
    ensureUniqueCorridorLocks(
      path,
      priorPaths,
      polyline,
      cumulative,
      edgeRanges,
      pins,
      totalLength,
      junctions
    );
  }

  // Canyon locks only with remaining slots: longest qualifying runs first,
  // hard-capped, skip runs that divergence / unique already covered.
  ensureProtectedCanyonLocks(
    path,
    polyline,
    cumulative,
    edgeRanges,
    pins,
    totalLength,
    junctions,
    pins.filter(p => p.protected && p.protectReason !== 'canyon').length,
    isAlternative,
    isAlternative ? MAX_CANYON_LOCK_PINS_ALT : MAX_CANYON_LOCK_PINS
  );

  // Coverage densify: extra mid-canyon pins (unprotected) so a primary
  // arterial can't peel off between sparse locks; prune may thin these.
  // Skip densify on Options 2–3 — unique + canyon locks already hold the
  // distinguishing corridor and densify was packing them back up to 9.
  if (pins.length > 0 && !isAlternative) {
    ensureCanyonCoveragePins(
      path,
      polyline,
      cumulative,
      edgeRanges,
      pins,
      totalLength,
      junctions,
      CANYON_COVERAGE_SPACING_METERS
    );
  }

  // If a huge skipped stretch still remains (canyon/unique pre-locks ate
  // early slots), evict a weaker canyon lock and fill the gap with divergence.
  refillDivergenceGaps(
    path,
    graph,
    polyline,
    cumulative,
    edgeRanges,
    pins,
    totalLength,
    junctions,
    avoidHighways
  );

  // Coverage for large unpinned twisty gaps even when local fastest already
  // agrees (Google still peels onto arterials our model keeps). Critical for
  // Options 2–3 where densify is skipped — scores gaps by twistiness × length
  // so spare pins land on Couser / Mulholland–class holes first.
  ensureLargeGapCoveragePins(
    path,
    polyline,
    cumulative,
    edgeRanges,
    pins,
    totalLength,
    junctions
  );

  // Widen stacked same-run non-via pins when other large twisty gaps remain,
  // so Lyons Valley keeps 2–3 well-spaced locks instead of a 2.4 km pair.
  // Never drops a load-bearing pin that would open a large skipped stretch.
  rebalanceSameRunPinSpacing(
    path,
    graph,
    polyline,
    cumulative,
    edgeRanges,
    pins,
    totalLength,
    junctions,
    avoidHighways
  );

  // Twisty destination spur mid-lock when spare pins remain (Wynola-class).
  if (destinationSpur) {
    ensureDestinationSpurMidCoverage(
      path,
      destinationSpur,
      graph,
      polyline,
      cumulative,
      edgeRanges,
      pins,
      totalLength,
      junctions,
      avoidHighways
    );
  }

  // Backward prune: drop redundant mid-corridor pins whose neighboring pins
  // already lock the scenic corridor. Outermost pins and protected spur-
  // entrance / unique-corridor locks stay.
  if (pins.length > 0) {
    pruneRedundantPins(path, graph, pins, avoidHighways);
  }

  // Final global reallocation: with spare slots, cover the worst remaining
  // skip/twisty gap; at 9/9, swap a weak divergence / unique-corridor /
  // canyon-lock pin for a Couser / Mulholland / West-Potrero–class hole.
  // Via and far-entrance pins are never evicted.
  optimizePinAllocation(
    path,
    graph,
    polyline,
    cumulative,
    edgeRanges,
    pins,
    totalLength,
    junctions,
    avoidHighways
  );

  return pins.map((pin, i) => {
    const edge = path.edges[pin.edgeIndex];
    const point = polyline[pin.polylineIndex].point;
    const roadName =
      typeof edge.tags.name === 'string' && edge.tags.name.length > 0
        ? edge.tags.name
        : pin.protectReason === 'via'
          ? 'Via stop'
          : `${edge.highway} road`;
    const placementTag: PinPlacementTag =
      pin.placementReason ??
      (pin.protectReason ? protectReasonToPlacement(pin.protectReason) : 'divergence');

    return {
      id: `graph-${profile.name}-${i + 1}`,
      location: roadName,
      description:
        pin.protectReason === 'via'
          ? 'Forced via stop'
          : getStrategicRoutingDescription(edge.tags),
      checked: true,
      type: pin.protectReason === 'via' ? 'via_stop' : 'strategic_routing',
      coordinates: { lat: point.lat, lon: point.lon },
      roadType: edge.highway,
      twistiness: edge.twistiness,
      strategicValue: stretchScore(edge),
      routingPurpose: pin.protectReason === 'via' ? 'canyon_access' : undefined,
      pinReason: toPinPlacementReason(placementTag),
      tags: edge.tags,
    };
  });
}

/** Iterative fastest-path divergence until budget or skip tolerance. */
function runDivergencePass(
  path: GraphPath,
  graph: RoadGraph,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  avoidHighways: boolean,
  divergenceBudget: number
): void {
  while (pins.length < divergenceBudget) {
    const minSeparation = divergenceMinSeparation(totalLength, pins.length, divergenceBudget);
    const stretch = findLargestSkippedStretch(
      path,
      graph,
      pins,
      avoidHighways,
      minSeparation,
      totalLength
    );
    if (!stretch || stretch.weightedLength < SKIP_TOLERANCE_WEIGHTED_METERS) {
      break;
    }

    const pin = placePinOnStretch(
      path,
      polyline,
      cumulative,
      edgeRanges,
      stretch,
      pins,
      totalLength,
      junctions,
      minSeparation
    );
    if (!pin) break;
    pin.placementReason = pin.placementReason ?? 'divergence';
    pins.push(pin);
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
  }
}

/**
 * After canyon/unique locks, cover any remaining huge skipped stretch by
 * evicting a weaker canyon lock when needed. Never drops via / spur /
 * unique-corridor pins.
 */
function refillDivergenceGaps(
  path: GraphPath,
  graph: RoadGraph,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  avoidHighways: boolean
): void {
  while (true) {
    const minSeparation = divergenceMinSeparation(
      totalLength,
      pins.length,
      MAX_WAYPOINTS
    );
    const stretch = findLargestSkippedStretch(
      path,
      graph,
      pins,
      avoidHighways,
      minSeparation,
      totalLength
    );
    if (!stretch || stretch.weightedLength < GAP_REFILL_WEIGHTED_METERS) {
      break;
    }

    if (pins.length >= MAX_WAYPOINTS) {
      if (!evictWeakCanyonLockForGap(pins, stretch.weightedLength)) break;
    }

    const pin = placePinOnStretch(
      path,
      polyline,
      cumulative,
      edgeRanges,
      stretch,
      pins,
      totalLength,
      junctions,
      minSeparation
    );
    if (!pin) break;
    pin.placementReason = 'divergence';
    pins.push(pin);
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
  }
}

/**
 * Drop the canyon lock whose local neighbor span is smallest (packed early
 * suburban peels) when `gapWeightedLength` clearly outranks that span.
 * Returns false when no canyon lock is worth replacing.
 */
function evictWeakCanyonLockForGap(
  pins: DivergencePin[],
  gapWeightedLength: number
): boolean {
  let bestIdx = -1;
  let bestSpan = Infinity;
  for (let i = 0; i < pins.length; i++) {
    if (pins[i].protectReason !== 'canyon') continue;
    const prev = i > 0 ? pins[i - 1].distanceAlong : 0;
    const next =
      i < pins.length - 1 ? pins[i + 1].distanceAlong : pins[i].distanceAlong + 50000;
    const span = next - prev;
    if (span < bestSpan) {
      bestSpan = span;
      bestIdx = i;
    }
  }
  if (bestIdx < 0) return false;
  // Only evict when the unpinned gap clearly outranks the lock's local span.
  if (gapWeightedLength < Math.max(GAP_REFILL_WEIGHTED_METERS, bestSpan * 1.5)) {
    return false;
  }
  pins.splice(bestIdx, 1);
  return true;
}

function stretchScore(edge: GraphEdge): number {
  // Quadratic twist boost so a long high-twist canyon always outranks a
  // cluster of short low-twist suburban secondary peels when pins are scarce.
  const twistBoost = 1 + edge.twistiness * edge.twistiness;
  return edge.lengthMeters * twistBoost;
}

/**
 * Canyon-class roads we must force Google onto. Includes high-twist primary
 * state routes (CA-79 class) — name-free: highway class + geometry twistiness.
 */
function isCanyonClass(edge: GraphEdge): boolean {
  if (
    edge.highway === 'secondary' ||
    edge.highway === 'tertiary' ||
    edge.highway === 'unclassified'
  ) {
    return true;
  }
  return edge.highway === 'primary' && edge.twistiness >= MIN_PROTECTED_CANYON_TWISTINESS;
}

/**
 * Among all consecutive anchor pairs, find the biggest high-value scenic
 * stretch that the travel-time path skips. Scores both full skipped runs and
 * canyon-class sub-runs with twistiness-weighted length so a 50+ km high-twist
 * corridor (including twisty primary) beats short low-twist suburban peels.
 */
function findLargestSkippedStretch(
  path: GraphPath,
  graph: RoadGraph,
  pins: DivergencePin[],
  avoidHighways: boolean,
  minSeparationMeters: number = MIN_PIN_SEPARATION_METERS,
  totalLength: number = path.totalLengthMeters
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
    // (primary/arterial peels) — not freeways.
    const fastest = findFastestPath(graph, from.nodeId, to.nodeId, { avoidHighways });
    if (!fastest) continue;

    const fastestIds = new Set(fastest.edges.map(e => e.id));
    const skipped = scenicEdgeIndices.filter(idx => !fastestIds.has(path.edges[idx].id));
    if (skipped.length === 0) continue;

    for (const run of contiguousRuns(skipped)) {
      best = betterSkippedStretch(
        path,
        run,
        pins,
        minSeparationMeters,
        totalLength,
        best
      );
      const canyonRun = run.filter(idx => isCanyonClass(path.edges[idx]));
      for (const sub of contiguousRuns(canyonRun)) {
        best = betterSkippedStretch(
          path,
          sub,
          pins,
          minSeparationMeters,
          totalLength,
          best
        );
      }
    }
  }

  return best;
}

/** Prefer `edgeIndices` when it outscores `best` and can host a separated pin. */
function betterSkippedStretch(
  path: GraphPath,
  edgeIndices: number[],
  pins: DivergencePin[],
  minSeparationMeters: number,
  totalLength: number,
  best: SkippedStretch | null
): SkippedStretch | null {
  if (edgeIndices.length === 0) return best;
  const candidate = scoreStretch(path, edgeIndices);
  if (best && candidate.weightedLength <= best.weightedLength) return best;
  if (!stretchCanHostPin(path, edgeIndices, pins, minSeparationMeters, totalLength)) {
    return best;
  }
  return candidate;
}

/**
 * Rough check that a skipped stretch has room for a junction-cleared pin given
 * current separation — used so we skip over packed suburban peels and keep
 * searching for a larger far-corridor gap.
 */
function stretchCanHostPin(
  path: GraphPath,
  edgeIndices: number[],
  pins: DivergencePin[],
  minSeparationMeters: number,
  totalLength: number
): boolean {
  let start = 0;
  let end = 0;
  for (let i = 0; i < edgeIndices.length; i++) {
    const edge = path.edges[edgeIndices[i]];
    if (i === 0) start = 0; // relative; we only need span length + endpoint clearance
    end += edge.lengthMeters;
  }
  const rawLength = end - start;
  if (rawLength < Math.min(minSeparationMeters * 0.5, PREFERRED_EDGE_LENGTH_METERS)) {
    return false;
  }
  // Approximate mid-stretch distance along the full path from edge indices.
  let distanceBefore = 0;
  for (let i = 0; i < edgeIndices[0]; i++) {
    distanceBefore += path.edges[i].lengthMeters;
  }
  const midDistance = distanceBefore + rawLength / 2;
  if (tooCloseToEndpoints(midDistance, totalLength, rawLength)) return false;
  return !pins.some(p => Math.abs(p.distanceAlong - midDistance) < minSeparationMeters);
}

function divergenceMinSeparation(
  totalLength: number,
  pinsPlaced: number,
  divergenceBudget: number
): number {
  const slotsLeft = divergenceBudget - pinsPlaced;
  if (totalLength < LONG_ROUTE_PIN_BUDGET_METERS || slotsLeft > 3) {
    return MIN_PIN_SEPARATION_METERS;
  }
  return LONG_ROUTE_DIVERGENCE_SEPARATION_METERS;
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

function scoreStretch(path: GraphPath, edgeIndices: number[]): SkippedStretch {
  let rawLength = 0;
  let weightedLength = 0;
  for (const idx of edgeIndices) {
    const edge = path.edges[idx];
    rawLength += edge.lengthMeters;
    // Class boost: secondary canyons > tertiary > high-twist primary > other.
    const classBoost =
      edge.highway === 'secondary'
        ? 1.4
        : edge.highway === 'tertiary'
          ? 1.1
          : edge.highway === 'primary' && edge.twistiness >= MIN_PROTECTED_CANYON_TWISTINESS
            ? 1.25
            : 1;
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

/** Contiguous canyon-class edge-index runs on the scenic path (name-free). */
function findCanyonClassRuns(path: GraphPath): number[][] {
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
  return canyonRuns;
}

function runTwistiness(path: GraphPath, run: number[]): number {
  let twistSum = 0;
  let lengthSum = 0;
  for (const idx of run) {
    const edge = path.edges[idx];
    twistSum += edge.twistiness * edge.lengthMeters;
    lengthSum += edge.lengthMeters;
  }
  return lengthSum > 0 ? twistSum / lengthSum : 0;
}

/**
 * Guarantee protected junction-cleared anchors on every substantial twisty
 * canyon corridor — independent of findFastestPath divergence. Long runs
 * (Lyons Valley–class, 15–30+ km) get ~1 protected pin per 15 km (2 clean
 * pins on a ~28 km canyon); shorter qualifying runs get at least one.
 * Prune never drops these locks.
 * `reservedSlots` keeps room for a destination-spur entrance lock already
 * placed (or about to be required) under the Google Maps 9-pin cap.
 */
function ensureProtectedCanyonLocks(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  reservedSlots: number = 0,
  leanSeparation: boolean = false,
  maxLocks: number = MAX_CANYON_LOCK_PINS
): void {
  const pinBudget = Math.max(1, MAX_WAYPOINTS - reservedSlots);
  const minSep = leanSeparation
    ? MIN_PROTECTED_CORRIDOR_SEPARATION_METERS
    : MIN_PIN_SEPARATION_METERS;

  // High-twist sub-runs only (excludes mild suburban secondaries chained
  // onto a real canyon). Longest first so the hard canyon-lock cap goes to
  // genuine multi-dozen-km corridors.
  const qualifying = findCanyonClassRuns(path)
    .flatMap(run => highTwistSubRuns(path, run, MIN_CANYON_LOCK_EDGE_TWISTINESS))
    .map(run => ({
      run,
      length: runLengthMeters(path, run),
      twist: runTwistiness(path, run),
    }))
    .filter(
      r =>
        r.length >= MIN_PROTECTED_CANYON_METERS &&
        r.twist >= MIN_PROTECTED_CANYON_TWISTINESS
    )
    .sort((a, b) => b.length - a.length);

  let canyonLocksPlaced = pins.filter(p => p.protectReason === 'canyon').length;

  for (const { run, length } of qualifying) {
    if (canyonLocksPlaced >= maxLocks) return;
    if (pins.length >= pinBudget) return;

    // Unique-corridor already locks this contiguous run — never stack a
    // canyon-lock on the same road (Bird Rock Gopher-Canyon duplicate).
    const edgeSet = new Set(run);
    if (
      pins.some(
        p => edgeSet.has(p.edgeIndex) && p.protectReason === 'unique_corridor'
      )
    ) {
      continue;
    }

    // Divergence pins near a target are promoted in-place by
    // placeProtectedUniqueLockPin. Still place spaced extras up to maxLocks.
    const startDist = edgeRanges[run[0]]?.startDistance ?? 0;
    const endDist = edgeRanges[run[run.length - 1]]?.endDistance ?? startDist;
    if (!Number.isFinite(startDist) || !Number.isFinite(endDist) || endDist <= startDist) {
      continue;
    }

    // Cap per-run locks by remaining global canyon budget.
    const desired = Math.max(1, Math.round(length / PROTECTED_CANYON_SPACING_METERS));
    const lockCount = Math.min(desired, maxLocks - canyonLocksPlaced);
    const before = pins.filter(p => p.protectReason === 'canyon').length;
    for (let i = 0; i < lockCount; i++) {
      if (pins.length >= pinBudget) return;
      if (canyonLocksPlaced >= maxLocks) return;
      const fraction = (i + 0.5) / lockCount;
      const targetDistance = startDist + (endDist - startDist) * fraction;
      placeProtectedUniqueLockPin(
        path,
        polyline,
        cumulative,
        edgeRanges,
        run,
        targetDistance,
        pins,
        totalLength,
        junctions,
        'canyon',
        pinBudget,
        minSep
      );
      canyonLocksPlaced = pins.filter(p => p.protectReason === 'canyon').length;
      if (canyonLocksPlaced === before && i === 0) {
        // Placement failed (separation / junction) — move on.
        break;
      }
    }
  }
}

/**
 * Contiguous sub-runs of `run` whose edges meet the lock twist floor.
 * Primary edges use the milder canyon-class floor (CA-79–class state routes);
 * secondary/tertiary/unclassified require `minTwist` so mild suburban
 * secondaries chained onto a canyon never absorb slots. Name-free.
 */
function highTwistSubRuns(
  path: GraphPath,
  run: number[],
  minTwist: number
): number[][] {
  const highIdx = run.filter(idx => {
    const edge = path.edges[idx];
    const floor =
      edge.highway === 'primary' || edge.highway === 'primary_link'
        ? MIN_PROTECTED_CANYON_TWISTINESS
        : minTwist;
    return edge.twistiness >= floor;
  });
  return contiguousRuns(highIdx);
}

/**
 * Twistiness-weighted length of the scenic path between two distances.
 * Used so spare gap-coverage pins prefer high-twist canyons over straight
 * primary/trunk segments of similar raw length (name-free).
 */
function gapTwistWeightedLength(
  path: GraphPath,
  edgeRanges: EdgeDistanceRange[],
  fromDist: number,
  toDist: number
): number {
  let weighted = 0;
  for (let idx = 0; idx < path.edges.length; idx++) {
    const range = edgeRanges[idx];
    if (!range) continue;
    if (range.endDistance <= fromDist || range.startDistance >= toDist) continue;
    const overlapStart = Math.max(range.startDistance, fromDist);
    const overlapEnd = Math.min(range.endDistance, toDist);
    const overlap = overlapEnd - overlapStart;
    if (overlap <= 0) continue;
    const edge = path.edges[idx];
    const fraction =
      range.endDistance > range.startDistance
        ? overlap / (range.endDistance - range.startDistance)
        : 1;
    weighted += stretchScore(edge) * fraction;
  }
  return weighted;
}

/**
 * Midpoint of the highest-twist contiguous canyon-class sub-run inside a
 * gap, falling back to the geometric midpoint. Name-free.
 */
function twistiestGapTarget(
  path: GraphPath,
  edgeRanges: EdgeDistanceRange[],
  fromDist: number,
  toDist: number
): number {
  const geometricMid = fromDist + (toDist - fromDist) / 2;
  let bestScore = 0;
  let bestMid = geometricMid;
  const inGap: number[] = [];
  path.edges.forEach((edge, idx) => {
    const range = edgeRanges[idx];
    if (!range) return;
    if (range.endDistance <= fromDist || range.startDistance >= toDist) return;
    if (isCanyonClass(edge)) inGap.push(idx);
  });
  for (const run of contiguousRuns(inGap)) {
    const start = Math.max(edgeRanges[run[0]]?.startDistance ?? fromDist, fromDist);
    const end = Math.min(
      edgeRanges[run[run.length - 1]]?.endDistance ?? toDist,
      toDist
    );
    if (end - start < PREFERRED_EDGE_LENGTH_METERS) continue;
    const score = gapTwistWeightedLength(path, edgeRanges, start, end);
    if (score > bestScore) {
      bestScore = score;
      bestMid = start + (end - start) / 2;
    }
  }
  return bestMid;
}

/**
 * Place a coverage pin in any consecutive pin gap whose twistiness-weighted
 * length meets LARGE_GAP_COVERAGE_METERS (including start→first and last→end),
 * preferring the twistiest sub-run inside the gap. Fills ~21–41 km Couser /
 * Mulholland / West-Potrero holes when spare pins remain.
 */
function ensureLargeGapCoveragePins(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[]
): void {
  // Iterate until no oversized twisty canyon gap remains or the budget is full.
  while (pins.length < MAX_WAYPOINTS) {
    const anchors = [
      { distanceAlong: 0 },
      ...pins.map(p => ({ distanceAlong: p.distanceAlong })),
      { distanceAlong: totalLength },
    ];
    let bestWeighted = 0;
    let bestFrom = 0;
    let bestTo = 0;
    let bestCandidates: number[] = [];
    for (let i = 0; i < anchors.length - 1; i++) {
      const from = anchors[i].distanceAlong;
      const to = anchors[i + 1].distanceAlong;
      const rawGap = to - from;
      if (rawGap < LARGE_GAP_COVERAGE_METERS * 0.75) continue;

      // Canyon-class edges only — never pin motorway/trunk bridges. A unique-
      // corridor pin at the *end* of a long run must not blank the whole run
      // (Rice Canyon must not suppress Couser; Mulholland must not suppress
      // Latigo→Mulholland mid). Only skip edges already near a unique pin.
      const uniquePinDistances = pins
        .filter(p => p.protectReason === 'unique_corridor')
        .map(p => p.distanceAlong);
      const candidates: number[] = [];
      path.edges.forEach((edge, idx) => {
        const range = edgeRanges[idx];
        if (!range) return;
        if (range.endDistance <= from || range.startDistance >= to) return;
        if (!isCanyonClass(edge)) return;
        const mid = (range.startDistance + range.endDistance) / 2;
        if (
          uniquePinDistances.some(
            d => Math.abs(mid - d) < SAME_RUN_MIN_SEPARATION_METERS
          )
        ) {
          return;
        }
        candidates.push(idx);
      });
      if (candidates.length === 0) continue;

      const weighted = gapTwistWeightedLength(path, edgeRanges, from, to);
      // Require either raw length ≥ threshold OR a high-twist weighted score
      // that clears the same bar (twisty 20 km canyon beats straight 30 km).
      const qualifies =
        rawGap >= LARGE_GAP_COVERAGE_METERS ||
        weighted >= LARGE_GAP_COVERAGE_METERS * 2;
      if (!qualifies) continue;
      if (weighted > bestWeighted) {
        bestWeighted = weighted;
        bestFrom = from;
        bestTo = to;
        bestCandidates = candidates;
      }
    }
    if (bestWeighted <= 0 || bestTo <= bestFrom || bestCandidates.length === 0) {
      break;
    }

    let bestMid = twistiestGapTarget(path, edgeRanges, bestFrom, bestTo);
    const gapSkipMeters = bestTo - bestFrom;
    if (tooCloseToEndpoints(bestMid, totalLength, gapSkipMeters)) {
      bestMid = Math.min(
        Math.max(bestMid, startClearanceMetersForSkip(gapSkipMeters) + 500),
        totalLength - END_ENDPOINT_CLEARANCE_METERS - 500
      );
    }

    const nearMid = bestCandidates.filter(idx => {
      const range = edgeRanges[idx]!;
      return (
        range.endDistance >= bestMid - PIN_SEARCH_WINDOW_METERS * 2 &&
        range.startDistance <= bestMid + PIN_SEARCH_WINDOW_METERS * 2
      );
    });
    const searchIdx = nearMid.length > 0 ? nearMid : bestCandidates;

    // If this contiguous canyon-class run already has a unique-corridor pin
    // (often at the far end), fill the mid-run hole as divergence — never
    // stack a second canyon-lock reason on the same run.
    const searchSet = new Set(searchIdx);
    const sameRunHasUnique = findCanyonClassRuns(path).some(run => {
      const runSet = new Set(run);
      if (![...searchSet].some(i => runSet.has(i))) return false;
      return pins.some(
        p => runSet.has(p.edgeIndex) && p.protectReason === 'unique_corridor'
      );
    });

    const before = pins.length;
    if (!sameRunHasUnique) {
      placeProtectedUniqueLockPin(
        path,
        polyline,
        cumulative,
        edgeRanges,
        searchIdx,
        bestMid,
        pins,
        totalLength,
        junctions,
        'canyon',
        MAX_WAYPOINTS,
        MIN_PIN_SEPARATION_METERS
      );
    }
    if (pins.length === before) {
      // Fallback / mid-run-with-unique: unprotected divergence pin.
      const pin = pickJunctionSafePin(
        path,
        polyline,
        cumulative,
        edgeRanges,
        searchIdx,
        bestMid,
        pins,
        totalLength,
        junctions
      );
      if (!pin || isDuplicatePin(pin, pins, polyline)) break;
      pin.placementReason = 'divergence';
      pins.push(pin);
      pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
    }
  }
}

/**
 * When two non-via pins sit closer than SAME_RUN_MIN_SEPARATION_METERS on the
 * same contiguous high-twist canyon run, drop the denser non-protected (or,
 * when another large twisty gap still exists, a later canyon lock) so spare
 * budget can cover the unpinned stretch. Keeps 2–3 well-spaced locks on
 * Lyons Valley–class canyons without 2.4 km stacks. Never drops a pin whose
 * removal would open a large skipped scenic stretch (Highland Valley
 * load-bearing regression). Name-free.
 */
function rebalanceSameRunPinSpacing(
  path: GraphPath,
  graph: RoadGraph,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  avoidHighways: boolean
): void {
  const highTwistRuns = findCanyonClassRuns(path).flatMap(run =>
    highTwistSubRuns(path, run, MIN_CANYON_LOCK_EDGE_TWISTINESS)
  );
  if (highTwistRuns.length === 0 || pins.length < 2) return;

  const hasLargeExternalGap = (() => {
    const anchors = [
      0,
      ...pins.map(p => p.distanceAlong),
      totalLength,
    ];
    for (let i = 0; i < anchors.length - 1; i++) {
      const from = anchors[i];
      const to = anchors[i + 1];
      if (to - from < LARGE_GAP_COVERAGE_METERS * 0.75) continue;
      if (gapTwistWeightedLength(path, edgeRanges, from, to) >= LARGE_GAP_COVERAGE_METERS) {
        return true;
      }
    }
    return false;
  })();

  let changed = true;
  while (changed) {
    changed = false;
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
    for (const run of highTwistRuns) {
      const edgeSet = new Set(run);
      const onRun = pins
        .map((p, idx) => ({ p, idx }))
        .filter(
          ({ p }) =>
            edgeSet.has(p.edgeIndex) &&
            p.protectReason !== 'via' &&
            p.protectReason !== 'spur_entrance'
        );
      for (let i = 0; i < onRun.length - 1; i++) {
        const a = onRun[i];
        const b = onRun[i + 1];
        if (b.p.distanceAlong - a.p.distanceAlong >= SAME_RUN_MIN_SEPARATION_METERS) {
          continue;
        }
        // Always prefer dropping unprotected densify stacks. Only drop a
        // protected canyon lock when another large twisty gap still needs a
        // spare pin (Lyons keeps its 2–3 locks otherwise).
        let dropIdx = -1;
        if (!b.p.protected) dropIdx = b.idx;
        else if (!a.p.protected) dropIdx = a.idx;
        else if (
          hasLargeExternalGap &&
          (b.p.protectReason === 'canyon' || a.p.protectReason === 'canyon')
        ) {
          dropIdx = b.p.protectReason === 'canyon' ? b.idx : a.idx;
        }
        if (dropIdx < 0) continue;
        const runLen = runLengthMeters(path, run);
        const remainingOnRun = onRun.length - 1;
        if (runLen >= 20000 && remainingOnRun < 2) continue;
        // Load-bearing guard: do not drop a pin whose removal opens a large
        // skipped scenic stretch (Bird Rock Opt 1 Highland Valley).
        if (
          pinRemovalOpensLargeSkip(
            path,
            graph,
            pins,
            dropIdx,
            avoidHighways,
            REBALANCE_LOAD_BEARING_SKIP_METERS
          )
        ) {
          continue;
        }
        pins.splice(dropIdx, 1);
        changed = true;
        break;
      }
      if (changed) break;
    }
  }

  // After freeing slots, try once more to cover remaining large twisty gaps.
  if (hasLargeExternalGap && pins.length < MAX_WAYPOINTS) {
    ensureLargeGapCoveragePins(
      path,
      polyline,
      cumulative,
      edgeRanges,
      pins,
      totalLength,
      junctions
    );
  }
}

/**
 * True when removing `pins[dropIdx]` would leave a consecutive anchor interval
 * whose fastest path skips more than `thresholdMeters` of scenic length.
 * Pins must be sorted by distanceAlong.
 */
function pinRemovalOpensLargeSkip(
  path: GraphPath,
  graph: RoadGraph,
  pins: DivergencePin[],
  dropIdx: number,
  avoidHighways: boolean,
  thresholdMeters: number
): boolean {
  if (dropIdx < 0 || dropIdx >= pins.length) return false;
  const prev = dropIdx > 0 ? pins[dropIdx - 1] : null;
  const next = dropIdx < pins.length - 1 ? pins[dropIdx + 1] : null;
  const fromNodeId = prev ? prev.anchorNodeId : path.nodeIds[0];
  const toNodeId = next ? next.anchorNodeId : path.nodeIds[path.nodeIds.length - 1];
  const fromNodeIndex = prev ? prev.edgeIndex + 1 : 0;
  const toNodeIndex = next ? next.edgeIndex + 1 : path.edges.length;
  const skipped = skippedScenicMetersBetween(
    path,
    graph,
    fromNodeId,
    toNodeId,
    fromNodeIndex,
    toNodeIndex,
    avoidHighways
  );
  return skipped >= thresholdMeters;
}

/** Raw meters of scenic-path edges that findFastestPath skips between two nodes. */
function skippedScenicMetersBetween(
  path: GraphPath,
  graph: RoadGraph,
  fromNodeId: number,
  toNodeId: number,
  fromNodeIndex: number,
  toNodeIndex: number,
  avoidHighways: boolean
): number {
  if (fromNodeIndex >= toNodeIndex) return 0;
  const fastest = findFastestPath(graph, fromNodeId, toNodeId, { avoidHighways });
  if (!fastest) return 0;
  const fastestIds = new Set(fastest.edges.map(e => e.id));
  let skipped = 0;
  for (let edgeIndex = fromNodeIndex; edgeIndex < toNodeIndex; edgeIndex++) {
    const edge = path.edges[edgeIndex];
    if (!fastestIds.has(edge.id)) skipped += edge.lengthMeters;
  }
  return skipped;
}

interface PinIntervalGap {
  fromNodeId: number;
  toNodeId: number;
  fromNodeIndex: number;
  toNodeIndex: number;
  fromDistance: number;
  toDistance: number;
  skippedScenicMeters: number;
  twistyGapMeters: number;
  score: number;
  /** Best edge indices to host a new pin inside this interval. */
  targetEdgeIndices: number[];
  targetDistance: number;
}

/**
 * Unified gap score for an anchor interval: detected fastest-path skips and
 * long unpinned twisty corridors (local fastest may still agree) compete so
 * Couser / Mulholland skips and West-Potrero–class holes both beat minor peels.
 */
function measurePinIntervalGap(
  path: GraphPath,
  graph: RoadGraph,
  edgeRanges: EdgeDistanceRange[],
  from: PathAnchor,
  to: PathAnchor,
  totalLength: number,
  avoidHighways: boolean,
  alreadyPinnedEdges: Set<number>
): PinIntervalGap | null {
  const toDistance = Number.isFinite(to.distanceAlong) ? to.distanceAlong : totalLength;
  const fromDistance = from.distanceAlong;
  if (from.nodeIndex >= to.nodeIndex || toDistance <= fromDistance) return null;

  const scenicEdgeIndices: number[] = [];
  for (let edgeIndex = from.nodeIndex; edgeIndex < to.nodeIndex; edgeIndex++) {
    if (!alreadyPinnedEdges.has(edgeIndex)) scenicEdgeIndices.push(edgeIndex);
  }
  if (scenicEdgeIndices.length === 0) return null;

  const fastest = findFastestPath(graph, from.nodeId, to.nodeId, { avoidHighways });
  const fastestIds = new Set(fastest?.edges.map(e => e.id) ?? []);
  const skippedIndices = scenicEdgeIndices.filter(
    idx => !fastestIds.has(path.edges[idx].id)
  );
  let skippedScenicMeters = 0;
  for (const idx of skippedIndices) {
    skippedScenicMeters += path.edges[idx].lengthMeters;
  }

  // Twisty unpinned canyon-class length inside the raw gap (West Potrero).
  let twistyGapMeters = 0;
  const canyonInGap: number[] = [];
  for (const idx of scenicEdgeIndices) {
    const edge = path.edges[idx];
    if (!isCanyonClass(edge)) continue;
    if (edge.twistiness < MIN_PROTECTED_CANYON_TWISTINESS) continue;
    twistyGapMeters += edge.lengthMeters;
    canyonInGap.push(idx);
  }

  const score = Math.max(
    skippedScenicMeters,
    twistyGapMeters * OPTIMIZE_TWISTY_GAP_WEIGHT
  );

  // Prefer mid of the largest skipped run; else mid of the twistiest canyon run.
  let targetEdgeIndices: number[] = [];
  let targetDistance = fromDistance + (toDistance - fromDistance) / 2;
  if (skippedIndices.length > 0) {
    let bestRun: number[] = [];
    let bestLen = 0;
    for (const run of contiguousRuns(skippedIndices)) {
      const len = run.reduce((s, i) => s + path.edges[i].lengthMeters, 0);
      if (len > bestLen) {
        bestLen = len;
        bestRun = run;
      }
    }
    targetEdgeIndices = bestRun;
  } else if (canyonInGap.length > 0) {
    let bestRun: number[] = [];
    let bestScore = 0;
    for (const run of contiguousRuns(canyonInGap)) {
      const scored = scoreStretch(path, run);
      if (scored.weightedLength > bestScore) {
        bestScore = scored.weightedLength;
        bestRun = run;
      }
    }
    targetEdgeIndices = bestRun;
  }
  if (targetEdgeIndices.length === 0) {
    targetEdgeIndices = scenicEdgeIndices;
  }
  const firstRange = edgeRanges[targetEdgeIndices[0]];
  const lastRange = edgeRanges[targetEdgeIndices[targetEdgeIndices.length - 1]];
  if (firstRange && lastRange) {
    targetDistance = (firstRange.startDistance + lastRange.endDistance) / 2;
  }

  return {
    fromNodeId: from.nodeId,
    toNodeId: to.nodeId,
    fromNodeIndex: from.nodeIndex,
    toNodeIndex: to.nodeIndex,
    fromDistance,
    toDistance,
    skippedScenicMeters,
    twistyGapMeters,
    score,
    targetEdgeIndices,
    targetDistance,
  };
}

function findWorstPinIntervalGap(
  path: GraphPath,
  graph: RoadGraph,
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  avoidHighways: boolean
): PinIntervalGap | null {
  const anchors = buildAnchors(path, pins);
  const alreadyPinned = new Set(pins.map(p => p.edgeIndex));
  let best: PinIntervalGap | null = null;
  for (let i = 0; i < anchors.length - 1; i++) {
    const gap = measurePinIntervalGap(
      path,
      graph,
      edgeRanges,
      anchors[i],
      anchors[i + 1],
      totalLength,
      avoidHighways,
      alreadyPinned
    );
    if (!gap) continue;
    if (!best || gap.score > best.score) best = gap;
  }
  return best;
}

/**
 * Marginal cost of removing `pins[idx]`: gap score of the merged neighbor
 * interval. Via / far-entrance pins are never evictable (callers filter).
 */
function pinRemovalCost(
  path: GraphPath,
  graph: RoadGraph,
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  idx: number,
  totalLength: number,
  avoidHighways: boolean
): number {
  const remaining = pins.filter((_, i) => i !== idx);
  const alreadyPinned = new Set(remaining.map(p => p.edgeIndex));
  const prev = idx > 0 ? pins[idx - 1] : null;
  const next = idx < pins.length - 1 ? pins[idx + 1] : null;
  const from: PathAnchor = prev
    ? {
        nodeIndex: prev.edgeIndex + 1,
        nodeId: prev.anchorNodeId,
        distanceAlong: prev.distanceAlong,
      }
    : { nodeIndex: 0, nodeId: path.nodeIds[0], distanceAlong: 0 };
  const to: PathAnchor = next
    ? {
        nodeIndex: next.edgeIndex + 1,
        nodeId: next.anchorNodeId,
        distanceAlong: next.distanceAlong,
      }
    : {
        nodeIndex: path.edges.length,
        nodeId: path.nodeIds[path.nodeIds.length - 1],
        distanceAlong: totalLength,
      };
  const gap = measurePinIntervalGap(
    path,
    graph,
    edgeRanges,
    from,
    to,
    totalLength,
    avoidHighways,
    alreadyPinned
  );
  return gap?.score ?? 0;
}

function isEvictableOptimizePin(pin: DivergencePin): boolean {
  return pin.protectReason !== 'via' && pin.protectReason !== 'spur_entrance';
}

/**
 * Final global pin reallocation. Covers remaining large skipped / twisty gaps
 * with spare slots, or at 9/9 swaps the weakest evictable pin (divergence,
 * unique-corridor, or canyon-lock — never via / far-entrance) for a strictly
 * worse hole. Bounded + hysteretic so it converges without oscillation.
 */
export function optimizePinAllocation(
  path: GraphPath,
  graph: RoadGraph,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  avoidHighways: boolean
): void {
  for (let iter = 0; iter < OPTIMIZE_MAX_ITERATIONS; iter++) {
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
    const bestGap = findWorstPinIntervalGap(
      path,
      graph,
      edgeRanges,
      pins,
      totalLength,
      avoidHighways
    );
    if (!bestGap) break;
    if (
      bestGap.skippedScenicMeters < OPTIMIZE_SKIP_STOP_METERS &&
      bestGap.twistyGapMeters < OPTIMIZE_TWISTY_STOP_METERS
    ) {
      break;
    }

    const placeInGap = (): DivergencePin | null => {
      const stretch: SkippedStretch = {
        edgeIndices: bestGap.targetEdgeIndices,
        weightedLength: bestGap.score,
        rawLength: bestGap.toDistance - bestGap.fromDistance,
      };
      if (
        !stretchCanHostPin(
          path,
          stretch.edgeIndices,
          pins,
          MIN_PIN_SEPARATION_METERS,
          totalLength
        )
      ) {
        return null;
      }
      return placePinOnStretch(
        path,
        polyline,
        cumulative,
        edgeRanges,
        stretch,
        pins,
        totalLength,
        junctions,
        MIN_PIN_SEPARATION_METERS
      );
    };

    if (pins.length < MAX_WAYPOINTS) {
      const pin = placeInGap();
      if (!pin) break;
      pin.placementReason = pin.placementReason ?? 'divergence';
      pins.push(pin);
      pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
      continue;
    }

    // Full budget: find the weakest evictable pin and swap if the hole is
    // clearly worse (hysteresis).
    let weakestIdx = -1;
    let weakestCost = Infinity;
    for (let i = 0; i < pins.length; i++) {
      if (!isEvictableOptimizePin(pins[i])) continue;
      const cost = pinRemovalCost(
        path,
        graph,
        edgeRanges,
        pins,
        i,
        totalLength,
        avoidHighways
      );
      if (cost < weakestCost) {
        weakestCost = cost;
        weakestIdx = i;
      }
    }
    if (weakestIdx < 0) break;
    if (bestGap.score <= weakestCost * OPTIMIZE_SWAP_HYSTERESIS) break;

    // Evict then place — if placement fails, restore the evicted pin.
    const evicted = pins.splice(weakestIdx, 1)[0];
    const pin = placeInGap();
    if (!pin) {
      pins.push(evicted);
      pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
      break;
    }
    // Avoid no-op swaps that land on the same edge we just vacated.
    if (
      Math.abs(pin.distanceAlong - evicted.distanceAlong) < MIN_PIN_SEPARATION_METERS
    ) {
      pins.push(evicted);
      pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
      break;
    }
    pin.placementReason = 'divergence';
    pins.push(pin);
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
  }
}

/**
 * Place a mid-spur coverage pin when the destination spur (far entrance →
 * destination) is twisty, longer than ~5 km, and either a faster parallel
 * exists or spare pin slots remain — so Google actually drives Wynola-class
 * final legs instead of skipping onto the parallel primary.
 */
function ensureDestinationSpurMidCoverage(
  path: GraphPath,
  spur: ScenicSpur,
  graph: RoadGraph,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  avoidHighways: boolean
): void {
  const entranceNodeIndex = path.nodeIds.indexOf(spur.entranceNodeId);
  if (entranceNodeIndex < 0) return;

  const entranceDistance = distanceAlongAtNodeIndex(edgeRanges, entranceNodeIndex);
  if (entranceDistance === null || entranceDistance <= 0) return;

  const spurEdgeIndices: number[] = [];
  let spurLength = 0;
  let twistSum = 0;
  for (let i = entranceNodeIndex; i < path.edges.length; i++) {
    const edge = path.edges[i];
    if (!spur.edgeIds.has(edge.id)) {
      if (spurEdgeIndices.length > 0) break;
      continue;
    }
    spurEdgeIndices.push(i);
    spurLength += edge.lengthMeters;
    twistSum += edge.twistiness * edge.lengthMeters;
  }
  if (spurLength < MIN_MID_SPUR_COVERAGE_METERS || spurEdgeIndices.length === 0) {
    return;
  }
  const avgTwist = twistSum / spurLength;
  if (avgTwist < MIN_PROTECTED_CANYON_TWISTINESS) return;

  // Already have a pin in the middle half of the spur (beyond early entrance).
  const midStart =
    entranceDistance + Math.max(800, spurLength * SPUR_EARLY_LOCK_FRACTION);
  const midEnd = entranceDistance + spurLength * 0.85;
  if (
    pins.some(
      p =>
        spur.edgeIds.has(path.edges[p.edgeIndex]?.id) &&
        p.distanceAlong >= midStart &&
        p.distanceAlong <= midEnd
    )
  ) {
    return;
  }

  // Need spare slots, or evidence that a faster parallel would skip the spur.
  const endNodeId = path.nodeIds[path.nodeIds.length - 1];
  const fastest = findFastestPath(graph, spur.entranceNodeId, endNodeId, {
    avoidHighways,
  });
  const fastestIds = new Set(fastest?.edges.map(e => e.id) ?? []);
  const skippedSpurMeters = spurEdgeIndices
    .filter(idx => !fastestIds.has(path.edges[idx].id))
    .reduce((sum, idx) => sum + path.edges[idx].lengthMeters, 0);
  const fastestSkipsSpur = skippedSpurMeters >= MIN_MID_SPUR_COVERAGE_METERS * 0.5;
  const hasSpare = pins.length < MAX_WAYPOINTS;
  if (!hasSpare && !fastestSkipsSpur) return;
  if (!hasSpare) {
    if (!dropPinForCap(pins, 'canyon')) return;
  }

  const targetDistance = entranceDistance + spurLength * 0.55;
  if (tooCloseToEndpoints(targetDistance, totalLength)) return;

  const pin = pickJunctionSafePin(
    path,
    polyline,
    cumulative,
    edgeRanges,
    spurEdgeIndices,
    targetDistance,
    pins,
    totalLength,
    junctions
  );
  if (!pin || isDuplicatePin(pin, pins, polyline)) return;

  // Protect lightly as canyon so prune cannot strip the only mid-spur lock.
  pin.protected = true;
  pin.protectReason = 'canyon';
  pin.placementReason = 'densify';
  pins.push(pin);
  pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
}


/**
 * Place additional mid-edge pins along long canyon-class runs so Google stays
 * glued to the corridor even when our avoid=highways travel-time model already
 * agrees with the scenic path (and divergence therefore stops early).
 * These densify pins are unprotected — prune may thin them once protected
 * canyon locks already hold the corridor.
 */
function ensureCanyonCoveragePins(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  coverageSpacingMeters: number = CANYON_COVERAGE_SPACING_METERS
): void {
  // Densify only high-twist sub-runs (same filter as canyon locks) so mild
  // suburban secondaries chained onto a canyon never soak densify pins.
  const densifyRuns = findCanyonClassRuns(path).flatMap(run =>
    highTwistSubRuns(path, run, MIN_CANYON_LOCK_EDGE_TWISTINESS)
  );
  for (const run of densifyRuns) {
    if (pins.length >= MAX_WAYPOINTS) break;
    if (runLengthMeters(path, run) < MIN_PROTECTED_CANYON_METERS) continue;
    if (runTwistiness(path, run) < MIN_PROTECTED_CANYON_TWISTINESS) continue;
    const runStart = edgeRanges[run[0]]?.startDistance ?? 0;
    const runEnd = edgeRanges[run[run.length - 1]]?.endDistance ?? 0;
    const runLength = runEnd - runStart;
    if (runLength < coverageSpacingMeters) continue;

    // Target distances along the polyline at even spacing inside the run,
    // staying clear of endpoints so we don't fight junction ambiguity.
    const targets: number[] = [];
    for (
      let d = runStart + coverageSpacingMeters / 2;
      d < runEnd - coverageSpacingMeters / 4;
      d += coverageSpacingMeters
    ) {
      targets.push(d);
    }

    const edgeSet = new Set(run);
    for (const targetDistance of targets) {
      if (pins.length >= MAX_WAYPOINTS) break;
      // Widen spacing vs other pins already on this same high-twist run so
      // densify does not stack ~2.4 km from a canyon lock (Lyons Valley).
      const onRunPins = pins.filter(p => edgeSet.has(p.edgeIndex));
      if (
        onRunPins.some(
          p => Math.abs(p.distanceAlong - targetDistance) < SAME_RUN_MIN_SEPARATION_METERS
        )
      ) {
        continue;
      }
      const pin = pickJunctionSafePin(
        path,
        polyline,
        cumulative,
        edgeRanges,
        run,
        targetDistance,
        pins,
        totalLength,
        junctions,
        SAME_RUN_MIN_SEPARATION_METERS
      );
      if (pin && !isDuplicatePin(pin, pins, polyline)) {
        pin.placementReason = pin.placementReason ?? 'densify';
        pins.push(pin);
        pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
      }
    }
  }
}

/**
 * Iteratively remove mid-corridor intermediate pins (last→first) when the
 * fastest avoid=highways path between a pin's neighboring *pins* still
 * follows the scenic corridor within SKIP_TOLERANCE_WEIGHTED_METERS.
 *
 * Candidates must have other pins on both sides (not route start/end) — that
 * thins redundant mid-canyon densification (coverage or repeat divergence
 * anchors) while preserving outermost approach/spur locks that Google may
 * need even when our travel-time model already agrees. Protected destination-
 * spur entrance locks are never removed.
 *
 * Name-free: graph topology, edge IDs, and OSM highway class only. Retained
 * pins stay a subset of junction-cleared placements (≥200 m).
 */
export function pruneRedundantPins(
  path: GraphPath,
  graph: RoadGraph,
  pins: DivergencePin[],
  avoidHighways: boolean
): void {
  let removed = true;
  while (removed && pins.length > 0) {
    removed = false;
    for (let i = pins.length - 1; i >= 0; i--) {
      if (pins[i].protected) continue;
      // Outermost pins (neighboring start or end) are not mid-corridor.
      if (i === 0 || i === pins.length - 1) continue;
      if (canRemovePin(path, graph, pins, i, avoidHighways)) {
        pins.splice(i, 1);
        removed = true;
        break; // restart from the end after each removal
      }
    }
  }
}

/**
 * Contiguous runs of this path's edges that do not appear on any earlier
 * selected option, restricted to corridor highway classes. Name-free: edge
 * IDs and OSM highway class only.
 */
export function findUniqueCorridorRuns(
  path: GraphPath,
  priorPaths: GraphPath[]
): number[][] {
  if (priorPaths.length === 0) return [];
  const priorIds = new Set(priorPaths.flatMap(p => p.edges.map(e => e.id)));
  const uniqueIdx: number[] = [];
  path.edges.forEach((edge, index) => {
    if (priorIds.has(edge.id)) return;
    if (!UNIQUE_CORRIDOR_HIGHWAYS.has(edge.highway)) return;
    uniqueIdx.push(index);
  });
  return contiguousRuns(uniqueIdx).filter(run => {
    const meters = run.reduce((sum, idx) => sum + path.edges[idx].lengthMeters, 0);
    return meters >= MIN_UNIQUE_CORRIDOR_METERS;
  });
}

function runLengthMeters(path: GraphPath, run: number[]): number {
  return run.reduce((sum, idx) => sum + path.edges[idx].lengthMeters, 0);
}

/**
 * Lock the longest unique corridor stretch of a diverse alternative so Google
 * Maps cannot fall back to an earlier option. Places a junction-cleared pin
 * near the midpoint (plus extra locks when the stretch exceeds 20 km) and
 * marks those pins protected so pruning cannot drop them.
 */
function ensureUniqueCorridorLocks(
  path: GraphPath,
  priorPaths: GraphPath[],
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[]
): void {
  const runs = findUniqueCorridorRuns(path, priorPaths);
  if (runs.length === 0) return;

  const longest = runs.reduce((best, run) =>
    runLengthMeters(path, run) > runLengthMeters(path, best) ? run : best
  );
  const length = runLengthMeters(path, longest);
  const startDist = edgeRanges[longest[0]]?.startDistance ?? 0;
  const endDist = edgeRanges[longest[longest.length - 1]]?.endDistance ?? startDist;
  if (!Number.isFinite(startDist) || !Number.isFinite(endDist) || endDist <= startDist) {
    return;
  }

  // Lean unique locks, but cover the far third of a very long unique
  // corridor (Bird Rock Option 2 CA-79→CA-76) so 80+ km tails are not bare.
  const fractions =
    length > VERY_LONG_UNIQUE_CORRIDOR_METERS
      ? [0.25, 0.5, 0.75]
      : length > LONG_UNIQUE_SECOND_LOCK_METERS
        ? [0.33, 0.67]
        : length > LONG_UNIQUE_CORRIDOR_METERS
          ? [0.5]
          : [0.5];
  for (const fraction of fractions) {
    const targetDistance = startDist + (endDist - startDist) * fraction;
    placeProtectedUniqueLockPin(
      path,
      polyline,
      cumulative,
      edgeRanges,
      longest,
      targetDistance,
      pins,
      totalLength,
      junctions,
      'unique_corridor',
      MAX_WAYPOINTS,
      MIN_PROTECTED_CORRIDOR_SEPARATION_METERS
    );
  }
}

function placeProtectedUniqueLockPin(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  candidateEdgeIndices: number[],
  targetDistance: number,
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  protectReason: PinProtectReason = 'unique_corridor',
  pinBudget: number = MAX_WAYPOINTS,
  minSeparationMeters: number = MIN_PIN_SEPARATION_METERS
): void {
  // Same contiguous corridor run within lean separation: never stack
  // unique-corridor + canyon-lock on the same road a few km apart — promote
  // in place. Farther spaced locks on a long unique stretch may still add.
  const onSameRunNear = pins.find(
    p =>
      candidateEdgeIndices.includes(p.edgeIndex) &&
      Math.abs(p.distanceAlong - targetDistance) < MIN_PROTECTED_CORRIDOR_SEPARATION_METERS
  );
  if (onSameRunNear && protectReason === 'unique_corridor') {
    onSameRunNear.protected = true;
    if (
      onSameRunNear.protectReason !== 'spur_entrance' &&
      onSameRunNear.protectReason !== 'via'
    ) {
      onSameRunNear.protectReason = 'unique_corridor';
      onSameRunNear.placementReason = 'unique_corridor';
    }
    return;
  }
  if (onSameRunNear && protectReason === 'canyon') {
    // Promote an existing divergence pin on this stretch to a protected
    // canyon lock (counts toward the canyon-lock cap). Never demote via/spur.
    if (
      onSameRunNear.protectReason === 'spur_entrance' ||
      onSameRunNear.protectReason === 'via'
    ) {
      return;
    }
    if (
      onSameRunNear.protectReason === 'unique_corridor' ||
      onSameRunNear.placementReason === 'divergence' ||
      !onSameRunNear.protectReason
    ) {
      onSameRunNear.protected = true;
      if (onSameRunNear.protectReason !== 'unique_corridor') {
        onSameRunNear.protectReason = 'canyon';
        onSameRunNear.placementReason = 'canyon';
      }
      return;
    }
  }

  const already = pins.find(
    p =>
      candidateEdgeIndices.includes(p.edgeIndex) &&
      Math.abs(p.distanceAlong - targetDistance) < minSeparationMeters
  );
  if (already) {
    already.protected = true;
    // Never demote a higher-priority spur entrance / via to a canyon lock.
    if (already.protectReason !== 'spur_entrance' && already.protectReason !== 'via') {
      already.protectReason = protectReason;
      already.placementReason = protectReasonToPlacement(protectReason);
    }
    return;
  }

  // Options 2–3 only: avoid stacking a unique-corridor lock on top of an
  // existing canyon lock within ~4.5 km. Option 1 keeps denser canyon locks
  // (Lyons Valley–class ~2 pins / 28 km) under the normal 1.6 km separation.
  if (
    protectReason === 'unique_corridor' ||
    minSeparationMeters >= MIN_PROTECTED_CORRIDOR_SEPARATION_METERS
  ) {
    const nearbyProtected = pins.find(
      p =>
        p.protected &&
        (p.protectReason === 'canyon' ||
          p.protectReason === 'unique_corridor' ||
          p.protectReason === 'spur_entrance' ||
          p.protectReason === 'via') &&
        Math.abs(p.distanceAlong - targetDistance) < MIN_PROTECTED_CORRIDOR_SEPARATION_METERS
    );
    if (nearbyProtected) {
      nearbyProtected.protected = true;
      if (
        nearbyProtected.protectReason !== 'spur_entrance' &&
        nearbyProtected.protectReason !== 'via' &&
        protectReason === 'unique_corridor'
      ) {
        // Promote nearby canyon lock to unique — coverage already satisfied.
        nearbyProtected.protectReason = 'unique_corridor';
        nearbyProtected.placementReason = 'unique_corridor';
        return;
      }
      if (
        nearbyProtected.protectReason !== 'spur_entrance' &&
        nearbyProtected.protectReason !== 'via'
      ) {
        nearbyProtected.protectReason = protectReason;
        nearbyProtected.placementReason = protectReasonToPlacement(protectReason);
      }
      return;
    }
  }

  const pin =
    pickNearTargetSafePin(
      path,
      polyline,
      cumulative,
      edgeRanges,
      candidateEdgeIndices,
      targetDistance,
      pins,
      totalLength,
      junctions
    ) ??
    pickJunctionSafePin(
      path,
      polyline,
      cumulative,
      edgeRanges,
      candidateEdgeIndices,
      targetDistance,
      pins,
      totalLength,
      junctions
    );

  if (!pin) return;

  const nearby = pins.find(
    p => Math.abs(p.distanceAlong - pin!.distanceAlong) < minSeparationMeters
  );
  if (nearby) {
    nearby.protected = true;
    if (nearby.protectReason !== 'spur_entrance' && nearby.protectReason !== 'via') {
      nearby.protectReason = protectReason;
      nearby.placementReason = protectReasonToPlacement(protectReason);
    }
    return;
  }

  if (pins.length >= pinBudget) {
    if (!dropPinForCap(pins, protectReason)) return;
  }

  pin.protected = true;
  pin.protectReason = protectReason;
  pin.placementReason = protectReasonToPlacement(protectReason);
  pins.push(pin);
  pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
}

/**
 * Place protected pins at user force-via nodes so Google Maps visits each stop.
 */
function ensureViaNodePins(
  path: GraphPath,
  viaNodeIds: number[],
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  pins: DivergencePin[],
  totalLength: number
): void {
  for (const viaId of viaNodeIds) {
    const nodeIndex = path.nodeIds.indexOf(viaId);
    if (nodeIndex < 0) continue;

    // Prefer the edge leading into the via (or the outbound edge at start).
    const edgeIndex =
      nodeIndex > 0
        ? Math.min(nodeIndex - 1, path.edges.length - 1)
        : 0;
    if (edgeIndex < 0 || edgeIndex >= path.edges.length) continue;

    // Locate the via node on the polyline by matching the node geometry.
    const viaNodePoint = (() => {
      if (nodeIndex === 0) return polyline[0]?.point;
      const edge = path.edges[nodeIndex - 1];
      if (!edge) return null;
      const entry = path.nodeIds[nodeIndex - 1];
      const oriented = edge.from === entry ? edge.geometry : [...edge.geometry].reverse();
      return oriented[oriented.length - 1] ?? null;
    })();
    if (!viaNodePoint) continue;

    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < polyline.length; i++) {
      const d = calculateDistance(polyline[i].point, viaNodePoint);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }
    const distanceAlong = cumulative[bestIdx];
    if (tooCloseToEndpoints(distanceAlong, totalLength)) {
      // Still force vias near endpoints — Google needs the stop. Soften clearance.
      if (
        distanceAlong < START_ENDPOINT_CLEARANCE_METERS * 0.25 ||
        totalLength - distanceAlong < END_ENDPOINT_CLEARANCE_METERS * 0.25
      ) {
        continue;
      }
    }

    const existing = pins.find(
      p => Math.abs(p.distanceAlong - distanceAlong) < MIN_PIN_SEPARATION_METERS
    );
    if (existing) {
      existing.protected = true;
      existing.protectReason = 'via';
      existing.placementReason = 'via';
      continue;
    }

    if (pins.length >= MAX_WAYPOINTS) {
      if (!dropPinForCap(pins, 'via')) continue;
    }

    pins.push({
      edgeIndex: polyline[bestIdx]?.edgeIndex ?? edgeIndex,
      distanceAlong,
      polylineIndex: bestIdx,
      anchorNodeId: viaId,
      protected: true,
      protectReason: 'via',
      placementReason: 'via',
    });
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
  }
}

/**
 * Free one Google Maps pin slot. Prefer unprotected densify pins; for a
 * spur_entrance placement, also allow dropping a canyon lock. Never drop
 * spur_entrance or unique_corridor locks.
 */
function dropPinForCap(
  pins: DivergencePin[],
  forReason: PinProtectReason
): boolean {
  for (let i = pins.length - 2; i >= 1; i--) {
    if (pins[i].protected) continue;
    pins.splice(i, 1);
    return true;
  }
  for (let i = pins.length - 1; i >= 0; i--) {
    if (pins[i].protected) continue;
    pins.splice(i, 1);
    return true;
  }
  if (
    forReason === 'spur_entrance' ||
    forReason === 'via' ||
    forReason === 'unique_corridor'
  ) {
    for (let i = pins.length - 1; i >= 0; i--) {
      if (pins[i].protectReason === 'canyon') {
        pins.splice(i, 1);
        return true;
      }
    }
  }
  return false;
}

/**
 * True when `pin` actually locks the far entrance — on the through-road
 * approach just before the entrance, or in the first ~25% of the spur —
 * NOT a mid/exit-half canyon pin that merely sits within a few km of the
 * entrance (that still allows a near-side U-turn).
 */
function isSpurEntranceApproachLock(
  pin: DivergencePin,
  path: GraphPath,
  spur: ScenicSpur,
  entranceNodeIndex: number,
  entranceDistance: number
): boolean {
  const edge = path.edges[pin.edgeIndex];
  if (!edge) return false;

  // Through-road approach before the entrance (not on the spur itself).
  if (
    !spur.edgeIds.has(edge.id) &&
    pin.distanceAlong <= entranceDistance &&
    entranceDistance - pin.distanceAlong <= SPUR_APPROACH_LOCK_WINDOW_METERS
  ) {
    return true;
  }

  // Early spur only (first SPUR_EARLY_LOCK_FRACTION of spur length).
  if (!spur.edgeIds.has(edge.id)) return false;
  let spurTotal = 0;
  for (let i = entranceNodeIndex; i < path.edges.length; i++) {
    if (!spur.edgeIds.has(path.edges[i].id)) {
      if (spurTotal > 0) break;
      continue;
    }
    spurTotal += path.edges[i].lengthMeters;
  }
  if (spurTotal <= 0) return false;
  const earlyEnd = entranceDistance + Math.max(800, spurTotal * SPUR_EARLY_LOCK_FRACTION);
  return pin.distanceAlong >= entranceDistance && pin.distanceAlong <= earlyEnd;
}

/**
 * Place (or promote) a junction-cleared pin that locks the far approach into
 * a destination scenic spur. Without this, a pin on the destination half of
 * the spur can be reached from the near side — Google drives past the
 * destination, hits the pin, and U-turns back.
 *
 * Preference order (name-free):
 * 1. Non-spur approach edges within SPUR_APPROACH_LOCK_WINDOW_METERS before
 *    the entrance node (through-road leading into the far junction).
 * 2. Early spur edges in the first SPUR_EARLY_LOCK_FRACTION of spur length
 *    past the entrance (never the destination half).
 *
 * The resulting pin is marked `protected` (`spur_entrance`) so pruning and
 * canyon-lock placement cannot drop it — even under the 9-pin cap.
 */
function ensureDestinationSpurEntranceLock(
  path: GraphPath,
  spur: ScenicSpur,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[]
): void {
  const entranceNodeIndex = path.nodeIds.indexOf(spur.entranceNodeId);
  if (entranceNodeIndex < 0) return;

  const entranceDistance = distanceAlongAtNodeIndex(edgeRanges, entranceNodeIndex);
  if (entranceDistance === null || entranceDistance <= 0) return;

  // Already have a real entrance lock (approach / early spur) — not merely a
  // mid-spur canyon pin that happens to sit within a few km of the mouth.
  if (
    pins.some(p =>
      isSpurEntranceApproachLock(p, path, spur, entranceNodeIndex, entranceDistance)
    )
  ) {
    // Ensure the existing lock is tagged as spur_entrance (highest priority).
    for (const p of pins) {
      if (isSpurEntranceApproachLock(p, path, spur, entranceNodeIndex, entranceDistance)) {
        p.protected = true;
        p.protectReason = 'spur_entrance';
        p.placementReason = 'spur_entrance';
      }
    }
    return;
  }

  // 1) Approach edges immediately before the entrance (not on the spur).
  const approachEdges: number[] = [];
  let walked = 0;
  for (let i = entranceNodeIndex - 1; i >= 0 && walked < SPUR_APPROACH_LOCK_WINDOW_METERS; i--) {
    const edge = path.edges[i];
    if (spur.edgeIds.has(edge.id)) break;
    approachEdges.unshift(i);
    walked += edge.lengthMeters;
  }

  let pin: DivergencePin | null = null;

  if (approachEdges.length > 0) {
    // Sit close to the mouth on the through-road — not the midpoint of a
    // multi-kilometer approach edge (that would leave the junction unlocked).
    const approachStart = edgeRanges[approachEdges[0]]?.startDistance ?? entranceDistance;
    const targetDistance = Math.max(
      approachStart + 200,
      entranceDistance - SPUR_APPROACH_LOCK_OFFSET_METERS
    );
    pin = pickNearTargetSafePin(
      path,
      polyline,
      cumulative,
      edgeRanges,
      approachEdges,
      targetDistance,
      pins,
      totalLength,
      junctions
    );
  }

  // 2) Fallback: first ~25% of the spur past the entrance (far from dest).
  if (!pin) {
    let spurTotal = 0;
    for (let i = entranceNodeIndex; i < path.edges.length; i++) {
      if (!spur.edgeIds.has(path.edges[i].id)) {
        if (spurTotal > 0) break;
        continue;
      }
      spurTotal += path.edges[i].lengthMeters;
    }
    const earlyBudget = Math.max(800, spurTotal * SPUR_EARLY_LOCK_FRACTION);
    const spurEdgeIndices: number[] = [];
    let spurWalked = 0;
    for (let i = entranceNodeIndex; i < path.edges.length; i++) {
      const edge = path.edges[i];
      if (!spur.edgeIds.has(edge.id)) {
        if (spurEdgeIndices.length > 0) break;
        continue;
      }
      spurEdgeIndices.push(i);
      spurWalked += edge.lengthMeters;
      if (spurWalked >= earlyBudget) break;
    }

    if (spurEdgeIndices.length > 0) {
      const earlyStart = edgeRanges[spurEdgeIndices[0]]?.startDistance ?? entranceDistance;
      const targetDistance = earlyStart + Math.min(earlyBudget * 0.5, 1200);
      pin = pickNearTargetSafePin(
        path,
        polyline,
        cumulative,
        edgeRanges,
        spurEdgeIndices,
        targetDistance,
        pins,
        totalLength,
        junctions
      );
    }
  }

  if (!pin) {
    // Last resort: promote an existing pin that is a valid entrance approach
    // lock — never a mid/exit-half canyon pin near the entrance.
    const candidate = pins
      .filter(p =>
        isSpurEntranceApproachLock(p, path, spur, entranceNodeIndex, entranceDistance)
      )
      .sort(
        (a, b) =>
          Math.abs(a.distanceAlong - entranceDistance) -
          Math.abs(b.distanceAlong - entranceDistance)
      )[0];
    if (candidate) {
      candidate.protected = true;
      candidate.protectReason = 'spur_entrance';
      candidate.placementReason = 'spur_entrance';
    }
    return;
  }

  // If a nearby pin already exists, promote it to spur_entrance instead of stacking.
  const nearby = pins.find(
    p => Math.abs(p.distanceAlong - pin!.distanceAlong) < MIN_PIN_SEPARATION_METERS
  );
  if (nearby) {
    nearby.protected = true;
    nearby.protectReason = 'spur_entrance';
    nearby.placementReason = 'spur_entrance';
    return;
  }

  // Make room under the 9-pin cap — may drop a canyon lock; never another spur.
  if (pins.length >= MAX_WAYPOINTS) {
    if (!dropPinForCap(pins, 'spur_entrance')) return;
  }

  pin.protected = true;
  pin.protectReason = 'spur_entrance';
  pin.placementReason = 'spur_entrance';
  pins.push(pin);
  pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
}

/** Path distance at path.nodeIds[nodeIndex] (boundary after edge nodeIndex-1). */
function distanceAlongAtNodeIndex(
  edgeRanges: EdgeDistanceRange[],
  nodeIndex: number
): number | null {
  if (nodeIndex <= 0) return 0;
  const range = edgeRanges[nodeIndex - 1];
  if (!range || range.endDistance < 0 || !Number.isFinite(range.endDistance)) return null;
  return range.endDistance;
}

/**
 * Like pickJunctionSafePin, but prioritizes proximity to `targetDistance`
 * among junction-safe candidates. Used for destination-spur entrance locks
 * where sitting near the mouth matters more than maximizing edge length.
 */
function pickNearTargetSafePin(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  candidateEdgeIndices: number[],
  targetDistance: number,
  existing: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[]
): DivergencePin | null {
  if (tooCloseToEndpoints(targetDistance, totalLength)) {
    return null;
  }

  interface Candidate {
    edgeIndex: number;
    polylineIndex: number;
    distanceAlong: number;
    clearance: number;
    targetDelta: number;
  }

  const candidates: Candidate[] = [];
  for (const edgeIndex of candidateEdgeIndices) {
    const edge = path.edges[edgeIndex];
    const range = edgeRanges[edgeIndex];
    if (!range || range.startIndex < 0 || range.endIndex <= range.startIndex + 1) continue;
    if (edge.highway === 'residential' && edge.twistiness < 2.5) continue;

    for (let i = range.startIndex + 1; i < range.endIndex; i++) {
      const distanceAlong = cumulative[i];
      if (tooCloseToEndpoints(distanceAlong, totalLength)) {
        continue;
      }
      if (existing.some(p => Math.abs(p.distanceAlong - distanceAlong) < MIN_PIN_SEPARATION_METERS)) {
        continue;
      }
      // Stay in a tight window around the requested target.
      if (Math.abs(distanceAlong - targetDistance) > PIN_SEARCH_WINDOW_METERS / 2) continue;

      const clearance = clearanceToJunctions(polyline[i].point, junctions);
      if (clearance < MIN_JUNCTION_CLEARANCE_METERS) continue;

      candidates.push({
        edgeIndex,
        polylineIndex: i,
        distanceAlong,
        clearance,
        targetDelta: Math.abs(distanceAlong - targetDistance),
      });
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    // Closest to target first; break ties with more junction clearance.
    if (Math.abs(a.targetDelta - b.targetDelta) > 40) return a.targetDelta - b.targetDelta;
    return b.clearance - a.clearance;
  });

  const best = candidates[0];
  const entryNode = path.nodeIds[best.edgeIndex];
  const exitNode = path.nodeIds[best.edgeIndex + 1];
  const edge = path.edges[best.edgeIndex];
  const anchorNodeId = edge.from === entryNode || edge.to === exitNode ? exitNode : entryNode;

  return {
    edgeIndex: best.edgeIndex,
    distanceAlong: best.distanceAlong,
    polylineIndex: best.polylineIndex,
    anchorNodeId,
  };
}

/**
 * True when removing pins[index] leaves no meaningful scenic skip between its
 * two neighboring pins (must not be start/end — caller enforces mid-corridor).
 */
function canRemovePin(
  path: GraphPath,
  graph: RoadGraph,
  pins: DivergencePin[],
  index: number,
  avoidHighways: boolean
): boolean {
  const prev = pins[index - 1];
  const next = pins[index + 1];
  if (!prev || !next) return false;

  const from: PathAnchor = {
    nodeIndex: prev.edgeIndex + 1,
    nodeId: prev.anchorNodeId,
    distanceAlong: prev.distanceAlong,
  };
  const to: PathAnchor = {
    nodeIndex: next.edgeIndex + 1,
    nodeId: next.anchorNodeId,
    distanceAlong: next.distanceAlong,
  };
  if (from.nodeIndex >= to.nodeIndex) return true;

  return !hasMeaningfulScenicSkip(path, graph, from, to, avoidHighways);
}

/** Whether avoid=highways fastest(from→to) skips a meaningful scenic stretch. */
function hasMeaningfulScenicSkip(
  path: GraphPath,
  graph: RoadGraph,
  from: PathAnchor,
  to: PathAnchor,
  avoidHighways: boolean
): boolean {
  const scenicEdgeIndices: number[] = [];
  for (let edgeIndex = from.nodeIndex; edgeIndex < to.nodeIndex; edgeIndex++) {
    scenicEdgeIndices.push(edgeIndex);
  }
  if (scenicEdgeIndices.length === 0) return false;

  const fastest = findFastestPath(graph, from.nodeId, to.nodeId, { avoidHighways });
  if (!fastest) {
    // Cannot verify — keep the pin rather than risk peeling off.
    return true;
  }

  const fastestIds = new Set(fastest.edges.map(e => e.id));
  const skipped = scenicEdgeIndices.filter(idx => !fastestIds.has(path.edges[idx].id));
  if (skipped.length === 0) return false;

  for (const run of contiguousRuns(skipped)) {
    if (scoreStretch(path, run).weightedLength >= SKIP_TOLERANCE_WEIGHTED_METERS) {
      return true;
    }
    const canyonRun = run.filter(idx => isCanyonClass(path.edges[idx]));
    for (const sub of contiguousRuns(canyonRun)) {
      if (scoreStretch(path, sub).weightedLength >= SKIP_TOLERANCE_WEIGHTED_METERS) {
        return true;
      }
    }
  }
  return false;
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

/**
 * Snap-risk junctions: degree≥3 nodes that touch a residential/tertiary/
 * unclassified side street. Pure primary/secondary through-junctions are
 * omitted so canyon-mouth anchors near a state route remain placeable.
 */
export function collectJunctionCoordinates(graph: RoadGraph): Coordinates[] {
  const junctions: Coordinates[] = [];
  for (const [nodeId, node] of graph.nodes) {
    const adj = graph.adjacency.get(nodeId) || [];
    if (adj.length < 3) continue;
    const hasSnapRisk = adj.some(({ edgeId }) => {
      const edge = graph.edges.get(edgeId);
      return edge ? SNAP_RISK_HIGHWAYS.has(edge.highway) : false;
    });
    if (hasSnapRisk) {
      junctions.push({ lat: node.lat, lon: node.lon });
    }
  }
  return junctions;
}

export function clearanceToJunctions(point: Coordinates, junctions: Coordinates[]): number {
  let min = Infinity;
  for (const junction of junctions) {
    const d = calculateDistance(point, junction);
    if (d < min) min = d;
  }
  return min;
}

/**
 * Place a pin near `targetDistance` on one of `candidateEdgeIndices`, preferring
 * the midpoint of a long uninterrupted edge with high clearance from degree≥3
 * junctions. Short edges between closely spaced intersections are avoided so
 * Google Maps cannot snap the coordinate onto an adjacent residential street.
 */
export function pickJunctionSafePin(
  path: GraphPath,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  candidateEdgeIndices: number[],
  targetDistance: number,
  existing: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  minSeparationMeters: number = MIN_PIN_SEPARATION_METERS,
  skippedStretchMeters = 0
): DivergencePin | null {
  if (tooCloseToEndpoints(targetDistance, totalLength, skippedStretchMeters)) {
    return null;
  }
  if (existing.some(p => Math.abs(p.distanceAlong - targetDistance) < minSeparationMeters)) {
    return null;
  }

  interface Candidate {
    edgeIndex: number;
    polylineIndex: number;
    distanceAlong: number;
    clearance: number;
    edgeLength: number;
    targetDelta: number;
  }

  const candidates: Candidate[] = [];

  for (const edgeIndex of candidateEdgeIndices) {
    const edge = path.edges[edgeIndex];
    const range = edgeRanges[edgeIndex];
    if (!range || range.startIndex < 0 || range.endIndex <= range.startIndex + 1) continue;
    // Never pin on mild residential stubs paralleling a primary.
    if (edge.highway === 'residential' && edge.twistiness < 2.5) continue;

    const edgeMid = (range.startDistance + range.endDistance) / 2;
    // Only consider edges that overlap the search window around the target,
    // or whose midpoint is the nearest long safe stretch.
    const overlapsWindow =
      range.endDistance >= targetDistance - PIN_SEARCH_WINDOW_METERS &&
      range.startDistance <= targetDistance + PIN_SEARCH_WINDOW_METERS;
    if (!overlapsWindow) continue;

    for (let i = range.startIndex + 1; i < range.endIndex; i++) {
      const distanceAlong = cumulative[i];
      if (tooCloseToEndpoints(distanceAlong, totalLength, skippedStretchMeters)) {
        continue;
      }
      if (existing.some(p => Math.abs(p.distanceAlong - distanceAlong) < minSeparationMeters)) {
        continue;
      }

      // Focus on the geometric midpoint of the edge (max endpoint clearance)
      // and vertices near the requested target when it falls on this edge.
      const nearMid = Math.abs(distanceAlong - edgeMid) <= Math.max(edge.lengthMeters * 0.12, 80);
      const nearTarget = Math.abs(distanceAlong - targetDistance) <= 250;
      if (!nearMid && !nearTarget) continue;

      const clearance = clearanceToJunctions(polyline[i].point, junctions);
      candidates.push({
        edgeIndex,
        polylineIndex: i,
        distanceAlong,
        clearance,
        edgeLength: edge.lengthMeters,
        targetDelta: Math.abs(distanceAlong - targetDistance),
      });
    }
  }

  // If the local window only has short/junction-adjacent edges, widen to every
  // candidate edge's midpoint so we can relocate onto a long clear stretch.
  const hasSafe = candidates.some(c => c.clearance >= MIN_JUNCTION_CLEARANCE_METERS);
  if (!hasSafe) {
    for (const edgeIndex of candidateEdgeIndices) {
      const edge = path.edges[edgeIndex];
      const range = edgeRanges[edgeIndex];
      if (!range || range.startIndex < 0 || range.endIndex <= range.startIndex + 1) continue;
      if (edge.lengthMeters < PREFERRED_EDGE_LENGTH_METERS) continue;
      const edgeMid = (range.startDistance + range.endDistance) / 2;
      for (let i = range.startIndex + 1; i < range.endIndex; i++) {
        const distanceAlong = cumulative[i];
        if (Math.abs(distanceAlong - edgeMid) > Math.max(edge.lengthMeters * 0.12, 80)) continue;
        if (tooCloseToEndpoints(distanceAlong, totalLength, skippedStretchMeters)) {
          continue;
        }
        if (existing.some(p => Math.abs(p.distanceAlong - distanceAlong) < minSeparationMeters)) {
          continue;
        }
        candidates.push({
          edgeIndex,
          polylineIndex: i,
          distanceAlong,
          clearance: clearanceToJunctions(polyline[i].point, junctions),
          edgeLength: edge.lengthMeters,
          targetDelta: Math.abs(distanceAlong - targetDistance),
        });
      }
    }
  }

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aSafe = a.clearance >= MIN_JUNCTION_CLEARANCE_METERS ? 1 : 0;
    const bSafe = b.clearance >= MIN_JUNCTION_CLEARANCE_METERS ? 1 : 0;
    if (aSafe !== bSafe) return bSafe - aSafe;

    // Maximize clearance first among safe candidates — Google snaps aggressively.
    if (Math.abs(a.clearance - b.clearance) > 40) return b.clearance - a.clearance;

    const aLong = a.edgeLength >= PREFERRED_EDGE_LENGTH_METERS ? 1 : 0;
    const bLong = b.edgeLength >= PREFERRED_EDGE_LENGTH_METERS ? 1 : 0;
    if (aLong !== bLong) return bLong - aLong;

    if (Math.abs(a.edgeLength - b.edgeLength) > 200) return b.edgeLength - a.edgeLength;
    return a.targetDelta - b.targetDelta;
  });

  const best = candidates[0];
  // Refuse to place a pin that sits on top of an intersection — better to
  // skip this target than force Google onto a side street.
  if (best.clearance < MIN_JUNCTION_CLEARANCE_METERS) {
    return null;
  }

  const entryNode = path.nodeIds[best.edgeIndex];
  const exitNode = path.nodeIds[best.edgeIndex + 1];
  const edge = path.edges[best.edgeIndex];
  const anchorNodeId = edge.from === entryNode || edge.to === exitNode ? exitNode : entryNode;

  return {
    edgeIndex: best.edgeIndex,
    distanceAlong: best.distanceAlong,
    polylineIndex: best.polylineIndex,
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
  totalLength: number,
  junctions: Coordinates[],
  minSeparationMeters: number = MIN_PIN_SEPARATION_METERS
): DivergencePin | null {
  // Target the geographic midpoint of the skipped stretch, then relocate onto
  // the longest high-clearance edge nearby so we never park on a short edge
  // next to a residential side-street junction.
  const firstRange = edgeRanges[stretch.edgeIndices[0]];
  const lastRange = edgeRanges[stretch.edgeIndices[stretch.edgeIndices.length - 1]];
  if (!firstRange || !lastRange || firstRange.startIndex < 0 || lastRange.endIndex < 0) {
    return null;
  }

  const stretchMidDistance = (firstRange.startDistance + lastRange.endDistance) / 2;
  const skippedMeters = stretch.edgeIndices.reduce(
    (sum, idx) => sum + path.edges[idx].lengthMeters,
    0
  );
  return pickJunctionSafePin(
    path,
    polyline,
    cumulative,
    edgeRanges,
    stretch.edgeIndices,
    stretchMidDistance,
    existing,
    totalLength,
    junctions,
    minSeparationMeters,
    skippedMeters
  );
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

/**
 * Place one junction-safe pin near a distance along the path. Exported for
 * unit tests that assert mid-segment / high-clearance selection.
 */
export function placeSafeWaypointNear(
  path: GraphPath,
  graph: RoadGraph,
  targetDistanceMeters: number
): { coordinates: Coordinates; clearanceMeters: number; edgeLengthMeters: number } | null {
  const polyline = pathToPolyline(path);
  if (polyline.length < 2) return null;

  const cumulative: number[] = [0];
  for (let i = 1; i < polyline.length; i++) {
    cumulative.push(
      cumulative[i - 1] + calculateDistance(polyline[i - 1].point, polyline[i].point)
    );
  }
  const totalLength = cumulative[cumulative.length - 1];
  const edgeRanges = buildEdgeDistanceRanges(path, polyline, cumulative);
  const junctions = collectJunctionCoordinates(graph);
  const allEdges = path.edges.map((_, i) => i);

  const pin = pickJunctionSafePin(
    path,
    polyline,
    cumulative,
    edgeRanges,
    allEdges,
    targetDistanceMeters,
    [],
    totalLength,
    junctions
  );
  if (!pin) return null;

  const coordinates = polyline[pin.polylineIndex].point;
  return {
    coordinates,
    clearanceMeters: clearanceToJunctions(coordinates, junctions),
    edgeLengthMeters: path.edges[pin.edgeIndex].lengthMeters,
  };
}

export type { RoadGraph };
