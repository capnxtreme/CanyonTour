/**
 * Live benchmark: real UI autocomplete coords for
 *   Hooleys, El Cajon, CA → Farmhouse 78, Santa Ysabel, CA
 *
 * Run: npx tsx scripts/benchmarkHooleyFarmhouse.ts
 * Optional: CACHE=/tmp/hooley_farmhouse_osm.json
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { clearAllOsmCaches, osmClient } from '../src/services/osm/osmClient';
import { buildRoadGraph, snapEndpointsToSharedComponent } from '../src/utils/routing/roadGraph';
import {
  CORE_SCENIC_PROFILE,
  pathUsesMotorwayEdges,
  scenicPathAvoidsHighways,
} from '../src/utils/routing/graphRouter';
import {
  deriveRouteOptionTitles,
  findScenicPathThroughVias,
  pathToWaypoints,
  selectCorridorDiversePaths,
} from '../src/utils/routing/graphRouteGenerator';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from '../src/utils/routing/scenicSpur';
import { buildAvoidRoadPenalties } from '../src/utils/routing/avoidRoads';
import { buildGoogleMapsDirUrl } from '../src/utils/googleMapsUrl';
import { Coordinates } from '../src/types';

/** Nominatim: Hooleys, 2955 Jamacha Road, El Cajon */
const HOOLEYS: Coordinates = { lat: 32.7371474, lon: -116.939942 };
/** Nominatim: Farmhouse 78, Santa Ysabel */
const FARMHOUSE78: Coordinates = { lat: 33.1095066, lon: -116.6744559 };
/** Nominatim: Barona Resort & Casino */
const BARONA: Coordinates = { lat: 32.9394595, lon: -116.8735402 };

const CACHE = process.env.CACHE || '/tmp/hooley_farmhouse_osm.json';

function roadLabel(tags: Record<string, unknown>): string {
  if (typeof tags.name === 'string' && tags.name.length > 0) return tags.name;
  if (typeof tags.ref === 'string' && tags.ref.length > 0) return String(tags.ref);
  return `(unnamed ${tags.highway})`;
}

function orderedRoadBreakdown(path: { edges: { tags: Record<string, unknown>; lengthMeters: number }[] }) {
  const seq: { name: string; meters: number }[] = [];
  for (const edge of path.edges) {
    const name = roadLabel(edge.tags);
    if (seq.length > 0 && seq[seq.length - 1].name === name) {
      seq[seq.length - 1].meters += edge.lengthMeters;
    } else {
      seq.push({ name, meters: edge.lengthMeters });
    }
  }
  return seq;
}

async function verifyWithOsrm(
  start: Coordinates,
  end: Coordinates,
  pins: { lat: number; lon: number }[]
): Promise<{ ok: boolean; km: number; minutes: number; roads: string[] }> {
  const coords = [
    `${start.lon},${start.lat}`,
    ...pins.map(p => `${p.lon},${p.lat}`),
    `${end.lon},${end.lat}`,
  ].join(';');
  const url =
    `https://router.project-osrm.org/route/v1/driving/${coords}` +
    `?overview=false&steps=true&geometries=geojson`;

  const response = await fetch(url, {
    headers: { 'User-Agent': 'CanyonTour/1.0 (scenic route planner)' },
  });
  if (!response.ok) throw new Error(`OSRM HTTP ${response.status}`);
  const data = await response.json();
  if (data.code !== 'Ok' || !data.routes?.[0]) {
    throw new Error(`OSRM error: ${data.code || 'unknown'}`);
  }

  const route = data.routes[0];
  const roads: string[] = [];
  for (const leg of route.legs) {
    for (const step of leg.steps) {
      const name = step.name || step.ref || '';
      if (!name) continue;
      if (roads.length === 0 || roads[roads.length - 1] !== name) roads.push(name);
    }
  }
  return { ok: true, km: route.distance / 1000, minutes: route.duration / 60, roads };
}

