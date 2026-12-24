/**
 * Live benchmark: Hooley's Public House -> Wynola corridor.
 *
 * Runs the unified scenic multi-option generator, prints titles / road
 * breakdowns / pins / Google Maps URLs, and verifies each pin sequence
 * against public OSRM (real fastest-time router).
 *
 * Run: npx tsx scripts/benchmarkHooleyWynola.ts
 * Optional: CACHE=/tmp/hooley_wynola_osm.json (delete cache after Overpass query changes)
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { clearAllOsmCaches, osmClient } from '../src/services/osm/osmClient';
import { buildRotatedCorridorPolygon } from '../src/services/osm/corridorPolygon';
import { buildRoadGraph, snapEndpointsToSharedComponent } from '../src/utils/routing/roadGraph';
import {
  findFastestPath,
  pathOverlapFraction,
  CORE_SCENIC_PROFILE,
  GraphPath,
  scenicPathAvoidsHighways,
} from '../src/utils/routing/graphRouter';
import {
  deriveRouteOptionTitles,
  pathToWaypoints,
  selectCorridorDiversePaths,
  summarizeProminentRoads,
} from '../src/utils/routing/graphRouteGenerator';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from '../src/utils/routing/scenicSpur';
import { buildGoogleMapsDirUrl } from '../src/utils/googleMapsUrl';
import { Coordinates } from '../src/types';
import { calculateDistance } from '../src/utils/routing/geoUtils';

const START: Coordinates = { lat: 32.7435, lon: -116.9355 };
const END: Coordinates = { lat: 33.0985, lon: -116.6445 };
const CACHE = process.env.CACHE || '/tmp/hooley_wynola_osm.json';

const TARGET_ROADS = [
  'Lyons Valley',
  'Japatul Valley',
  'Sunrise Highway',
  'Wynola',
  'Route 79',
  'Firefighter Steven Rucker',
  'Banner',
];

const FORBIDDEN_DETOURS = [
  'Riverside Drive',
  'Viejas Boulevard',
  'Farmer Road',
  'Boulder Creek',
  'Skyline Truck Trail',
  'Engineers Road',
  'Eagle Peak',
];

function roadLabel(tags: Record<string, unknown>): string {
  if (typeof tags.name === 'string' && tags.name.length > 0) return tags.name;
  if (typeof tags.ref === 'string' && tags.ref.length > 0) return String(tags.ref);
  return `(unnamed ${tags.highway})`;
}

function matchesTarget(label: string): string | null {
  for (const target of TARGET_ROADS) {
    if (label.toLowerCase().includes(target.toLowerCase())) return target;
  }
  return null;
}

function buildGoogleMapsUrl(
  start: Coordinates,
  end: Coordinates,
  pins: { lat: number; lon: number }[],
  avoidHighways: boolean
): string {
  return buildGoogleMapsDirUrl({
    origin: `${start.lat},${start.lon}`,
    destination: `${end.lat},${end.lon}`,
    waypoints: pins,
    travelmode: 'driving',
    avoidHighways,
  });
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
): Promise<{ ok: boolean; km: number; minutes: number; roads: string[]; hits: string[] }> {
  const coords = [
    `${start.lon},${start.lat}`,
    ...pins.map(p => `${p.lon},${p.lat}`),
    `${end.lon},${end.lat}`,
  ].join(';');
  // Public OSRM demo does not reliably support exclude=; pin geometry still
  // approximates Google with avoid=highways when pins sit on canyon roads.
  const url =
    `https://router.project-osrm.org/route/v1/driving/${coords}` +
    `?overview=false&steps=true&geometries=geojson`;

  const response = await fetch(url, {
    headers: { 'User-Agent': 'CanyonTour/1.0 (scenic route planner)' },
  });
  if (!response.ok) {
    throw new Error(`OSRM HTTP ${response.status}`);
  }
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

  const joined = roads.join(' | ').toLowerCase();
  const hits = TARGET_ROADS.filter(t => joined.includes(t.toLowerCase()));
  return {
    ok: true,
    km: route.distance / 1000,
    minutes: route.duration / 60,
    roads,
    hits,
  };
}

async function main() {
  const corridor = buildRotatedCorridorPolygon(START, END);
  console.log('Corridor poly:', corridor.overpassPolyFilter);
  console.log(
    `Direct distance: ${(calculateDistance(START, END) / 1000).toFixed(1)} km; ` +
      `half-width ${(corridor.halfWidthMeters / 1000).toFixed(1)} km`
  );

  let osmData: { elements: any[] };
  let liveFetchMs: number | null = null;
  if (existsSync(CACHE) && process.env.FORCE_LIVE !== '1') {
    console.log('Loading cached OSM from', CACHE);
    osmData = JSON.parse(readFileSync(CACHE, 'utf8'));
  } else {
    if (existsSync(CACHE) && process.env.FORCE_LIVE === '1') {
      console.log('FORCE_LIVE=1 — ignoring file cache at', CACHE);
    }
    await clearAllOsmCaches();
    const fetchStarted = Date.now();
    const fetched = await osmClient.fetchRoadData(START, END);
    liveFetchMs = Date.now() - fetchStarted;
    if (!fetched) {
      console.error('Overpass fetch failed');
      process.exit(1);
    }
    osmData = fetched;
    const json = JSON.stringify(osmData);
    writeFileSync(CACHE, json);
    const mb = Buffer.byteLength(json) / (1024 * 1024);
    console.log(
      `Live Overpass fetch: ${(liveFetchMs / 1000).toFixed(1)}s, ` +
        `${osmData.elements?.length || 0} elements (${mb.toFixed(2)} MB) → cached to ${CACHE}`
    );
  }

  const payloadMb = Buffer.byteLength(JSON.stringify(osmData)) / (1024 * 1024);
  console.log(
    `Payload: ${osmData.elements?.length || 0} elements, ${payloadMb.toFixed(2)} MB` +
      (liveFetchMs != null ? `, live fetch ${(liveFetchMs / 1000).toFixed(1)}s` : '')
  );

  const ways = osmData.elements.filter((e: any) => e.type === 'way' && e.tags);
  console.log(`OSM ways in corridor: ${ways.length}`);

  const hwyCounts: Record<string, number> = {};
  for (const w of ways) {
    const h = w.tags.highway;
    hwyCounts[h] = (hwyCounts[h] || 0) + 1;
  }
  console.log(
    'Highway classes fetched:',
    Object.entries(hwyCounts)
      .sort((a, b) => b[1] - a[1])
      .map(([k, v]) => `${k}=${v}`)
      .join(', ')
  );

  for (const target of TARGET_ROADS) {
    const hits = ways.filter(
      (w: any) => typeof w.tags.name === 'string' && w.tags.name.toLowerCase().includes(target.toLowerCase())
    );
    const classes = [...new Set(hits.map((w: any) => w.tags.highway))];
    console.log(`  In fetch: ${target.padEnd(28)} ways=${hits.length} classes=[${classes.join(',')}]`);
  }

  const graph = buildRoadGraph(osmData);
  console.log(`\nGraph: ${graph.nodes.size} nodes, ${graph.edges.size} edges`);

  const byName = new Map<string, { meters: number; twistinessSum: number; count: number; highways: Set<string> }>();
  graph.edges.forEach(edge => {
    const label = roadLabel(edge.tags);
    const target = matchesTarget(label);
    if (!target) return;
    const entry = byName.get(target) || { meters: 0, twistinessSum: 0, count: 0, highways: new Set() };
    entry.meters += edge.lengthMeters;
    entry.twistinessSum += edge.twistiness * edge.lengthMeters;
    entry.count += 1;
    entry.highways.add(edge.highway);
    byName.set(target, entry);
  });
  console.log('\nTarget roads in graph (after suitability filter):');
  for (const target of TARGET_ROADS) {
    const entry = byName.get(target);
    if (!entry) {
      console.log(`  MISSING: ${target}`);
      continue;
    }
    const avgT = entry.twistinessSum / entry.meters;
    console.log(
      `  ${target}: ${(entry.meters / 1000).toFixed(1)} km, ${entry.count} edges, ` +
        `avgTwist=${avgT.toFixed(2)}, highway=[${[...entry.highways].join(',')}]`
    );
  }

  const freewayEdges = [...graph.edges.values()].filter(e =>
    e.highway === 'motorway' || e.highway === 'trunk' || e.highway === 'motorway_link' || e.highway === 'trunk_link'
  );
  console.log(
    `Freeway edges in graph: ${freewayEdges.length} ` +
      `(${(freewayEdges.reduce((s, e) => s + e.lengthMeters, 0) / 1000).toFixed(1)} km)`
  );

  const snapped = snapEndpointsToSharedComponent(graph, START, END);
  if (!snapped) {
    console.error('Could not snap endpoints');
    process.exit(1);
  }
  console.log(`\nSnapped start=${snapped.startNode.id} end=${snapped.endNode.id}`);

  const fastestBaseline = findFastestPath(graph, snapped.startNode.id, snapped.endNode.id);
  if (fastestBaseline) {
    console.log('\n=== Fastest travel-time baseline (no avoid — may use freeways) ===');
    orderedRoadBreakdown(fastestBaseline)
      .filter(s => s.meters > 2000)
      .forEach(s => console.log(`  ${s.name}: ${(s.meters / 1000).toFixed(1)} km`));
  }

  const fastestAvoidHw = findFastestPath(graph, snapped.startNode.id, snapped.endNode.id, {
    avoidHighways: true,
  });
  if (fastestAvoidHw) {
    console.log('\n=== Fastest with avoid=highways (CA-94/CA-78 style shortcuts) ===');
    orderedRoadBreakdown(fastestAvoidHw)
      .filter(s => s.meters > 2000)
      .forEach(s => console.log(`  ${s.name}: ${(s.meters / 1000).toFixed(1)} km`));
  }

  const destinationSpur = findDestinationScenicSpur(graph, snapped.endNode);
  if (destinationSpur) {
    const entrance = graph.nodes.get(destinationSpur.entranceNodeId)!;
    console.log(
      `\nDestination spur: ${(destinationSpur.totalLengthMeters / 1000).toFixed(1)} km, ` +
        `entrance @ ${entrance.lat.toFixed(5)},${entrance.lon.toFixed(5)}`
    );
  } else {
    console.log('\nDestination spur: (none)');
  }

  const primary = findScenicPathWithCorridorCompletion(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    destinationSpur
  );
  if (!primary) {
    console.error('Unified scenic algorithm found no path');
    process.exit(1);
  }

  const paths: GraphPath[] = selectCorridorDiversePaths(
    graph,
    snapped.startNode.id,
    snapped.endNode.id,
    CORE_SCENIC_PROFILE,
    destinationSpur,
    primary
  );
  const titles = deriveRouteOptionTitles(paths);

  console.log(`\n=== Unified scenic options (${paths.length}) ===`);

  for (let i = 0; i < paths.length; i++) {
    const path = paths[i];
    const title = titles[i];
    const seq = orderedRoadBreakdown(path);
    const lyonsKm = seq.filter(s => s.name.includes('Lyons Valley')).reduce((a, s) => a + s.meters, 0) / 1000;
    const lyonsInGraph = (byName.get('Lyons Valley')?.meters || 0) / 1000;

    console.log(`\n=== Option ${i + 1}: ${title} ===`);
    console.log(
      `  ${(path.totalLengthMeters / 1000).toFixed(1)} km, twistiness ${path.averageTwistiness.toFixed(2)}, ${path.edges.length} edges`
    );
    console.log(`  Prominent roads: ${summarizeProminentRoads(path, 4).join(', ') || '(unnamed)'}`);
    console.log(`  Lyons Valley coverage: ${lyonsKm.toFixed(1)} / ${lyonsInGraph.toFixed(1)} km in graph`);
    console.log('  Ordered roads (>0.8 km):');
    seq.filter(s => s.meters > 800).forEach(s => console.log(`    - ${s.name}: ${(s.meters / 1000).toFixed(1)} km`));

    const hitTargets = TARGET_ROADS.filter(t =>
      seq.some(s => s.name.toLowerCase().includes(t.toLowerCase()))
    );
    console.log(`  Gold-road hits: ${hitTargets.join(', ') || '(none)'}`);

    const badDetours = FORBIDDEN_DETOURS.filter(d =>
      seq.some(s => s.name.toLowerCase().includes(d.toLowerCase()) && s.meters > 500)
    );
    console.log(`  Forbidden detours (>0.5km): ${badDetours.join(', ') || '(none)'}`);

    if (i > 0) {
      console.log(
        `  Overlap vs option 1: ${(pathOverlapFraction(path, paths[0]) * 100).toFixed(1)}%`
      );
    }

    const pins = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      destinationSpur,
      paths.slice(0, i)
    );
    console.log(`  Pins (${pins.length}):`);
    pins.forEach(pin =>
      console.log(
        `    - ${pin.location} @ ${pin.coordinates!.lat.toFixed(5)},${pin.coordinates!.lon.toFixed(5)} ` +
          `twist=${(pin.twistiness ?? 0).toFixed(2)} class=${pin.roadType}`
      )
    );

    const avoidHighways = scenicPathAvoidsHighways(path);
    const motorKm =
      path.edges
        .filter(e => e.highway === 'motorway' || e.highway === 'motorway_link')
        .reduce((s, e) => s + e.lengthMeters, 0) / 1000;
    console.log(
      `  Motorway edges: ${motorKm.toFixed(2)} km; avoidHighways=${avoidHighways}`
    );

    const url = buildGoogleMapsUrl(
      START,
      END,
      pins.map(p => p.coordinates!),
      avoidHighways
    );
    console.log(`  Google Maps Universal URL (${pins.length} intermediates):\n  ${url}`);
    const urlParams = new URL(url).searchParams;
    console.log(
      `  URL check: api=${urlParams.get('api')} travelmode=${urlParams.get('travelmode')} avoid=${urlParams.get('avoid')}`
    );

    try {
      const osrm = await verifyWithOsrm(START, END, pins.map(p => p.coordinates!));
      console.log(
        `  OSRM via pins: ${osrm.km.toFixed(1)} km / ${osrm.minutes.toFixed(0)} min; ` +
          `gold hits: ${osrm.hits.join(', ') || '(none)'}`
      );
      const osrmJoined = osrm.roads.join(' -> ');
      console.log(`  OSRM road sequence (truncated): ${osrmJoined.slice(0, 400)}${osrmJoined.length > 400 ? '…' : ''}`);
      const lyonsInOsrm = osrm.roads.some(r => r.toLowerCase().includes('lyons valley'));
      const wynolaInOsrm = osrm.roads.some(r => r.toLowerCase().includes('wynola'));
      console.log(`  OSRM drives Lyons Valley: ${lyonsInOsrm}; Wynola: ${wynolaInOsrm}`);
    } catch (err) {
      console.log(`  OSRM verification failed: ${(err as Error).message}`);
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
