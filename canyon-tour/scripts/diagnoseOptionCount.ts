/**
 * Live Overpass diagnostic: how many corridor-diverse options each corridor
 * yields, and why candidates fail (quality / overlap / retrace).
 *
 * Run: npx tsx scripts/diagnoseOptionCount.ts
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { clearAllOsmCaches, osmClient } from '../src/services/osm/osmClient';
import { buildRoadGraph, snapEndpointsToSharedComponent } from '../src/utils/routing/roadGraph';
import {
  CORE_SCENIC_PROFILE,
  ROAD_CONTINUITY_SWITCH_METERS,
  pathOverlapFraction,
} from '../src/utils/routing/graphRouter';
import {
  buildDiversityPenaltyMaps,
  deriveRouteOptionTitles,
  findScenicPathThroughVias,
  passesScenicQualityBar,
  selectCorridorDiversePaths,
} from '../src/utils/routing/graphRouteGenerator';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from '../src/utils/routing/scenicSpur';
import { hasUndirectedRetrace, stripOutAndBackSpurs } from '../src/utils/routing/pathContiguity';
import { Coordinates } from '../src/types';
import { findFastestPath } from '../src/utils/routing/graphRouter';

const CORRIDORS: { name: string; start: Coordinates; end: Coordinates; cache: string }[] = [
  {
    name: 'Bird Rock → Palomar',
    start: { lat: 32.8790118, lon: -117.2325729 },
    end: { lat: 33.3539758, lon: -116.8613743 },
    cache: '/tmp/canyontour_birdrock_palomar_osm.json',
  },
  {
    name: 'Hooleys → Farmhouse 78',
    start: { lat: 32.7371474, lon: -116.939942 },
    end: { lat: 33.1095066, lon: -116.6744559 },
    cache: '/tmp/canyontour_hooley_farmhouse_osm.json',
  },
  {
    name: 'San Jose → Santa Cruz',
    start: { lat: 37.3361663, lon: -121.890591 },
    end: { lat: 36.9743626, lon: -122.0294673 },
    cache: '/tmp/canyontour_sanjose_santacruz_osm.json',
  },
];

function roadLabel(tags: Record<string, unknown>): string {
  if (typeof tags.name === 'string' && tags.name.length > 0) return tags.name;
  if (typeof tags.ref === 'string' && tags.ref.length > 0) return String(tags.ref);
  return `(unnamed ${tags.highway})`;
}

function topRoads(path: { edges: { tags: Record<string, unknown>; lengthMeters: number }[] }, n = 6) {
  const byName = new Map<string, number>();
  for (const edge of path.edges) {
    const name = roadLabel(edge.tags);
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
  clearAllOsmCaches();
  console.log(`  Fetching Overpass…`);
  const osm = await osmClient.fetchRoadData(start, end);
  if (!osm) throw new Error('Overpass fetch failed');
  writeFileSync(cache, JSON.stringify(osm));
  console.log(`  Cached ${cache}`);
  return osm;
}

async function diagnose(corridor: (typeof CORRIDORS)[0]) {
  console.log(`\n=== ${corridor.name} ===`);
  console.log(`  Continuity switch meters: ${ROAD_CONTINUITY_SWITCH_METERS}`);
  const osm = await loadOsm(corridor.cache, corridor.start, corridor.end);
  const graph = buildRoadGraph(osm);
  const snapped = snapEndpointsToSharedComponent(graph, corridor.start, corridor.end);
  if (!snapped) {
    console.log('  FAILED snap');
    return;
  }
  const { startNode, endNode } = snapped;
  console.log(`  Graph: ${graph.nodes.size} nodes, ${graph.edges.size} edges`);

  const spur = findDestinationScenicSpur(graph, endNode);
  const primaryRaw = findScenicPathWithCorridorCompletion(
    graph,
    startNode.id,
    endNode.id,
    CORE_SCENIC_PROFILE,
    spur
  );
  if (!primaryRaw) {
    console.log('  FAILED primary');
    return;
  }
  const primary = stripOutAndBackSpurs(primaryRaw);
  console.log(
    `  Primary: ${(primary.totalLengthMeters / 1000).toFixed(1)} km, twist ${primary.averageTwistiness.toFixed(2)}`
  );
  console.log(`  Primary roads: ${topRoads(primary)}`);

  const fastestAvoidHw = findFastestPath(graph, startNode.id, endNode.id, {
    avoidHighways: true,
  });
  const penaltyMaps = buildDiversityPenaltyMaps(graph, primary, spur, fastestAvoidHw);
  console.log(`  Diversity penalty maps: ${penaltyMaps.length}`);

  let considered = 0;
  let failQuality = 0;
  let failRetrace = 0;
  let failOverlapPrimary = 0;
  let accepted = 0;
  const acceptedSummaries: string[] = [];

  for (let i = 0; i < penaltyMaps.length; i++) {
    const raw = findScenicPathThroughVias(
      graph,
      startNode.id,
      endNode.id,
      CORE_SCENIC_PROFILE,
      spur,
      [],
      penaltyMaps[i]
    );
    if (!raw) {
      console.log(`  map[${i}]: null path`);
      continue;
    }
    considered++;
    const candidate = stripOutAndBackSpurs(raw);
    const roads = topRoads(candidate, 5);
    const overlap = pathOverlapFraction(candidate, primary);
    if (!passesScenicQualityBar(candidate, primary)) {
      failQuality++;
      console.log(
        `  map[${i}]: FAIL quality  overlap=${(overlap * 100).toFixed(1)}% twist=${candidate.averageTwistiness.toFixed(2)}  ${roads}`
      );
      continue;
    }
    if (hasUndirectedRetrace(candidate)) {
      failRetrace++;
      console.log(`  map[${i}]: FAIL retrace  ${roads}`);
      continue;
    }
    if (overlap > 0.75) {
      failOverlapPrimary++;
      console.log(`  map[${i}]: FAIL overlap-primary ${(overlap * 100).toFixed(1)}%  ${roads}`);
      continue;
    }
    // Dedup check against previously accepted — approximate by road summary
    if (acceptedSummaries.includes(roads)) {
      console.log(`  map[${i}]: FAIL dedup-ish  ${roads}`);
      continue;
    }
    accepted++;
    acceptedSummaries.push(roads);
    console.log(
      `  map[${i}]: ACCEPT overlap=${(overlap * 100).toFixed(1)}% twist=${candidate.averageTwistiness.toFixed(2)}  ${roads}`
    );
  }

  const kept = selectCorridorDiversePaths(
    graph,
    startNode.id,
    endNode.id,
    CORE_SCENIC_PROFILE,
    spur,
    primary
  );
  const titles = deriveRouteOptionTitles(kept);
  console.log(`\n  KEPT OPTIONS (${kept.length}):`);
  kept.forEach((p, i) => {
    console.log(
      `    ${i + 1}. ${titles[i]} | ${(p.totalLengthMeters / 1000).toFixed(1)} km twist ${p.averageTwistiness.toFixed(2)} | ${topRoads(p, 4)}`
    );
  });
  console.log(
    `  Candidate funnel: considered=${considered} qualityFail=${failQuality} retrace=${failRetrace} overlapP=${failOverlapPrimary} accepted≈${accepted}`
  );
}

async function main() {
  mkdirSync('/tmp', { recursive: true });
  for (const c of CORRIDORS) {
    await diagnose(c);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