async function loadOsm(start: Coordinates, end: Coordinates, cachePath: string) {
  if (existsSync(cachePath) && process.env.FORCE_LIVE !== '1') {
    console.log('Loading cached OSM from', cachePath);
    return JSON.parse(readFileSync(cachePath, 'utf8'));
  }
  await clearAllOsmCaches();
  const fetched = await osmClient.fetchRoadData(start, end);
  if (!fetched) {
    console.error('Overpass fetch failed');
    process.exit(1);
  }
  writeFileSync(cachePath, JSON.stringify(fetched));
  console.log(`Cached ${fetched.elements?.length || 0} elements → ${cachePath}`);
  return fetched;
}

async function runPair(label: string, start: Coordinates, end: Coordinates, cachePath: string) {
  console.log(`\n======== ${label} ========`);
  console.log(`Start ${start.lat},${start.lon} → End ${end.lat},${end.lon}`);

  const osmData = await loadOsm(start, end, cachePath);
  const graph = buildRoadGraph(osmData);
  const snapped = snapEndpointsToSharedComponent(graph, start, end);
  if (!snapped) {
    console.error('Failed to snap endpoints');
    process.exit(1);
  }
  console.log(`Snapped start=${snapped.startNode.id} end=${snapped.endNode.id}`);

  const spur = findDestinationScenicSpur(graph, snapped.endNode);
  const primary = findScenicPathWithCorridorCompletion(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    spur
  );
  if (!primary) {
    console.error('No scenic path');
    process.exit(1);
  }

  const paths = selectCorridorDiversePaths(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    spur,
    primary
  );
  const titles = deriveRouteOptionTitles(paths);
  const results: { title: string; pins: number; lyonsPins: number; url: string }[] = [];

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const waypoints = pathToWaypoints(path, CORE_SCENIC_PROFILE, graph, spur, paths.slice(0, i));
    const avoidHighways = scenicPathAvoidsHighways(path);
    const pins = waypoints
      .filter(w => w.coordinates)
      .map(w => ({ lat: w.coordinates!.lat, lon: w.coordinates!.lon }));
    const url = buildGoogleMapsDirUrl({
      origin: `${start.lat},${start.lon}`,
      destination: `${end.lat},${end.lon}`,
      waypoints: pins,
      travelmode: 'driving',
      avoidHighways,
    });

    const lyonsPins = waypoints.filter(w =>
      (w.location || '').toLowerCase().includes('lyons valley')
    );
    const roads = orderedRoadBreakdown(path);
    const lyonsKm =
      roads
        .filter(r => r.name.toLowerCase().includes('lyons valley'))
        .reduce((s, r) => s + r.meters, 0) / 1000;

    console.log(`\n--- Option ${i + 1}: ${titles[i]} ---`);
    console.log(
      `  ${(path.totalLengthMeters / 1000).toFixed(1)} km, twist ${path.averageTwistiness.toFixed(2)}, pins=${waypoints.length}, avoidHw=${avoidHighways}`
    );
    console.log(`  Lyons Valley on path: ${lyonsKm.toFixed(1)} km; Lyons Valley pins: ${lyonsPins.length}`);
    console.log(`  Pin roads: ${waypoints.map(w => w.location).join(' | ') || '(none)'}`);
    console.log(
      `  Corridor: ${roads
        .filter(r => r.meters >= 1500)
        .map(r => `${r.name} ${(r.meters / 1000).toFixed(1)}km`)
        .join(' → ')}`
    );
    console.log(`  Maps: ${url}`);

    try {
      const osrm = await verifyWithOsrm(start, end, pins);
      const hasLyons = osrm.roads.some(r => r.toLowerCase().includes('lyons'));
      console.log(
        `  OSRM: ${osrm.km.toFixed(1)} km, ${osrm.minutes.toFixed(0)} min; Lyons=${hasLyons}`
      );
      console.log(`  OSRM roads: ${osrm.roads.filter(Boolean).slice(0, 24).join(' → ')}`);
    } catch (err) {
      console.log(`  OSRM: ${(err as Error).message}`);
    }

    results.push({ title: titles[i], pins: waypoints.length, lyonsPins: lyonsPins.length, url });

    if (i === 0 && label.includes('Farmhouse')) {
      if (lyonsKm < 5) {
        console.error('FAIL: Option 1 path barely uses Lyons Valley');
        process.exit(1);
      }
      if (lyonsPins.length < 2) {
        console.error(`FAIL: Option 1 expected ≥2 Lyons Valley pins, got ${lyonsPins.length}`);
        process.exit(1);
      }
      if (waypoints.length < 5) {
        console.error(`FAIL: Option 1 expected ≥5 total pins, got ${waypoints.length}`);
        process.exit(1);
      }
    }
  }

  return results;
}

