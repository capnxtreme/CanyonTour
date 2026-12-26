import {
  Coordinates,
  PinPlacementReason,
  SuggestedWaypoint,
} from '../../types';
import {
  RoadGraph,
  GraphEdge,
} from './roadGraph';
import {
  findFastestPath,
  GraphPath,
  RouteProfile,
  scenicPathAvoidsHighways,
} from './graphRouter';
import { calculateDistance, getStrategicRoutingDescription } from './geoUtils';
import { ScenicSpur } from './scenicSpur';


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
 * Stop adding divergence pins once the largest remaining skipped scenic stretch
 * is below this twistiness-weighted length (meters * (1 + twistiness)).
 * Kept tight so long canyon corridors keep getting anchors up to the 9-pin budget.
 */
const SKIP_TOLERANCE_WEIGHTED_METERS = 400;
/**
 * Within a canyon-class run, only place canyon-lock / densify pins on edges
 * at or above this twistiness so mild suburban secondaries chained onto a
 * real canyon never absorb protected slots (name-free geometry check).
 */
const MIN_CANYON_LOCK_EDGE_TWISTINESS = 2.0;
/** Length-weighted average twistiness required to treat a run as a canyon lock. */
const MIN_PROTECTED_CANYON_TWISTINESS = 1.2;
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
 * Stage-2 fill keeps going while any interval still has a meaningful skip or
 * a long unpinned twisty canyon. Stop only when BOTH are below these floors
 * (spare slots must not sit idle while Lyons / Wynola / Malibu canyons peel).
 */
const STAGE2_SKIP_STOP_METERS = 2000;
/** Twisty canyon gap floor for Stage-2 fill (~12 km). */
const STAGE2_TWISTY_STOP_METERS = 12000;
/**
 * Stage-3 spare-slot fill matches Stage-2 floors so optimize does not leave
 * 2–12 km skips / twisty holes idle. Full-budget swaps use the same floors.
 */
const OPTIMIZE_SKIP_STOP_METERS = STAGE2_SKIP_STOP_METERS;
/** Twisty-gap stop floor for Stage-3 reallocation (aligned with Stage 2). */
const OPTIMIZE_TWISTY_STOP_METERS = STAGE2_TWISTY_STOP_METERS;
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
 * Backward prune never drops a pin whose removal would open a skip this large
 * or leave a twisty canyon stretch longer than PRUNE_TWISTY_KEEP_METERS.
 */
const PRUNE_SKIP_KEEP_METERS = 2000;
/** >15 km unpinned twisty canyon after removal → keep the pin. */
const PRUNE_TWISTY_KEEP_METERS = 15000;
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

export interface DivergencePin {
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
 * Places Google Maps waypoints via a clean 3-stage pipeline.
 *
 * Stage 1 — Non-negotiable anchors (via / far-entrance / mid-spur).
 * Stage 2 — Unified greedy worst-gap fill up to MAX_WAYPOINTS.
 * Stage 3 — optimizePinAllocation then pruneRedundantPins.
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

  const avoidHighways = scenicPathAvoidsHighways(path);
  const edgeRanges = buildEdgeDistanceRanges(path, polyline, cumulative);
  const junctions = collectJunctionCoordinates(graph);
  const pins: DivergencePin[] = [];
  const uniqueRuns =
    priorPaths.length > 0 ? findUniqueCorridorRuns(path, priorPaths) : [];

  // ── Stage 1: non-negotiable anchors ──────────────────────────────
  if (viaNodeIds.length > 0) {
    ensureViaNodePins(path, viaNodeIds, polyline, cumulative, pins, totalLength);
  }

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

  // ── Stage 2: unified greedy worst-gap fill ───────────────────────
  fillWorstGaps(
    path,
    graph,
    polyline,
    cumulative,
    edgeRanges,
    pins,
    totalLength,
    junctions,
    avoidHighways,
    uniqueRuns
  );

  // ── Stage 3: global reallocation + backward prune ────────────────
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

