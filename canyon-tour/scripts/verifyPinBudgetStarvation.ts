/**
 * Live Overpass verification for canyon-lock / unique-corridor pin-budget
 * starvation (Bird Rock → Palomar Option 2 CA-79→CA-76 gap).
 *
 * Also re-checks Hooleys → Farmhouse 78 and San Jose → Santa Cruz.
 *
 * Run from canyon-tour/:
 *   npx tsx scripts/verifyPinBudgetStarvation.ts
 *   FORCE_LIVE=1 npx tsx scripts/verifyPinBudgetStarvation.ts
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { clearAllOsmCaches, osmClient } from '../src/services/osm/osmClient';
import { buildRoadGraph, snapEndpointsToSharedComponent } from '../src/utils/routing/roadGraph';
import {
  CORE_SCENIC_PROFILE,
  GraphPath,
  scenicPathAvoidsHighways,
} from '../src/utils/routing/graphRouter';
import {
  deriveRouteOptionTitles,
  pathToWaypoints,
  selectCorridorDiversePaths,
} from '../src/utils/routing/graphRouteGenerator';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from '../src/utils/routing/scenicSpur';
import { Coordinates, SuggestedWaypoint } from '../src/types';

const CORRIDORS: {
  label: string;
  start: Coordinates;
  end: Coordinates;
  cache: string;
}[] = [
  {
    label: 'Bird Rock Coffee → Palomar Observatory',
    start: { lat: 32.8790118, lon: -117.2325729 },
    end: { lat: 33.3539758, lon: -116.8613743 },
    cache: '/tmp/birdrock_palomar_osm.json',
  },
  {
    label: 'Hooleys → Farmhouse 78',
    start: { lat: 32.7371474, lon: -116.939942 },
    end: { lat: 33.1095066, lon: -116.6744559 },
    cache: '/tmp/hooley_farmhouse_osm.json',
  },
  {
    label: 'San Jose → Santa Cruz',
    start: { lat: 37.3361663, lon: -121.890591 },
    end: { lat: 36.9743626, lon: -122.0294673 },
    cache: '/tmp/sanjose_santacruz_osm.json',
  },
];

function distanceAlongPath(
  path: GraphPath,
  pin: SuggestedWaypoint
): number {
  if (!pin.coordinates) return NaN;
  let best = Infinity;
  let along = 0;
  let cursor = 0;
  for (const edge of path.edges) {
    for (let i = 0; i < edge.geometry.length; i++) {
      const p = edge.geometry[i];
      const dlat = p.lat - pin.coordinates.lat;
      const dlon = p.lon - pin.coordinates.lon;
      const d = Math.hypot(dlat, dlon);
      if (d < best) {
        best = d;
        along = cursor;
      }
      if (i > 0) {
        const prev = edge.geometry[i - 1];
        const r = 6371000;
        const φ1 = (prev.lat * Math.PI) / 180;
        const φ2 = (p.lat * Math.PI) / 180;
        const Δφ = ((p.lat - prev.lat) * Math.PI) / 180;
        const Δλ = ((p.lon - prev.lon) * Math.PI) / 180;
        const a =
          Math.sin(Δφ / 2) ** 2 +
          Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) ** 2;
        cursor += 2 * r * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      }
    }
  }
  return along;
}

async function loadOsm(start: Coordinates, end: Coordinates, cachePath: string) {
  if (existsSync(cachePath) && process.env.FORCE_LIVE !== '1') {
    console.log('Loading cached OSM from', cachePath);
    return JSON.parse(readFileSync(cachePath, 'utf8'));
  }
  await clearAllOsmCaches();
  console.log('Fetching live Overpass…');
  const fetched = await osmClient.fetchRoadData(start, end);
  if (!fetched) {
    console.error('Overpass fetch failed');
    process.exit(1);
  }
  writeFileSync(cachePath, JSON.stringify(fetched));
  console.log(`Cached ${fetched.elements?.length || 0} elements → ${cachePath}`);
  return fetched;
}

function printPinTable(path: GraphPath, pins: SuggestedWaypoint[]) {
  const rows = pins.map((pin, i) => {
    const km = distanceAlongPath(path, pin) / 1000;
    return {
      i: i + 1,
      reason: pin.pinReason ?? '?',
      road: pin.location,
      km,
    };
  });
  console.log(
    '  #  pinReason          km     gap    road'
  );
  let prevKm = 0;
  for (const row of rows) {
    const gap = row.km - prevKm;
    console.log(
      `  ${String(row.i).padStart(1)}  ${row.reason.padEnd(16)}  ${row.km
        .toFixed(1)
        .padStart(6)}  ${gap.toFixed(1).padStart(5)}  ${row.road}`
    );
    prevKm = row.km;
  }
  if (rows.length > 0) {
    const endKm = path.totalLengthMeters / 1000;
    const tailGap = endKm - rows[rows.length - 1].km;
    console.log(
      `  –  (destination)      ${endKm.toFixed(1).padStart(6)}  ${tailGap
        .toFixed(1)
        .padStart(5)}`
    );
    const maxGap = Math.max(
      ...rows.map((r, i) => r.km - (i === 0 ? 0 : rows[i - 1].km)),
      tailGap
    );
    console.log(`  Max consecutive pin gap: ${maxGap.toFixed(1)} km`);
    return maxGap;
  }
  console.log('  (no intermediate pins)');
  return path.totalLengthMeters / 1000;
}

async function runCorridor(corridor: (typeof CORRIDORS)[number]) {
  console.log(`\n======== ${corridor.label} ========`);
  console.log(
    `Start ${corridor.start.lat},${corridor.start.lon} → End ${corridor.end.lat},${corridor.end.lon}`
  );

  const osmData = await loadOsm(corridor.start, corridor.end, corridor.cache);
  const graph = buildRoadGraph(osmData);
  console.log(`Graph: ${graph.nodes.size} nodes, ${graph.edges.size} edges`);

  const snapped = snapEndpointsToSharedComponent(graph, corridor.start, corridor.end);
  if (!snapped) {
    console.error('Failed to snap endpoints');
    process.exit(1);
  }
  const { startNode, endNode } = snapped;

  const destinationSpur = findDestinationScenicSpur(graph, endNode);
  const primary = findScenicPathWithCorridorCompletion(
    graph,
    startNode.id,
    endNode.id,
    CORE_SCENIC_PROFILE,
    destinationSpur
  );
  if (!primary) {
    console.error('No scenic path');
    process.exit(1);
  }

  const paths = selectCorridorDiversePaths(
    graph,
    startNode.id,
    endNode.id,
    CORE_SCENIC_PROFILE,
    destinationSpur,
    primary
  );
  const titles = deriveRouteOptionTitles(paths);
  console.log(`Options: ${paths.length}`);

  let worstGap = 0;
  paths.forEach((path, idx) => {
    const prior = paths.slice(0, idx);
    const pins = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      destinationSpur,
      prior
    );
    const avoid = scenicPathAvoidsHighways(path);
    const km = path.totalLengthMeters / 1000;
    const mi = km * 0.621371;
    console.log(
      `\n--- Option ${idx + 1}: ${titles[idx] ?? '(untitled)'} ---`
    );
    console.log(
      `  ${km.toFixed(1)} km / ${mi.toFixed(1)} mi | avoidHighways=${avoid} | pins=${pins.length}/9`
    );
    const reasons = pins.map(p => p.pinReason).join(', ');
    console.log(`  reasons: ${reasons || '(none)'}`);

    // Duplicate unique+canyon on same road within ~8 km (long CA-79 spaced
    // locks are fine; Gopher-Canyon–class doubles are not).
    const withKm = pins.map(pin => ({
      pin,
      km: distanceAlongPath(path, pin) / 1000,
    }));
    for (let i = 0; i < withKm.length; i++) {
      for (let j = i + 1; j < withKm.length; j++) {
        const a = withKm[i];
        const b = withKm[j];
        if (a.pin.location !== b.pin.location) continue;
        const reasons = new Set([a.pin.pinReason, b.pin.pinReason]);
        if (
          reasons.has('unique-corridor') &&
          reasons.has('canyon-lock') &&
          Math.abs(a.km - b.km) < 8
        ) {
          console.log(
            `  ⚠ stacked unique+canyon within 8 km on ${a.pin.location}`
          );
        }
      }
    }

    const gap = printPinTable(path, pins);
    worstGap = Math.max(worstGap, gap);
  });

  return { options: paths.length, worstGap };
}

async function main() {
  const results: { label: string; options: number; worstGap: number }[] = [];
  for (const corridor of CORRIDORS) {
    const r = await runCorridor(corridor);
    results.push({ label: corridor.label, ...r });
  }

  console.log('\n======== SUMMARY ========');
  for (const r of results) {
    console.log(
      `${r.label}: ${r.options} options, worst pin gap ${r.worstGap.toFixed(1)} km`
    );
  }

  const bird = results.find(r => r.label.startsWith('Bird Rock'));
  if (bird && bird.worstGap > 50) {
    console.error(
      `\nFAIL: Bird Rock → Palomar still has a ${bird.worstGap.toFixed(1)} km unpinned gap (want ≤ 50 km)`
    );
    process.exit(1);
  }
  if (bird && bird.options < 3) {
    console.error('\nFAIL: Bird Rock → Palomar expected 3 options');
    process.exit(1);
  }
  const hooley = results.find(r => r.label.startsWith('Hooleys'));
  if (hooley && hooley.options < 3) {
    console.error('\nFAIL: Hooleys → Farmhouse expected 3 options');
    process.exit(1);
  }
  const sj = results.find(r => r.label.startsWith('San Jose'));
  if (sj && sj.options < 1) {
    console.error('\nFAIL: San Jose → Santa Cruz expected ≥1 option');
    process.exit(1);
  }
  if (sj && sj.options < 3) {
    console.log(
      `\nNOTE: San Jose → Santa Cruz returned ${sj.options} option(s) (corridor diversity; pin coverage still checked)`
    );
  }
  console.log('\nLive verification OK');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
