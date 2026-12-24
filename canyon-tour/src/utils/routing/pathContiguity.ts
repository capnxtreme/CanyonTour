import { GraphEdge } from './roadGraph';
import { GraphPath } from './graphRouter';

/**
 * Contiguous-route helpers: detect and strip out-and-back spurs where the
 * path reverses over the same undirected edge (e.g. drive out on a canyon to
 * tag a mouth, then reverse over the same segments).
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

function isImmediateReverse(outbound: GraphEdge, inbound: GraphEdge): boolean {
  return outbound.from === inbound.to && outbound.to === inbound.from;
}

/**
 * Remove out-and-back spurs by collapsing immediate edge reversals off a stack.
 * A→B→C→B→D becomes A→B→D. Nested reversals are handled iteratively.
 */
export function stripOutAndBackSpurs(path: GraphPath): GraphPath {
  if (path.edges.length === 0) return path;

  const edges: GraphEdge[] = [];
  const nodeIds: number[] = [path.nodeIds[0]];

  for (let i = 0; i < path.edges.length; i++) {
    const edge = path.edges[i];
    const nextNode = path.nodeIds[i + 1];

    if (edges.length > 0 && isImmediateReverse(edges[edges.length - 1], edge)) {
      // Undo the last outbound leg; the reverse is consumed.
      edges.pop();
      nodeIds.pop();
      continue;
    }

    edges.push(edge);
    nodeIds.push(nextNode);
  }

  const totalLengthMeters = edges.reduce((sum, e) => sum + e.lengthMeters, 0);
  const twistSum = edges.reduce((sum, e) => sum + e.twistiness * e.lengthMeters, 0);

  return {
    edges,
    nodeIds,
    totalLengthMeters,
    averageTwistiness: totalLengthMeters > 0 ? twistSum / totalLengthMeters : 0,
  };
}
