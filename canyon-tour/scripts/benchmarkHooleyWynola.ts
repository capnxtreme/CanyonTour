/**
 * Live benchmark: Hooley's Public House -> Wynola corridor.
 *
 * Fetches Overpass for the gold-standard San Diego canyon drive and reports
 * whether Twisty Explorer uses Lyons Valley / Japatul / Sunrise / Wynola,
 * plus the Google Maps share URL that would be generated from pin waypoints.
 *
 * Run: npx tsx scripts/benchmarkHooleyWynola.ts
 * Optional: CACHE=/tmp/hooley_wynola_osm.json npx tsx scripts/benchmarkHooleyWynola.ts
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { osmClient } from '../src/services/osm/osmClient';
import { getEnhancedRouteBoundingBoxFromCoords } from '../src/services/googleMapsService';
import { buildRoadGraph, snapEndpointsToSharedComponent } from '../src/utils/routing/roadGraph';
import { findBestPath, pathOverlapFraction, ROUTE_PROFILES } from '../src/utils/routing/graphRouter';
import { pathToWaypoints } from '../src/utils/routing/graphRouteGenerator';
import { Coordinates } from '../src/types';
import { calculateDistance } from '../src/utils/routing/geoUtils';

// Hooley's Public House vicinity (Jamacha Rd / Rancho San Diego)
const START: Coordinates = { lat: 32.7435, lon: -116.9355 };
// Wynola Road / Santa Ysabel area
const END: Coordinates = { lat: 33.0985, lon: -116.6445 };
const CACHE = process.env.CACHE || '/tmp/hooley_wynola_osm.json';

const TARGET_ROADS = [
  'Lyons Valley',
  'Japatul Valley',
  'Sunrise Highway',
  'Wynola',
  'Route 79',
  'Firefighter Steven Rucker',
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

function buildGoogleMapsUrl(start: Coordinates, end: Coordinates, pins: { lat: number; lon: number }[]): string {
  const locations = [
    `${start.lat},${start.lon}`,
    ...pins.map(p => `${p.lat},${p.lon}`),
    `${end.lat},${end.lon}`,
  ];
  return 'https://www.google.com/maps/dir/' + locations.map(encodeURIComponent).join('/');
}

async function main() {
  const bbox = await getEnhancedRouteBoundingBoxFromCoords(START, END);
  console.log('BBox:', bbox);
  console.log(
    `Direct distance: ${(calculateDistance(START, END) / 1000).toFixed(1)} km`
  );

  let osmData: { elements: any[] } | null = null;
  if (existsSync(CACHE)) {
    console.log('Loading cached OSM from', CACHE);
    osmData = JSON.parse(readFileSync(CACHE, 'utf8'));
  } else {
    osmData = await osmClient.fetchRoadData(START, END);
    if (osmData) {
      writeFileSync(CACHE, JSON.stringify(osmData));
      console.log('Cached OSM to', CACHE);
    }
  }
  if (!osmData) {
    console.error('Overpass fetch failed');
    process.exit(1);
  }

  const ways = osmData.elements.filter((e: any) => e.type === 'way' && e.tags);
  console.log(`OSM ways in bbox: ${ways.length}`);

  // Presence check (names for diagnosis only)
  for (const target of TARGET_ROADS) {
    const hits = ways.filter((w: any) =>
      typeof w.tags.name === 'string' && w.tags.name.toLowerCase().includes(target.toLowerCase())
    );
    const classes = [...new Set(hits.map((w: any) => w.tags.highway))];
    console.log(
      `  In fetch: ${target.padEnd(28)} ways=${hits.length} classes=[${classes.join(',')}]`
    );
  }

  const graph = buildRoadGraph(osmData);
  console.log(`\nGraph: ${graph.nodes.size} nodes, ${graph.edges.size} edges`);

  // Edges that survive filtering for target roads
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

  const snapped = snapEndpointsToSharedComponent(graph, START, END);
  if (!snapped) {
    console.error('Could not snap endpoints');
    process.exit(1);
  }
  console.log(`\nSnapped start=${snapped.startNode.id} end=${snapped.endNode.id}`);

  for (const profile of ROUTE_PROFILES) {
    const path = findBestPath(graph, snapped.startNode.id, snapped.endNode.id, profile);
    if (!path) {
      console.log(`\n${profile.name}: NO PATH`);
      continue;
    }

    const byRoad = new Map<string, number>();
    path.edges.forEach(edge => {
      const label = roadLabel(edge.tags);
      byRoad.set(label, (byRoad.get(label) || 0) + edge.lengthMeters);
    });
    const top = [...byRoad.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10);

    console.log(`\n=== ${profile.name} ===`);
    console.log(
      `  ${(path.totalLengthMeters / 1000).toFixed(1)} km, twistiness ${path.averageTwistiness.toFixed(2)}, ${path.edges.length} edges`
    );
    console.log('  Top roads:');
    top.forEach(([label, m]) => console.log(`    - ${label}: ${(m / 1000).toFixed(1)} km`));

    const hitTargets = TARGET_ROADS.filter(t =>
      [...byRoad.keys()].some(label => label.toLowerCase().includes(t.toLowerCase()))
    );
    console.log(`  Gold-road hits: ${hitTargets.join(', ') || '(none)'}`);

    const pins = pathToWaypoints(path, profile, graph);
    console.log(`  Pins (${pins.length}):`);
    pins.forEach(pin =>
      console.log(
        `    - ${pin.location} @ ${pin.coordinates!.lat.toFixed(5)},${pin.coordinates!.lon.toFixed(5)} ` +
          `twist=${(pin.twistiness ?? 0).toFixed(2)} class=${pin.roadType}`
      )
    );

    const url = buildGoogleMapsUrl(
      START,
      END,
      pins.map(p => p.coordinates!)
    );
    console.log(`  Google Maps URL (${pins.length} intermediates):\n  ${url}`);
  }

  // Quick overlap note between Twisty and Direct
  const twisty = findBestPath(graph, snapped.startNode.id, snapped.endNode.id, ROUTE_PROFILES[0]);
  const direct = findBestPath(graph, snapped.startNode.id, snapped.endNode.id, ROUTE_PROFILES[2]);
  if (twisty && direct) {
    console.log(`\nTwisty vs Direct overlap: ${(pathOverlapFraction(twisty, direct) * 100).toFixed(1)}%`);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
