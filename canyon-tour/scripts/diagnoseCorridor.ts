/**
 * One-off diagnosis for Hooley→Wynola routing choices.
 * Run: npx tsx scripts/diagnoseCorridor.ts
 * Optional: CACHE=/tmp/hooley_wynola_osm.json npx tsx scripts/diagnoseCorridor.ts
 */

import { existsSync, readFileSync, writeFileSync } from 'fs';
import { osmClient } from '../src/services/osm/osmClient';
import { buildRoadGraph, snapEndpointsToSharedComponent } from '../src/utils/routing/roadGraph';
import { findBestPath, edgeCost, CORE_SCENIC_PROFILE } from '../src/utils/routing/graphRouter';

const START = { lat: 32.7435, lon: -116.9355 };
const END = { lat: 33.0985, lon: -116.6445 };
const CACHE = process.env.CACHE || '/tmp/hooley_wynola_osm.json';

function road(tags: Record<string, unknown>): string {
  if (typeof tags.name === 'string' && tags.name.length > 0) return tags.name;
  if (typeof tags.ref === 'string' && tags.ref.length > 0) return tags.ref;
  return `(${tags.highway})`;
}

async function loadOsm(): Promise<{ elements: any[] }> {
  if (existsSync(CACHE)) {
    console.log('Loading cached OSM from', CACHE);
    return JSON.parse(readFileSync(CACHE, 'utf8'));
  }
  const osmData = await osmClient.fetchRoadData(START, END);
  if (!osmData) throw new Error('fetch failed');
  writeFileSync(CACHE, JSON.stringify(osmData));
  console.log('Cached OSM to', CACHE);
  return osmData;
}