async function runAvoidOldHwy80(start: Coordinates, end: Coordinates, cachePath: string) {
  console.log('\n======== Avoid Old Highway 80 (Hooleys → Farmhouse 78) ========');
  const osmData = await loadOsm(start, end, cachePath);
  const graph = buildRoadGraph(osmData);
  const snapped = snapEndpointsToSharedComponent(graph, start, end);
  if (!snapped) {
    console.error('Failed to snap endpoints');
    process.exit(1);
  }
  const spur = findDestinationScenicSpur(graph, snapped.endNode);
  const avoidPenalties = buildAvoidRoadPenalties(graph, ['Old Highway 80']);
  console.log(`Avoid penalties applied to ${avoidPenalties.size} edges`);

  const primary = findScenicPathThroughVias(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    spur,
    [],
    avoidPenalties.size > 0 ? avoidPenalties : undefined
  );
  if (!primary) {
    console.error('No path with Old Highway 80 avoided');
    process.exit(1);
  }

  const paths = selectCorridorDiversePaths(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    spur,
    primary,
    { basePenalties: avoidPenalties.size > 0 ? avoidPenalties : undefined }
  );
  const titles = deriveRouteOptionTitles(paths);

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const roads = orderedRoadBreakdown(path);
    const avoidHighways = scenicPathAvoidsHighways(path);
    const usesMotorway = pathUsesMotorwayEdges(path);
    const oldHwyKm =
      roads
        .filter(r => /old\s*highway\s*80/i.test(r.name))
        .reduce((s, r) => s + r.meters, 0) / 1000;
    const sunriseKm =
      roads
        .filter(r => /sunrise/i.test(r.name))
        .reduce((s, r) => s + r.meters, 0) / 1000;
    const i8Km =
      roads
        .filter(r => /^I-?8$/i.test(r.name) || /interstate\s*8/i.test(r.name))
        .reduce((s, r) => s + r.meters, 0) / 1000;

    console.log(`\n--- Avoid-option ${i + 1}: ${titles[i]} ---`);
    console.log(
      `  ${(path.totalLengthMeters / 1000).toFixed(1)} km, twist ${path.averageTwistiness.toFixed(2)}, avoidHw=${avoidHighways}, motorway=${usesMotorway}`
    );
    console.log(
      `  Old Hwy 80: ${oldHwyKm.toFixed(1)} km; Sunrise: ${sunriseKm.toFixed(1)} km; I-8-ish: ${i8Km.toFixed(1)} km`
    );
    console.log(
      `  Corridor: ${roads
        .filter(r => r.meters >= 1500)
        .map(r => `${r.name} ${(r.meters / 1000).toFixed(1)}km`)
        .join(' → ')}`
    );
  }
}

async function main() {
  const farmhouse = await runPair(
    'Hooleys → Farmhouse 78',
    HOOLEYS,
    FARMHOUSE78,
    CACHE
  );
  await runPair('Hooleys → Barona', HOOLEYS, BARONA, '/tmp/hooley_barona_osm.json');
  await runAvoidOldHwy80(HOOLEYS, FARMHOUSE78, CACHE);

  console.log('\n======== Summary (Farmhouse Option pins) ========');
  for (const r of farmhouse) {
    console.log(`  ${r.title}: ${r.pins} pins (${r.lyonsPins} Lyons Valley)`);
    console.log(`    ${r.url}`);
  }
  console.log('\nAll corridor checks passed.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
