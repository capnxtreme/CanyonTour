/**
 * Offline real-OSM snapshot regression: Jamul → Descanso corridor fixture
 * (trimmed real Overpass arterials around the three scenic options).
 * Zero network — asserts corridor diversity, contiguity, and twistiness.
 */
import jamulDescansoFixture from '../../services/osm/__fixtures__/jamul_descanso.json';
import { generateScenicRouteOptions, selectCorridorDiversePaths } from './graphRouteGenerator';
import { buildRoadGraph, snapEndpointsToSharedComponent } from './roadGraph';
import { CORE_SCENIC_PROFILE, pathOverlapFraction } from './graphRouter';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from './scenicSpur';
import { hasUndirectedRetrace } from './pathContiguity';
import { calculateDistance } from './geoUtils';
import { Coordinates } from '../../types';

const osmData = jamulDescansoFixture as { elements: unknown[] };

/** Demo / Lyons Valley corridor endpoints (same as scripts/demoGraphRoute.ts). */
const START: Coordinates = { lat: 32.7171, lon: -116.876 };
const END: Coordinates = { lat: 32.8543, lon: -116.6153 };

describe('real-map offline regression (Jamul → Descanso fixture)', () => {
  test('3 distinct contiguous scenic options, zero retraces, fast offline', async () => {
    const t0 = performance.now();
    const options = await generateScenicRouteOptions(osmData, START, END, {
      skipDirections: true,
    });
    const elapsedMs = performance.now() - t0;

    // Solo / quiet hosts: ~0.7–0.9s. Under a fully parallel Vitest suite the
    // same work can contend for CPU — keep a 2.5s ceiling so the invariant
    // stays "fast offline" without flake, while still catching multi-second
    // regressions.
    expect(elapsedMs).toBeLessThan(2500);
    expect(options.length).toBe(3);
    expect(new Set(options.map(o => o.name)).size).toBe(3);

    for (const option of options) {
      expect(option.strategy).toBe('scenic');
      expect(option.totalTwistiness ?? 0).toBeGreaterThan(1.5);
      expect(option.distance ?? 0).toBeGreaterThan(20);
      expect(option.distance ?? 0).toBeLessThan(120);
      expect(option.pathGeometry?.length ?? 0).toBeGreaterThan(20);
      expect(option.waypoints.length).toBeLessThanOrEqual(9);

      // Contiguous polyline: successive vertices stay on-road scale (< 2 km hops).
      const geom = option.pathGeometry!;
      for (let i = 1; i < geom.length; i++) {
        expect(calculateDistance(geom[i - 1], geom[i])).toBeLessThan(2000);
      }
    }

    // Options must disagree on corridors (distances not identical).
    const distances = options.map(o => o.distance ?? 0);
    expect(new Set(distances.map(d => d.toFixed(1))).size).toBeGreaterThan(1);

    // Graph-level invariants: no out-and-back retraces, ≤75% pairwise overlap.
    const graph = buildRoadGraph(osmData);
    const snapped = snapEndpointsToSharedComponent(graph, START, END);
    expect(snapped).not.toBeNull();

    const spur = findDestinationScenicSpur(graph, snapped!.endNode);
    const primary = findScenicPathWithCorridorCompletion(
      graph,
      snapped!.startNode.id,
      snapped!.endNode.id,
      CORE_SCENIC_PROFILE,
      spur
    );
    expect(primary).not.toBeNull();

    const paths = selectCorridorDiversePaths(
      graph,
      snapped!.startNode.id,
      snapped!.endNode.id,
      CORE_SCENIC_PROFILE,
      spur,
      primary!
    );

    expect(paths.length).toBe(3);
    for (const path of paths) {
      expect(hasUndirectedRetrace(path)).toBe(false);
      expect(path.averageTwistiness).toBeGreaterThan(1.5);
      expect(path.totalLengthMeters).toBeGreaterThan(20_000);
    }

    expect(pathOverlapFraction(paths[0], paths[1])).toBeLessThanOrEqual(0.75);
    expect(pathOverlapFraction(paths[0], paths[2])).toBeLessThanOrEqual(0.75);
    expect(pathOverlapFraction(paths[1], paths[2])).toBeLessThanOrEqual(0.75);
  });
});
