import { GraphEdge } from './roadGraph';
import { GraphPath } from './graphRouter';

/**
 * Contiguous-route helpers: detect and strip out-and-back spurs where the
 * path reverses over the same undirected edge (e.g. drive out on a canyon to
 * tag a mouth, then reverse over the same segments).
 *
 * Reversal detection uses *travelled* direction from `path.nodeIds`, not the
 * edge struct's stored OSM `from`/`to`. In an undirected graph the same edge
 * object is reused when Dijkstra walks opposite the OSM way orientation, so
 * consecutive reverse steps can share identical stored from/to.
 */

export function undirectedEdgeKey(edge: GraphEdge): string {
  return `${Math.min(edge.from, edge.to)}-${Math.max(edge.from, edge.to)}`;
}

/** Count undirected edges that appear more than once on the path. */
export function countUndirectedRetraces(path: GraphPath): number {
  const seen = new Set<string>();
  let retraces = 0;
  for (const edge of path.edges) {
    const key = undirectedEdgeKey(edge);
    if (seen.has(key)) retraces += 1;
    else seen.add(key);
  }
  return retraces;
}

export function hasUndirectedRetrace(path: GraphPath): boolean {
  return countUndirectedRetraces(path) > 0;
}

/**
 * True when consecutive travelled steps reverse each other:
 * previous `from → to` equals next `to → from` (walking A→B→A).
 */
function isTravelledReverse(
  prevFrom: number,
  prevTo: number,
  nextFrom: number,
  nextTo: number
): boolean {
  return prevFrom === nextTo && prevTo === nextFrom;
}

/**
 * Remove out-and-back spurs by collapsing immediate travelled-edge reversals
 * off a stack. A→B→C→B→D becomes A→B→D. Nested / multi-edge reversals are
 * handled iteratively. Direction comes from `nodeIds`, not OSM from/to.
 *
 * A second pass drops non-consecutive undirected edge repeats (spur-join
 * loops that re-walk the same Mount Hermon–class segments after a side hop).
 * Those are not immediate A→B→A reversals but still fail diversity quality.
 */
export function stripOutAndBackSpurs(path: GraphPath): GraphPath {
  if (path.edges.length === 0) return path;
  if (path.nodeIds.length !== path.edges.length + 1) {
    // Malformed path — fall back to edge-struct comparison for safety.
    return stripRepeatedUndirectedEdges(stripByStoredOrientation(path));
  }

  const edges: GraphEdge[] = [];
  const nodeIds: number[] = [path.nodeIds[0]];

  for (let i = 0; i < path.edges.length; i++) {
    const edge = path.edges[i];
    const fromNode = path.nodeIds[i];
    const toNode = path.nodeIds[i + 1];

    if (edges.length > 0) {
      const prevFrom = nodeIds[nodeIds.length - 2];
      const prevTo = nodeIds[nodeIds.length - 1];
      if (isTravelledReverse(prevFrom, prevTo, fromNode, toNode)) {
        // Undo the last outbound leg; the reverse is consumed.
        edges.pop();
        nodeIds.pop();
        continue;
      }
    }

    edges.push(edge);
    nodeIds.push(toNode);
  }

  return stripRepeatedUndirectedEdges(rebuildPathMetrics(edges, nodeIds));
}

/**
 * When the same undirected edge appears twice (non-consecutive spur-join
 * loops), keep the first occurrence and drop the intervening cycle plus the
 * duplicate. Safe for diversity / quality filters that reject any undirected
 * retrace; intentional same-edge scenic loops are already disallowed there.
 */
export function stripRepeatedUndirectedEdges(path: GraphPath): GraphPath {
  if (path.edges.length === 0) return path;
  if (path.nodeIds.length !== path.edges.length + 1) return path;

  const edges: GraphEdge[] = [];
  const nodeIds: number[] = [path.nodeIds[0]];
  const keyIndex = new Map<string, number>();

  for (let i = 0; i < path.edges.length; i++) {
    const edge = path.edges[i];
    const toNode = path.nodeIds[i + 1];
    const key = undirectedEdgeKey(edge);
    const prior = keyIndex.get(key);

    if (prior !== undefined) {
      // Drop edges after the first occurrence through this duplicate.
      while (edges.length > prior + 1) {
        const removed = edges.pop()!;
        keyIndex.delete(undirectedEdgeKey(removed));
        nodeIds.pop();
      }
      // Already at the node after the first occurrence — skip the duplicate.
      continue;
    }

    keyIndex.set(key, edges.length);
    edges.push(edge);
    nodeIds.push(toNode);
  }

  return rebuildPathMetrics(edges, nodeIds);
}

/** Legacy fallback when nodeIds are missing/mismatched. */
function stripByStoredOrientation(path: GraphPath): GraphPath {
  const edges: GraphEdge[] = [];
  const nodeIds: number[] = [path.nodeIds[0] ?? path.edges[0]?.from];

  for (let i = 0; i < path.edges.length; i++) {
    const edge = path.edges[i];
    const nextNode = path.nodeIds[i + 1] ?? edge.to;

    if (
      edges.length > 0 &&
      edges[edges.length - 1].from === edge.to &&
      edges[edges.length - 1].to === edge.from
    ) {
      edges.pop();
      nodeIds.pop();
      continue;
    }

    edges.push(edge);
    nodeIds.push(nextNode);
  }

  return rebuildPathMetrics(edges, nodeIds);
}

function rebuildPathMetrics(edges: GraphEdge[], nodeIds: number[]): GraphPath {
  const totalLengthMeters = edges.reduce((sum, e) => sum + e.lengthMeters, 0);
  const twistSum = edges.reduce((sum, e) => sum + e.twistiness * e.lengthMeters, 0);

  return {
    edges,
    nodeIds,
    totalLengthMeters,
    averageTwistiness: totalLengthMeters > 0 ? twistSum / totalLengthMeters : 0,
  };
}
