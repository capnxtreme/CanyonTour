import { GraphEdge } from './roadGraph';
import { GraphPath } from './graphRouter';
import {
  countUndirectedRetraces,
  hasUndirectedRetrace,
  stripOutAndBackSpurs,
  undirectedEdgeKey,
} from './pathContiguity';

function edge(
  from: number,
  to: number,
  lengthMeters = 100,
  name = 'Road'
): GraphEdge {
  return {
    id: `${from}-${to}`,
    wayId: 1,
    from,
    to,
    geometry: [
      { lat: 0, lon: from },
      { lat: 0, lon: to },
    ],
    lengthMeters,
    twistiness: 2,
    highway: 'secondary',
    tags: { name, highway: 'secondary' },
    penalty: 0,
  };
}

function pathFromEdges(edges: GraphEdge[]): GraphPath {
  const nodeIds = [edges[0].from];
  for (const e of edges) nodeIds.push(e.to);
  const totalLengthMeters = edges.reduce((s, e) => s + e.lengthMeters, 0);
  return {
    edges,
    nodeIds,
    totalLengthMeters,
    averageTwistiness: 2,
  };
}

describe('path contiguity (no out-and-back)', () => {
  test('detects undirected retraces on the same corridor', () => {
    // A→B→C then reverse C→B (mouth tag) then B→D
    const a = edge(1, 2);
    const b = edge(2, 3);
    const back = edge(3, 2);
    const c = edge(2, 4);
    const path = pathFromEdges([a, b, back, c]);

    expect(hasUndirectedRetrace(path)).toBe(true);
    expect(countUndirectedRetraces(path)).toBe(1);
    expect(undirectedEdgeKey(b)).toBe(undirectedEdgeKey(back));
  });

  test('stripOutAndBackSpurs removes an out-and-back mouth spur', () => {
    // Contiguous intent: A→B→D. Spur: A→B→C→B→D (out-and-back on B↔C).
    const ab = edge(1, 2, 500, 'Canyon');
    const bc = edge(2, 3, 800, 'Canyon');
    const cb = edge(3, 2, 800, 'Canyon');
    const bd = edge(2, 4, 1200, 'Canyon');
    const spiked = pathFromEdges([ab, bc, cb, bd]);

    expect(hasUndirectedRetrace(spiked)).toBe(true);

    const cleaned = stripOutAndBackSpurs(spiked);
    expect(hasUndirectedRetrace(cleaned)).toBe(false);
    expect(cleaned.edges.map(e => `${e.from}-${e.to}`)).toEqual(['1-2', '2-4']);
    expect(cleaned.nodeIds).toEqual([1, 2, 4]);
    expect(cleaned.totalLengthMeters).toBe(500 + 1200);
  });

  test('stripOutAndBackSpurs leaves a simple contiguous path unchanged', () => {
    const path = pathFromEdges([edge(1, 2), edge(2, 3), edge(3, 4)]);
    expect(hasUndirectedRetrace(path)).toBe(false);
    const cleaned = stripOutAndBackSpurs(path);
    expect(cleaned.edges).toHaveLength(3);
    expect(cleaned.nodeIds).toEqual([1, 2, 3, 4]);
  });
});
