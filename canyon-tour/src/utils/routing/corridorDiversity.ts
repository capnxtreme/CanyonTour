import { GraphEdge, RoadGraph } from './roadGraph';
import {
  findFastestPath,
  pathOverlapFraction,
  GraphPath,
  RouteProfile,
} from './graphRouter';
import { hasUndirectedRetrace, stripOutAndBackSpurs } from './pathContiguity';
import { normalizeRoadLabel, roadLabelDedupeKey } from '../roadNameNormalize';
import { mergeEdgePenalties } from './avoidRoads';
import { findScenicPathThroughVias, ScenicSpur } from './scenicSpur';

/**
 * Corridor-diverse scenic alternatives: soft-penalize interiors of earlier
 * winners and re-run the same core scenic algorithm. Labels come from OSM
 * name/ref for display only — never used for routing decisions.
 *
 * Extracted verbatim from origin/main into this module for structural clarity.
 */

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
/**
 * When a diversity pass still overlaps an accepted corridor (>75%), retry
 * that same edge mask at these stronger absolute multipliers. Tuned so a
 * sticky high-scoring primary half (e.g. CA-79 after °/km twistiness) yields
 * to a longer scenic alternate (Sunrise-class) without hardcoding names.
 * Cap the list so we never spin; stop early on scenic-quality failure.
 */
export const OVERLAP_ESCALATION_MULTIPLIERS = [4.5, 6.0] as const;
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

export interface CorridorDiversityOptions {
  /** User force-via graph nodes (Start → vias → End on every candidate). */
  viaNodeIds?: number[];
  /** Soft penalties always applied (e.g. avoidRoads ×100). */
  basePenalties?: Map<string, number>;
}

/** Outcome of evaluating one diversity-pass candidate against filters. */
export type DiversityPassOutcome =
  | 'accepted'
  | 'overlap'
  | 'quality'
  | 'retrace'
  | 'null'
  | 'duplicate';

/**
 * Escalate a diversity-pass multiplier while the result is still too similar
 * to an accepted corridor. Stops immediately on scenic-quality failure so we
 * never push into a low-scenic shortcut just to force another option.
 * Returns the multiplier that was accepted, or null if none.
 */
export function escalateUntilDistinct(
  baseMultiplier: number,
  escalationMultipliers: readonly number[],
  evaluate: (multiplier: number) => DiversityPassOutcome
): number | null {
  const multipliers = [
    baseMultiplier,
    ...escalationMultipliers.filter(m => m > baseMultiplier),
  ];
  for (const multiplier of multipliers) {
    const outcome = evaluate(multiplier);
    if (outcome === 'accepted') return multiplier;
    // Only overlap/duplicate mean "penalty too weak" — keep escalating.
    if (outcome === 'overlap' || outcome === 'duplicate') continue;
    // quality / retrace / null: stop immediately (do not spin further).
    return null;
  }
  return null;
}

