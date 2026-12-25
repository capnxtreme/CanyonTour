import { GraphEdge } from './roadGraph';
import { GraphPath } from './graphRouter';
import {
  countUndirectedRetraces,
  hasUndirectedRetrace,
  stripOutAndBackSpurs,
  stripRepeatedUndirectedEdges,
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

/**
 * Build a GraphPath from edges + explicit travelled nodeIds — models the
 * undirected road graph where a single OSM-oriented edge struct is reused
 * when Dijkstra walks it opposite its stored from→to.
 */
function pathFromTravel(edges: GraphEdge[], nodeIds: number[]): GraphPath {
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

  test('stripOutAndBackSpurs removes a single-edge stub walked opposite OSM from/to', () => {
    // Undirected graph: one edge struct stored as 2→3 is walked 2→3 then 3→2
    // (same struct twice). Stored from/to are identical, so from/to-reverse
    // detection misses it; nodeIds show the A→B→A reversal.
    const ab = edge(1, 2, 500, 'Approach');
    const stub = edge(2, 3, 13, 'Stub'); // OSM orientation 2→3
    const bd = edge(2, 4, 1200, 'Continue');
    const spiked = pathFromTravel(
      [ab, stub, stub, bd],
      [1, 2, 3, 2, 4]
    );

    expect(hasUndirectedRetrace(spiked)).toBe(true);
    const cleaned = stripOutAndBackSpurs(spiked);
    expect(hasUndirectedRetrace(cleaned)).toBe(false);
    expect(cleaned.nodeIds).toEqual([1, 2, 4]);
    expect(cleaned.edges).toHaveLength(2);
    expect(cleaned.totalLengthMeters).toBe(500 + 1200);
    expect(cleaned.averageTwistiness).toBe(2);
  });

  test('stripOutAndBackSpurs collapses multi-edge out-and-back opposite OSM direction', () => {
    // Walk 1→2→3→4 then reverse 4→3→2 (reusing OSM-oriented edge structs),
    // then continue 2→5. Cascading stack collapse should yield 1→2→5.
    const e12 = edge(1, 2, 100, 'A');
    const e23 = edge(2, 3, 200, 'B');
    const e34 = edge(3, 4, 300, 'C'); // OSM 3→4; reverse travel reuses it
    const e25 = edge(2, 5, 400, 'D');
    const spiked = pathFromTravel(
      [e12, e23, e34, e34, e23, e25],
      [1, 2, 3, 4, 3, 2, 5]
    );

    expect(hasUndirectedRetrace(spiked)).toBe(true);
    const cleaned = stripOutAndBackSpurs(spiked);
    expect(hasUndirectedRetrace(cleaned)).toBe(false);
    expect(cleaned.nodeIds).toEqual([1, 2, 5]);
    expect(cleaned.edges.map(e => e.id)).toEqual([e12.id, e25.id]);
    expect(cleaned.totalLengthMeters).toBe(100 + 400);
  });

  test('stripOutAndBackSpurs removes opposite-OSM arrival into a spur entrance', () => {
    // Destination-spur join: approach walks a 13 m spur stub opposite OSM
    // into the entrance (10), then the finish leg immediately reverses over
    // that stub in the stored OSM direction — San Jose→Santa Cruz mode.
    const approach = edge(1, 9, 2000, 'Arterial');
    const stub = edge(10, 9, 13, 'SpurStub'); // OSM 10→9; approach walks 9→10
    const spurRest = edge(9, 20, 5000, 'Spur');
    const spiked = pathFromTravel(
      [approach, stub, stub, spurRest],
      [1, 9, 10, 9, 20]
    );

    expect(hasUndirectedRetrace(spiked)).toBe(true);
    const cleaned = stripOutAndBackSpurs(spiked);
    expect(hasUndirectedRetrace(cleaned)).toBe(false);
    expect(cleaned.nodeIds).toEqual([1, 9, 20]);
    expect(cleaned.edges.map(e => e.id)).toEqual([approach.id, spurRest.id]);
    expect(cleaned.totalLengthMeters).toBe(2000 + 5000);
  });

  test('stripRepeatedUndirectedEdges drops spur-join re-walks of the same segments', () => {
    // Models Mount Hermon spur join: walk A→B→C, side-hop to entrance, then
    // re-walk B→C before continuing to D. Not an immediate A→B→A reverse.
    const ab = edge(1, 2, 100, 'Approach');
    const bc = edge(2, 3, 200, 'Canyon');
    const side = edge(3, 4, 50, 'Side');
    const back = edge(4, 2, 50, 'SideReturn');
    const bcAgain = edge(2, 3, 200, 'Canyon');
    const cd = edge(3, 5, 400, 'Continue');
    // Distinct edge ids for the two B↔C walks (same undirected endpoints).
    bcAgain.id = '2-3-again';
    const spiked = pathFromTravel(
      [ab, bc, side, back, bcAgain, cd],
      [1, 2, 3, 4, 2, 3, 5]
    );

    expect(hasUndirectedRetrace(spiked)).toBe(true);
    // Immediate-reverse strip alone leaves the non-consecutive re-walk.
    expect(hasUndirectedRetrace(stripRepeatedUndirectedEdges(spiked))).toBe(false);
    const cleaned = stripOutAndBackSpurs(spiked);
    expect(hasUndirectedRetrace(cleaned)).toBe(false);
    expect(cleaned.nodeIds).toEqual([1, 2, 3, 5]);
    expect(cleaned.totalLengthMeters).toBe(100 + 200 + 400);
  });
});
