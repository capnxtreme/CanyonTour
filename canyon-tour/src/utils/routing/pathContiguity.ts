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
 */
export function stripOutAndBackSpurs(path: GraphPath): GraphPath {
  if (path.edges.length === 0) return path;
  if (path.nodeIds.length !== path.edges.length + 1) {
    // Malformed path — fall back to edge-struct comparison for safety.
    return stripByStoredOrientation(path);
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