async function main() {
  const osmData = await loadOsm();
  const graph = buildRoadGraph(osmData);
  const snapped = snapEndpointsToSharedComponent(graph, START, END)!;
  const twisty = CORE_SCENIC_PROFILE;

  const wynola = [...graph.edges.values()].filter(
    e => typeof e.tags.name === 'string' && e.tags.name.toLowerCase().includes('wynola')
  );
  console.log('Wynola edges:', wynola.length);
  const wynolaNodes = new Set<number>();
  wynola.forEach(e => {
    wynolaNodes.add(e.from);
    wynolaNodes.add(e.to);
  });
  console.log(
    'Wynola junction nodes:',
    [...wynolaNodes].map(id => {
      const deg = (graph.adjacency.get(id) || []).length;
      const n = graph.nodes.get(id)!;
      return { id, deg, lat: n.lat.toFixed(5), lon: n.lon.toFixed(5) };
    })
  );

  console.log('End node', snapped.endNode.id, snapped.endNode.lat, snapped.endNode.lon);
  console.log('End on Wynola?', wynolaNodes.has(snapped.endNode.id));
  console.log(
    'End node edges:',
    (graph.adjacency.get(snapped.endNode.id) || []).map(a => {
      const e = graph.edges.get(a.edgeId)!;
      return `${road(e.tags)} ${e.highway}`;
    })
  );

  function summarize(substr: string) {
    const edges = [...graph.edges.values()].filter(
      e => typeof e.tags.name === 'string' && e.tags.name.toLowerCase().includes(substr.toLowerCase())
    );
    if (edges.length === 0) {
      console.log(`${substr}: (none in graph)`);
      return;
    }
    let len = 0;
    let cost = 0;
    let twist = 0;
    for (const e of edges) {
      len += e.lengthMeters;
      cost += edgeCost(e, twisty);
      twist += e.twistiness * e.lengthMeters;
    }
    console.log(
      `${substr}: ${(len / 1000).toFixed(1)}km avgTwist=${(twist / len).toFixed(2)} cost/km=${((cost / len) * 1000).toFixed(0)}`
    );
  }

  console.log('\nCost/km under unified scenic core:');
  for (const name of [
    'Lyons Valley',
    'Dehesa',
    'Skyline Truck',
    'Japatul Road',
    'Japatul Valley',
    'Sunrise',
    'Wynola',
    'Route 79',
    'Engineers',
    'Boulder Creek',
    'Eagle Peak',
    'Julian Road',
  ]) {
    summarize(name);
  }

  // Retarget end to longest Wynola edge midpoint
  const midWynola = [...wynola].sort((a, b) => b.lengthMeters - a.lengthMeters)[0];
  const midGeom = midWynola.geometry[Math.floor(midWynola.geometry.length / 2)];
  console.log('\nRetarget end to mid-Wynola', midGeom);
  const snapped2 = snapEndpointsToSharedComponent(graph, START, midGeom)!;
  const path = findBestPath(graph, snapped2.startNode.id, snapped2.endNode.id, twisty)!;
  const byRoad = new Map<string, number>();
  path.edges.forEach(e => {
    const l = road(e.tags);
    byRoad.set(l, (byRoad.get(l) || 0) + e.lengthMeters);
  });
  console.log('Path to mid-Wynola top roads:');
  [...byRoad.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 12)
    .forEach(([l, m]) => console.log(`  ${l}: ${(m / 1000).toFixed(1)}km`));
  console.log({
    hasLyons: [...byRoad.keys()].some(k => k.includes('Lyons')),
    hasWynola: [...byRoad.keys()].some(k => k.includes('Wynola')),
    km: (path.totalLengthMeters / 1000).toFixed(1),
  });

  // Sunrise coverage in fetch
  const sunriseWays = osmData.elements.filter(
    (e: any) => e.type === 'way' && e.tags?.name === 'Sunrise Highway'
  );
  console.log('\nSunrise ways in fetch:', sunriseWays.length);
  const nodeMap = new Map<number, { lat: number; lon: number }>();
  for (const e of osmData.elements) {
    if (e.type === 'node') nodeMap.set(e.id, { lat: e.lat, lon: e.lon });
  }
  for (const w of sunriseWays) {
    const nodes = w.nodes.map((id: number) => nodeMap.get(id)).filter(Boolean) as {
      lat: number;
      lon: number;
    }[];
    if (nodes.length === 0) continue;
    const lons = nodes.map(n => n.lon);
    const lats = nodes.map(n => n.lat);
    console.log(
      `  way ${w.id} highway=${w.tags.highway} lon=${Math.min(...lons).toFixed(3)}..${Math.max(...lons).toFixed(3)} lat=${Math.min(...lats).toFixed(3)}..${Math.max(...lats).toFixed(3)}`
    );
  }

  // Why Twisty skips Lyons: compare path with Lyons edges heavily discounted
  const lyonsIds = [...graph.edges.values()]
    .filter(e => typeof e.tags.name === 'string' && e.tags.name.includes('Lyons Valley'))
    .map(e => e.id);
  const boost = new Map<string, number>();
  // Negative penalty isn't supported; instead penalize non-Lyons secondary alternatives
  const dehesaIds = [...graph.edges.values()]
    .filter(e => typeof e.tags.name === 'string' && e.tags.name.includes('Dehesa'))
    .map(e => e.id);
  dehesaIds.forEach(id => boost.set(id, 3));
  const forced = findBestPath(graph, snapped.startNode.id, snapped.endNode.id, twisty, boost)!;
  const byRoad2 = new Map<string, number>();
  forced.edges.forEach(e => {
    const l = road(e.tags);
    byRoad2.set(l, (byRoad2.get(l) || 0) + e.lengthMeters);
  });
  console.log('\nTwisty with Dehesa penalized:');
  [...byRoad2.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .forEach(([l, m]) => console.log(`  ${l}: ${(m / 1000).toFixed(1)}km`));
  console.log('hasLyons', [...byRoad2.keys()].some(k => k.includes('Lyons')));
  console.log('lyons edge count in graph', lyonsIds.length);
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