  if (pins.length > 0) {
    pruneRedundantPins(path, graph, pins, avoidHighways);
  }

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

/**
 * Stage 2 — iteratively pin the worst skip/twisty gap until the score is
 * small or the 9-pin budget is full. Tags unique-corridor / divergence /
 * canyon-lock for Copy Debug + prune protection.
 */
function fillWorstGaps(
  path: GraphPath,
  graph: RoadGraph,
  polyline: { point: Coordinates; edgeIndex: number }[],
  cumulative: number[],
  edgeRanges: EdgeDistanceRange[],
  pins: DivergencePin[],
  totalLength: number,
  junctions: Coordinates[],
  avoidHighways: boolean,
  uniqueRuns: number[][]
): void {
  /** Gaps where placement failed — skip them so other intervals can still fill. */
  const failedGapKeys = new Set<string>();

  while (pins.length < MAX_WAYPOINTS) {
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
    const bestGap = findWorstPinIntervalGap(
      path,
      graph,
      edgeRanges,
      pins,
      totalLength,
      avoidHighways,
      failedGapKeys
    );
    if (!bestGap) break;
    // Keep filling while any interval still has a ≥2 km skip or ≥12 km twisty gap.
    if (
      bestGap.skippedScenicMeters < STAGE2_SKIP_STOP_METERS &&
      bestGap.twistyGapMeters < STAGE2_TWISTY_STOP_METERS
    ) {
      break;
    }

    const gapKey = pinIntervalGapKey(bestGap);
    const gapLength = bestGap.toDistance - bestGap.fromDistance;
    const targetDistance = bestGap.targetDistance;
    if (tooCloseToEndpoints(targetDistance, totalLength, gapLength)) {
      failedGapKeys.add(gapKey);
      continue;
    }
    if (pins.some(p => Math.abs(p.distanceAlong - targetDistance) < MIN_PIN_SEPARATION_METERS)) {
      failedGapKeys.add(gapKey);
      continue;
    }

    // Prefer ~9 km same-run spacing for a second canyon-class pin when easy;
    // never fail placement solely for that — fall back to MIN_PIN_SEPARATION.
    let minSep = MIN_PIN_SEPARATION_METERS;
    const onSameHighTwist = pinsOnSameHighTwistRun(
      path,
      pins,
      bestGap.targetEdgeIndices
    );
    if (onSameHighTwist > 0) {
      minSep = SAME_RUN_MIN_SEPARATION_METERS;
    }

    const placeAtTarget = (sep: number): DivergencePin | null => {
      // Prefer proximity to the gap midpoint so a long single-edge canyon
      // gets distinct 1/4 / 1/2 / 3/4 pins instead of repeatedly snapping to
      // the geometric edge mid (pickJunctionSafePin's clearance-first sort).
      const near =
        pickNearTargetSafePin(
          path,
          polyline,
          cumulative,
          edgeRanges,
          bestGap.targetEdgeIndices,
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
          bestGap.targetEdgeIndices,
          targetDistance,
          pins,
          totalLength,
          junctions,
          sep,
          gapLength
        );
      if (
        near &&
        sep > MIN_PIN_SEPARATION_METERS &&
        pins.some(p => Math.abs(p.distanceAlong - near.distanceAlong) < sep)
      ) {
        return null;
      }
      return near;
    };

    let pin = placeAtTarget(minSep);
    // Same-run preference blocked placement — retry at the hard minimum so a
    // ~12 km remaining twisty half (25 km canyon after mid pin) still fills.
    if (!pin && minSep > MIN_PIN_SEPARATION_METERS) {
      pin = placeAtTarget(MIN_PIN_SEPARATION_METERS);
    }
    if (!pin || isDuplicatePin(pin, pins, polyline)) {
      failedGapKeys.add(gapKey);
      continue;
    }
    if (tooCloseToEndpoints(pin.distanceAlong, totalLength, gapLength)) {
      failedGapKeys.add(gapKey);
      continue;
    }

    tagStage2Pin(pin, path, bestGap, uniqueRuns);
    pins.push(pin);
    pins.sort((a, b) => a.distanceAlong - b.distanceAlong);
  }
}

function pinIntervalGapKey(gap: PinIntervalGap): string {
  return `${gap.fromDistance.toFixed(0)}:${gap.toDistance.toFixed(0)}`;
}

/** Count existing pins already on a contiguous high-twist run covering `edgeIndices`. */
function pinsOnSameHighTwistRun(
  path: GraphPath,
  pins: DivergencePin[],
  edgeIndices: number[]
): number {
  const target = new Set(edgeIndices);
  for (const run of findCanyonClassRuns(path)) {
    const high = highTwistSubRuns(path, run, MIN_CANYON_LOCK_EDGE_TWISTINESS);
    for (const sub of high) {
      const set = new Set(sub);
      if (![...target].some(i => set.has(i))) continue;
      return pins.filter(
        p =>
          set.has(p.edgeIndex) &&
          p.protectReason !== 'via' &&
          p.protectReason !== 'spur_entrance'
      ).length;
    }
  }
  return 0;
}

/**
 * Tag Stage-2 pins: unique-corridor (protected) when landing on a unique run;
 * divergence when skip dominates; else protected canyon-lock.
 */
function tagStage2Pin(
  pin: DivergencePin,
  path: GraphPath,
  gap: PinIntervalGap,
  uniqueRuns: number[][]
): void {
  // Unique-corridor: pin lands on a unique run vs prior options.
  for (const run of uniqueRuns) {
    if (!run.includes(pin.edgeIndex)) continue;
    // Never stack canyon-lock on the same contiguous unique run — unique wins.
    pin.protected = true;
    pin.protectReason = 'unique_corridor';
    pin.placementReason = 'unique_corridor';
    return;
  }

  // Also promote if this contiguous canyon run already has a unique pin.
  for (const run of findCanyonClassRuns(path)) {
    const set = new Set(run);
    if (!set.has(pin.edgeIndex)) continue;
    // Check uniqueRuns overlap with this canyon run
    const overlapsUnique = uniqueRuns.some(ur => ur.some(i => set.has(i)));
    if (overlapsUnique && set.has(pin.edgeIndex)) {
      // If any unique run covers this edge, already handled above.
      // If the canyon run overlaps a unique run but pin is elsewhere on canyon,
      // still prefer not stacking canyon on a run that has unique tagging.
      const uniqueOnRun = uniqueRuns.find(ur => ur.some(i => set.has(i)));
      if (uniqueOnRun && uniqueOnRun.includes(pin.edgeIndex)) {
        pin.protected = true;
        pin.protectReason = 'unique_corridor';
        pin.placementReason = 'unique_corridor';
        return;
      }
    }
  }

  if (gap.skippedScenicMeters >= gap.twistyGapMeters * OPTIMIZE_TWISTY_GAP_WEIGHT) {
    pin.placementReason = 'divergence';
    return;
  }

  pin.protected = true;
  pin.protectReason = 'canyon';
  pin.placementReason = 'canyon';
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


/**
 * Guarantee protected junction-cleared anchors on every substantial twisty
 * canyon corridor — independent of findFastestPath divergence. Long runs
 * (Lyons Valley–class, 15–30+ km) get ~1 protected pin per 15 km (2 clean
 * pins on a ~28 km canyon); shorter qualifying runs get at least one.
 * Prune never drops these locks.
 * `reservedSlots` keeps room for a destination-spur entrance lock already
 * placed (or about to be required) under the Google Maps 9-pin cap.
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
 *
 * Distance-based: mid-edge pins on a long single edge still leave placeable
 * halves between pin distances even when `nodeIndex` collapses to the edge end.
 */
function measurePinIntervalGap(
  path: GraphPath,
  graph: RoadGraph,
  edgeRanges: EdgeDistanceRange[],
  from: PathAnchor,
  to: PathAnchor,
  totalLength: number,
  avoidHighways: boolean,
  _alreadyPinnedEdges: Set<number>
): PinIntervalGap | null {
  const toDistance = Number.isFinite(to.distanceAlong) ? to.distanceAlong : totalLength;
  const fromDistance = from.distanceAlong;
  if (toDistance - fromDistance < MIN_PIN_SEPARATION_METERS * 0.5) return null;

  // Edges whose geometry overlaps this distance interval (includes an edge
  // that already hosts a pin — long single-edge canyons need a second pin).
  const scenicEdgeIndices: number[] = [];
  for (let edgeIndex = 0; edgeIndex < path.edges.length; edgeIndex++) {
    const range = edgeRanges[edgeIndex];
    if (!range) continue;
    if (range.endDistance <= fromDistance || range.startDistance >= toDistance) continue;
    scenicEdgeIndices.push(edgeIndex);
  }
  if (scenicEdgeIndices.length === 0) return null;

  let skippedScenicMeters = 0;
  const skippedIndices: number[] = [];
  // Fastest-path skip when anchors span distinct nodes. Mid-edge pins on one
  // long edge share the exit node — credit only this distance gap when the
  // whole-path avoid=highways fastest omits the scenic edge (so scores shrink
  // as pins fill, instead of forever reporting the full edge length).
  if (from.nodeId !== to.nodeId && from.nodeIndex < to.nodeIndex) {
    const fastest = findFastestPath(graph, from.nodeId, to.nodeId, { avoidHighways });
    const fastestIds = new Set(fastest?.edges.map(e => e.id) ?? []);
    for (let edgeIndex = from.nodeIndex; edgeIndex < to.nodeIndex; edgeIndex++) {
      const edge = path.edges[edgeIndex];
      if (!edge || fastestIds.has(edge.id)) continue;
      skippedIndices.push(edgeIndex);
      const range = edgeRanges[edgeIndex];
      if (range) {
        const overlapStart = Math.max(range.startDistance, fromDistance);
        const overlapEnd = Math.min(range.endDistance, toDistance);
        skippedScenicMeters += Math.max(0, overlapEnd - overlapStart);
      } else {
        skippedScenicMeters += edge.lengthMeters;
      }
    }
  } else {
    const fastest = findFastestPath(
      graph,
      path.nodeIds[0],
      path.nodeIds[path.nodeIds.length - 1],
      { avoidHighways }
    );
    const fastestIds = new Set(fastest?.edges.map(e => e.id) ?? []);
    for (const idx of scenicEdgeIndices) {
      const edge = path.edges[idx];
      if (!edge || fastestIds.has(edge.id)) continue;
      skippedIndices.push(idx);
      const range = edgeRanges[idx]!;
      const overlapStart = Math.max(range.startDistance, fromDistance);
      const overlapEnd = Math.min(range.endDistance, toDistance);
      skippedScenicMeters += Math.max(0, overlapEnd - overlapStart);
    }
  }

  // Twisty canyon-class length inside the raw distance gap (West Potrero).
  // Use overlap with [fromDistance, toDistance] so a mid-edge pin splits a
  // 40 km single edge into two ~20 km scored halves.
  let twistyGapMeters = 0;
  const canyonInGap: number[] = [];
  for (const idx of scenicEdgeIndices) {
    const edge = path.edges[idx];
    if (!isCanyonClass(edge)) continue;
    if (edge.twistiness < MIN_PROTECTED_CANYON_TWISTINESS) continue;
    const range = edgeRanges[idx]!;
    const overlapStart = Math.max(range.startDistance, fromDistance);
    const overlapEnd = Math.min(range.endDistance, toDistance);
    const overlap = overlapEnd - overlapStart;
    if (overlap <= 0) continue;
    twistyGapMeters += overlap;
    canyonInGap.push(idx);
  }

  const score = Math.max(
    skippedScenicMeters,
    twistyGapMeters * OPTIMIZE_TWISTY_GAP_WEIGHT
  );

  // Prefer mid of the largest skipped run; else mid of the distance gap
  // (clamped onto canyon edges when available).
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
    const firstRange = edgeRanges[targetEdgeIndices[0]];
    const lastRange = edgeRanges[targetEdgeIndices[targetEdgeIndices.length - 1]];
    if (firstRange && lastRange) {
      const runStart = Math.max(firstRange.startDistance, fromDistance);
      const runEnd = Math.min(lastRange.endDistance, toDistance);
      targetDistance = runStart + (runEnd - runStart) / 2;
    }
  } else if (canyonInGap.length > 0) {
    targetEdgeIndices = canyonInGap;
    // Keep geometric mid of the pin interval so same-edge halves get distinct targets.
  }
  if (targetEdgeIndices.length === 0) {
    targetEdgeIndices = scenicEdgeIndices;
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
  avoidHighways: boolean,
  failedGapKeys: Set<string> = new Set()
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
    if (failedGapKeys.has(pinIntervalGapKey(gap))) continue;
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
  if (pin.protectReason === 'via' || pin.protectReason === 'spur_entrance') {
    return false;
  }
  // Stage-1 mid-spur coverage (Wynola-class densify + canyon protect) must
  // survive Stage-3 swaps — same non-negotiable class as far-entrance.
  if (pin.protectReason === 'canyon' && pin.placementReason === 'densify') {
    return false;
  }
  return true;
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
      const gapLength = bestGap.toDistance - bestGap.fromDistance;
      if (
        tooCloseToEndpoints(bestGap.targetDistance, totalLength, gapLength) ||
        pins.some(
          p => Math.abs(p.distanceAlong - bestGap.targetDistance) < MIN_PIN_SEPARATION_METERS
        )
      ) {
        return null;
      }
      return pickJunctionSafePin(
        path,
        polyline,
        cumulative,
        edgeRanges,
        bestGap.targetEdgeIndices,
        bestGap.targetDistance,
        pins,
        totalLength,
        junctions,
        MIN_PIN_SEPARATION_METERS,
        gapLength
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
 * Never removes a pin that would open ≥2 km of skipped scenic length or leave
 * a >15 km unpinned twisty canyon — spare slots under the 9-pin cap have no
 * value sitting idle while Google peels off Lyons / Malibu canyons.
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

  const span = next.distanceAlong - prev.distanceAlong;
  const twistyMeters = twistyCanyonMetersBetween(path, prev, next);
  if (twistyMeters > PRUNE_TWISTY_KEEP_METERS) return false;

  // Mid-edge pins on a long single edge share the same exit nodeIndex, so the
  // usual neighbor span is empty. Keep the mid pin when the hole is still a
  // meaningful twisty canyon stretch; otherwise outermost pins lock it.
  if (from.nodeIndex >= to.nodeIndex) {
    if (twistyMeters >= PRUNE_SKIP_KEEP_METERS && span >= PRUNE_SKIP_KEEP_METERS) {
      return false;
    }
    return true;
  }

  const skipped = skippedScenicMetersBetweenAnchors(
    path,
    graph,
    from,
    to,
    avoidHighways
  );
  if (skipped >= PRUNE_SKIP_KEEP_METERS) return false;

  return !hasMeaningfulScenicSkip(path, graph, from, to, avoidHighways);
}

/** Twisty canyon-class meters between two pins (distance-overlap, name-free). */
function twistyCanyonMetersBetween(
  path: GraphPath,
  prev: DivergencePin,
  next: DivergencePin
): number {
  const fromDistance = prev.distanceAlong;
  const toDistance = next.distanceAlong;
  if (toDistance <= fromDistance) return 0;

  let walked = 0;
  let twisty = 0;
  for (const edge of path.edges) {
    const start = walked;
    const end = walked + edge.lengthMeters;
    walked = end;
    if (end <= fromDistance || start >= toDistance) continue;
    if (!isCanyonClass(edge)) continue;
    if (edge.twistiness < MIN_PROTECTED_CANYON_TWISTINESS) continue;
    const overlapStart = Math.max(start, fromDistance);
    const overlapEnd = Math.min(end, toDistance);
    twisty += Math.max(0, overlapEnd - overlapStart);
  }
  return twisty;
}

/** Raw scenic meters that avoid=highways fastest skips between two anchors. */
function skippedScenicMetersBetweenAnchors(
  path: GraphPath,
  graph: RoadGraph,
  from: PathAnchor,
  to: PathAnchor,
  avoidHighways: boolean
): number {
  if (from.nodeIndex >= to.nodeIndex) return 0;
  const fastest = findFastestPath(graph, from.nodeId, to.nodeId, { avoidHighways });
  if (!fastest) return to.distanceAlong - from.distanceAlong;
  const fastestIds = new Set(fastest.edges.map(e => e.id));
  let skipped = 0;
  for (let edgeIndex = from.nodeIndex; edgeIndex < to.nodeIndex; edgeIndex++) {
    const edge = path.edges[edgeIndex];
    if (!edge || fastestIds.has(edge.id)) continue;
    skipped += edge.lengthMeters;
  }
  return skipped;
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
