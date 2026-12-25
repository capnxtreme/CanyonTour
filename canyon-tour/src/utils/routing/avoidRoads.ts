import { GraphEdge, RoadGraph } from './roadGraph';
import { roadLabelDedupeKey } from '../roadNameNormalize';

/**
 * Soft-ban multiplier for edges matching an avoided road name/ref.
 * Heavy enough to force a detour (e.g. Old Hwy 80 → I-8 bridge) while still
 * allowing the edge if literally unavoidable.
 */
export const AVOID_ROAD_COST_MULTIPLIER = 100;
/**
 * When the user avoids a frontage / canyon connector, short motorway bridges
 * must be able to replace it (Old Hwy 80 → I-8 → Sunrise). Partially offset
 * FREEWAY_SCENIC_COST (~4.5) so a ~10 km hop stays competitive with a full
 * alternate canyon, without making long freeway runs win overall.
 */
export const AVOID_ROAD_MOTORWAY_BRIDGE_RELIEF = 0.4;

/** Normalize a user-facing avoid label the same way we match OSM tags. */
export function normalizeAvoidRoadKey(label: string): string {
  return roadLabelDedupeKey(label);
}

/**
 * True when an edge's OSM `name` or `ref` matches any avoided road
 * (normalized / equivalent designations collapsed).
 */
export function edgeMatchesAvoidedRoad(
  edge: GraphEdge,
  avoidKeys: Set<string> | string[]
): boolean {
  const keys = avoidKeys instanceof Set ? avoidKeys : new Set(avoidKeys.map(normalizeAvoidRoadKey));
  if (keys.size === 0) return false;

  const name = typeof edge.tags.name === 'string' ? edge.tags.name : '';
  const ref = typeof edge.tags.ref === 'string' ? edge.tags.ref : '';
  if (name && keys.has(normalizeAvoidRoadKey(name))) return true;
  if (ref && keys.has(normalizeAvoidRoadKey(ref))) return true;
  return false;
}

/**
 * Build per-edge cost multipliers for avoided roads. Multiplies with any
 * existing diversity penalties when merged via `mergeEdgePenalties`.
 * Also applies motorway-bridge relief so soft-banned frontages can be
 * replaced by a short I-8-class hop onto the next canyon corridor.
 */
export function buildAvoidRoadPenalties(
  graph: RoadGraph,
  avoidRoads: string[] | undefined
): Map<string, number> {
  const penalties = new Map<string, number>();
  if (!avoidRoads || avoidRoads.length === 0) return penalties;

  const keys = new Set(avoidRoads.map(normalizeAvoidRoadKey).filter(Boolean));
  if (keys.size === 0) return penalties;

  let matched = 0;
  for (const edge of graph.edges.values()) {
    if (edgeMatchesAvoidedRoad(edge, keys)) {
      penalties.set(edge.id, AVOID_ROAD_COST_MULTIPLIER);
      matched += 1;
    }
  }
  if (matched === 0) return penalties;

  for (const edge of graph.edges.values()) {
    if (edge.highway !== 'motorway' && edge.highway !== 'motorway_link') continue;
    if (penalties.has(edge.id)) continue;
    penalties.set(edge.id, AVOID_ROAD_MOTORWAY_BRIDGE_RELIEF);
  }
  return penalties;
}

/** Multiply two penalty maps (missing = 1). */
export function mergeEdgePenalties(
  a?: Map<string, number>,
  b?: Map<string, number>
): Map<string, number> | undefined {
  if (!a?.size && !b?.size) return undefined;
  if (!a?.size) return b;
  if (!b?.size) return a;

  const out = new Map(a);
  for (const [id, mult] of b) {
    out.set(id, (out.get(id) ?? 1) * mult);
  }
  return out;
}
