/**
 * Live Overpass check for adaptive diversity escalation.
 * Run: npx tsx scripts/verifyEscalationLive.ts
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { clearAllOsmCaches, osmClient } from '../src/services/osm/osmClient';
import { buildRoadGraph, snapEndpointsToSharedComponent } from '../src/utils/routing/roadGraph';
import { CORE_SCENIC_PROFILE, pathOverlapFraction } from '../src/utils/routing/graphRouter';
import {
  deriveRouteOptionTitles,
  selectCorridorDiversePaths,
} from '../src/utils/routing/graphRouteGenerator';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from '../src/utils/routing/scenicSpur';
import { stripOutAndBackSpurs } from '../src/utils/routing/pathContiguity';
import { Coordinates } from '../src/types';

const CORRIDORS: { name: string; start: Coordinates; end: Coordinates; cache: string }[] = [
  {
    name: 'Hooleys → Farmhouse 78',
    start: { lat: 32.7371474, lon: -116.939942 },
    end: { lat: 33.1095066, lon: -116.6744559 },
    cache: '/tmp/canyontour_hooley_farmhouse_osm.json',
  },
  {
    name: 'Bird Rock → Palomar',
    start: { lat: 32.8790118, lon: -117.2325729 },
    end: { lat: 33.3539758, lon: -116.8613743 },
    cache: '/tmp/canyontour_birdrock_palomar_osm.json',
  },
  {
    name: 'San Jose → Santa Cruz',
    start: { lat: 37.3361663, lon: -121.890591 },
    end: { lat: 36.9743626, lon: -122.0294673 },
    cache: '/tmp/canyontour_sanjose_santacruz_osm.json',
  },
];

function topRoads(
  path: { edges: { tags: Record<string, unknown>; lengthMeters: number }[] },
  n = 6
): string {
  const byName = new Map<string, number>();
  for (const edge of path.edges) {
    const name =
      typeof edge.tags.name === 'string' && edge.tags.name.length > 0
        ? edge.tags.name
        : typeof edge.tags.ref === 'string'
          ? String(edge.tags.ref)
          : '(unnamed)';
    byName.set(name, (byName.get(name) ?? 0) + edge.lengthMeters);
  }
  return [...byName.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, n)
    .map(([name, m]) => `${name} ${(m / 1000).toFixed(1)}km`)
    .join(', ');
}

async function loadOsm(cache: string, start: Coordinates, end: Coordinates) {
  if (existsSync(cache)) {
    console.log(`  Using cache ${cache}`);
    return JSON.parse(readFileSync(cache, 'utf8'));
  }
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      clearAllOsmCaches();
      console.log(`  Fetching Overpass (attempt ${attempt})…`);
      const osm = await osmClient.fetchRoadData(start, end);
      if (!osm) throw new Error('null osm');
      writeFileSync(cache, JSON.stringify(osm));
      console.log(`  Cached ${cache}`);
      return osm;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.log(`  Fetch failed: ${msg}`);
      await new Promise(r => setTimeout(r, 5000 * attempt));
    }
  }
  throw new Error('Overpass failed after retries');
}

async function run(corridor: (typeof CORRIDORS)[0]) {
  console.log(`\n=== ${corridor.name} ===`);
  const osm = await loadOsm(corridor.cache, corridor.start, corridor.end);
  const graph = buildRoadGraph(osm);
  const snapped = snapEndpointsToSharedComponent(graph, corridor.start, corridor.end);
  if (!snapped) {
    console.log('  FAILED snap');
    return;
  }
  const spur = findDestinationScenicSpur(graph, snapped.endNode);
  const primaryRaw = findScenicPathWithCorridorCompletion(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    spur
  );
  if (!primaryRaw) {
    console.log('  FAILED primary');
    return;
  }
  const primary = stripOutAndBackSpurs(primaryRaw);
  const kept = selectCorridorDiversePaths(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    spur,
    primary
  );
  const titles = deriveRouteOptionTitles(kept);
  console.log(`  KEPT OPTIONS (${kept.length}):`);
  kept.forEach((p, i) => {
    const ov =
      i === 0 ? '—' : `${(pathOverlapFraction(p, primary) * 100).toFixed(1)}% vs opt1`;
    console.log(
      `    ${i + 1}. ${titles[i]} | ${(p.totalLengthMeters / 1000).toFixed(1)} km twist ${p.averageTwistiness.toFixed(2)} | overlap ${ov}`
    );
    console.log(`       roads: ${topRoads(p)}`);
  });

  if (corridor.name.startsWith('Hooleys')) {
    const o1 = topRoads(kept[0]);
    console.log(`  Option1 Lyons Valley? ${/Lyons Valley/i.test(o1)}`);
    console.log(`  Option1 CA-79/79? ${/79|CA-79|Route 79/i.test(o1)}`);
    const sunrise = kept.find(
      (p, i) => i > 0 && /Sunrise/i.test(topRoads(p, 8))
    );
    console.log(`  Has Sunrise alt? ${Boolean(sunrise)}`);
    if (sunrise) {
      console.log(`  Sunrise keeps Lyons Valley? ${/Lyons Valley/i.test(topRoads(sunrise, 8))}`);
    }
  }
}

async function main() {
  for (const c of CORRIDORS) {
    await run(c);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