/** One soft-penalty strategy: corridor edge mask + base multiplier + shared soft. */
interface DiversityPenaltySpec {
  corridorEdges: GraphEdge[];
  baseMultiplier: number;
  sharedSoft: Map<string, number>;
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
  const penaltySpecs = buildDiversityPenaltySpecs(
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

  const classify = (candidate: GraphPath | null): DiversityPassOutcome => {
    if (!candidate) return 'null';
    // Spur-completed alternates are stripped again here so any residual
    // out-and-back stub is gone before retrace / quality / overlap filters.
    candidate = stripOutAndBackSpurs(candidate);
    if (!passesScenicQualityBar(candidate, primary)) return 'quality';
    if (hasUndirectedRetrace(candidate)) return 'retrace';
    if (pathOverlapFraction(candidate, primary) > MAX_OVERLAP_FRACTION) return 'overlap';
    if (candidates.some(existing => pathOverlapFraction(candidate!, existing) > MAX_OVERLAP_FRACTION)) {
      return 'duplicate';
    }
    candidates.push(candidate);
    return 'accepted';
  };

  const runSpec = (spec: DiversityPenaltySpec): void => {
    escalateUntilDistinct(spec.baseMultiplier, OVERLAP_ESCALATION_MULTIPLIERS, multiplier => {
      const penalties = mergePenaltyMaps([
        penaltyMapForEdges(spec.corridorEdges, multiplier),
        spec.sharedSoft,
      ]);
      return classify(routeWith(penalties));
    });
  };

  for (const spec of penaltySpecs) {
    runSpec(spec);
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
  // Same overlap-escalation: bump only the stacked corridor mask when the
  // base stacked multiplier still collapses onto an accepted option.
  if (kept.length < MAX_ROUTE_OPTIONS && kept.length >= 2) {
    const stackedEdges: GraphEdge[] = [];
    const seen = new Set<string>();
    for (const path of kept) {
      for (const edge of interiorPenalizableEdges(path, destinationSpur)) {
        if (seen.has(edge.id)) continue;
        seen.add(edge.id);
        stackedEdges.push(edge);
      }
    }
    const stackedSoft = mergePenaltyMaps([
      arterialSoftPenalties(fastestAvoidHw, kept),
      mildDetourSoftPenalties(graph, kept),
    ]);
    escalateUntilDistinct(STACKED_INTERIOR_PENALTY, OVERLAP_ESCALATION_MULTIPLIERS, multiplier => {
      const stacked = mergePenaltyMaps([
        penaltyMapForEdges(stackedEdges, multiplier),
        stackedSoft,
      ]);
      const extraRaw = routeWith(stacked);
      const extra = extraRaw ? stripOutAndBackSpurs(extraRaw) : null;
      if (!extra) return 'null';
      if (!passesScenicQualityBar(extra, primary)) return 'quality';
      if (hasUndirectedRetrace(extra)) return 'retrace';
      if (kept.some(existing => pathOverlapFraction(extra, existing) > MAX_OVERLAP_FRACTION)) {
        return 'overlap';
      }
      kept.push(extra);
      return 'accepted';
    });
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

/**
 * Soft-penalty *specs* (corridor edge mask + base multiplier + shared soft)
 * that push the router onto partial- and full-corridor variants. Escalation
 * retries the same mask at stronger multipliers when overlap alone rejects.
 */
export function buildDiversityPenaltySpecs(
  graph: RoadGraph,
  primary: GraphPath,
  destinationSpur: ScenicSpur | null,
  fastestAvoidHw: GraphPath | null = null
): DiversityPenaltySpec[] {
  const specs: DiversityPenaltySpec[] = [];
  const interior = interiorPenalizableEdges(primary, destinationSpur);
  if (interior.length === 0) return specs;

  const sharedSoft = mergePenaltyMaps([
    arterialSoftPenalties(fastestAvoidHw, [primary]),
    mildDetourSoftPenalties(graph, [primary]),
  ]);

  // Prefer partial-corridor strategies first in the list (ranking still
  // decides keep order, but this keeps generation intentional).
  const mid = Math.max(1, Math.floor(interior.length / 2));
  specs.push({
    corridorEdges: interior.slice(mid),
    baseMultiplier: SEGMENT_INTERIOR_PENALTY,
    sharedSoft,
  });
  specs.push({
    corridorEdges: interior.slice(0, mid),
    baseMultiplier: SEGMENT_INTERIOR_PENALTY,
    sharedSoft,
  });

  for (const segment of majorInteriorSegments(interior)) {
    specs.push({
      corridorEdges: segment,
      baseMultiplier: SEGMENT_INTERIOR_PENALTY,
      sharedSoft,
    });
  }

  // Full interior last → completely different canyon corridor.
  specs.push({
    corridorEdges: interior,
    baseMultiplier: FULL_INTERIOR_PENALTY,
    sharedSoft,
  });

  return specs;
}

/** Soft-penalty maps at base multipliers (diagnose / legacy callers). */
export function buildDiversityPenaltyMaps(
  graph: RoadGraph,
  primary: GraphPath,
  destinationSpur: ScenicSpur | null,
  fastestAvoidHw: GraphPath | null = null
): Map<string, number>[] {
  return buildDiversityPenaltySpecs(graph, primary, destinationSpur, fastestAvoidHw).map(spec =>
    mergePenaltyMaps([
      penaltyMapForEdges(spec.corridorEdges, spec.baseMultiplier),
      spec.sharedSoft,
    ])
  );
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
