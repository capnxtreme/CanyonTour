/**
 * Offline demo / debugging tool for the graph routing engine.
 *
 * Fetches live Overpass data for a real corridor, builds the road graph,
 * runs the unified scenic multi-option generator, prints the roads each
 * option uses, and renders an SVG map of the graph + chosen routes.
 *
 * Run from canyon-tour/:  npx tsx scripts/demoGraphRoute.ts [output.svg]
 *
 * No Google Maps API key required — this exercises everything except the
 * final Directions call.
 */

import { writeFileSync } from 'fs';
import { osmClient } from '../src/services/osm/osmClient';
import { buildRoadGraph, snapEndpointsToSharedComponent, RoadGraph } from '../src/utils/routing/roadGraph';
import {
  pathOverlapFraction,
  GraphPath,
  CORE_SCENIC_PROFILE,
} from '../src/utils/routing/graphRouter';
import {
  deriveRouteOptionTitles,
  pathToWaypoints,
  pathToPolyline,
  selectCorridorDiversePaths,
} from '../src/utils/routing/graphRouteGenerator';
import {
  findDestinationScenicSpur,
  findScenicPathWithCorridorCompletion,
} from '../src/utils/routing/scenicSpur';
import { Coordinates } from '../src/types';

// Jamul, CA -> Descanso, CA: the Lyons Valley Road corridor in eastern
// San Diego County that this project was originally tuned for.
const START: Coordinates = { lat: 32.7171, lon: -116.876 };
const END: Coordinates = { lat: 32.8543, lon: -116.6153 };

const ROUTE_COLORS = ['#e63946', '#f77f00', '#9d4edd'];

async function main() {
  const outputFile = process.argv[2] || 'demo_routes.svg';

  console.log(`Fetching OSM data for corridor ${START.lat},${START.lon} -> ${END.lat},${END.lon} ...`);
  const osmData = await osmClient.fetchRoadData(START, END);
  if (!osmData) {
    console.error('Failed to fetch OSM data.');
    process.exit(1);
  }

  const graph = buildRoadGraph(osmData);
  console.log(`\nGraph: ${graph.nodes.size} junction nodes, ${graph.edges.size} edges`);

  const snapped = snapEndpointsToSharedComponent(graph, START, END);
  if (!snapped) {
    console.error('Could not snap endpoints to a connected road network.');
    process.exit(1);
  }
  const { startNode, endNode } = snapped;
  console.log(`Snapped start to node ${startNode.id}, end to node ${endNode.id}\n`);

  const destinationSpur = findDestinationScenicSpur(graph, endNode);
  const primary = findScenicPathWithCorridorCompletion(
    graph,
    startNode.id,
    endNode.id,
    CORE_SCENIC_PROFILE,
    destinationSpur
  );
  if (!primary) {
    console.error('No scenic path found.');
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
  const routes: { name: string; path: GraphPath }[] = paths.map((path, i) => ({
    name: titles[i],
    path,
  }));

  routes.forEach(({ name, path }, index) => {
    describeRoute(name, path);
    if (index > 0) {
      console.log(`  Overlap vs option 1: ${(pathOverlapFraction(path, paths[0]) * 100).toFixed(1)}%`);
    }
    const pins = pathToWaypoints(
      path,
      CORE_SCENIC_PROFILE,
      graph,
      destinationSpur,
      paths.slice(0, index)
    );
    console.log(`  Pin waypoints (${pins.length}):`);
    pins.forEach(pin =>
      console.log(
        `    - ${pin.location} @ ${pin.coordinates!.lat.toFixed(4)},${pin.coordinates!.lon.toFixed(4)} (twistiness ${pin.twistiness!.toFixed(1)})`
      )
    );
    console.log('');
  });

  const svg = renderSvg(graph, routes);
  writeFileSync(outputFile, svg);
  console.log(`Wrote route map to ${outputFile}`);
}

function describeRoute(name: string, path: GraphPath): void {
  console.log(`${name}:`);
  console.log(
    `  ${(path.totalLengthMeters / 1000).toFixed(1)} km, avg twistiness ${path.averageTwistiness.toFixed(2)}, ${path.edges.length} edges`
  );

  // Collapse consecutive edges of the same named road into a readable itinerary.
  const segments: { name: string; meters: number }[] = [];
  for (const edge of path.edges) {
    const label =
      (typeof edge.tags.name === 'string' && edge.tags.name) ||
      (typeof edge.tags.ref === 'string' && edge.tags.ref) ||
      `(unnamed ${edge.highway})`;
    const last = segments[segments.length - 1];
    if (last && last.name === label) {
      last.meters += edge.lengthMeters;
    } else {
      segments.push({ name: label, meters: edge.lengthMeters });
    }
  }
  console.log('  Roads:');
  segments
    .filter(s => s.meters > 500)
    .forEach(s => console.log(`    - ${s.name} (${(s.meters / 1000).toFixed(1)} km)`));
}

function renderSvg(graph: RoadGraph, routes: { name: string; path: GraphPath }[]): string {
  let minLat = Infinity, maxLat = -Infinity, minLon = Infinity, maxLon = -Infinity;
  graph.nodes.forEach(node => {
    minLat = Math.min(minLat, node.lat);
    maxLat = Math.max(maxLat, node.lat);
    minLon = Math.min(minLon, node.lon);
    maxLon = Math.max(maxLon, node.lon);
  });

  const pad = 0.01;
  minLat -= pad; maxLat += pad; minLon -= pad; maxLon += pad;
  const width = 1000;
  const height = 700;
  const project = (lat: number, lon: number) => ({
    x: ((lon - minLon) / (maxLon - minLon)) * width,
    y: (1 - (lat - minLat) / (maxLat - minLat)) * height,
  });

  const lines: string[] = [];
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`);
  lines.push('<rect width="100%" height="100%" fill="#f8f9fa"/>');

  // Background graph
  graph.edges.forEach(edge => {
    const pts = edge.geometry.map(p => project(p.lat, p.lon));
    const d = pts.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
    lines.push(`<path d="${d}" fill="none" stroke="#ced4da" stroke-width="1"/>`);
  });

  routes.forEach((route, index) => {
    const color = ROUTE_COLORS[index % ROUTE_COLORS.length];
    const poly = pathToPolyline(route.path);
    const d = poly
      .map((p, i) => {
        const xy = project(p.point.lat, p.point.lon);
        return `${i === 0 ? 'M' : 'L'}${xy.x.toFixed(1)},${xy.y.toFixed(1)}`;
      })
      .join(' ');
    lines.push(
      `<path d="${d}" fill="none" stroke="${color}" stroke-width="3" stroke-linecap="round" opacity="0.85">` +
        `<title>${route.name}</title></path>`
    );
  });

  // Legend
  routes.forEach((route, index) => {
    const color = ROUTE_COLORS[index % ROUTE_COLORS.length];
    const y = 24 + index * 22;
    lines.push(`<rect x="16" y="${y - 10}" width="18" height="6" fill="${color}"/>`);
    lines.push(
      `<text x="40" y="${y}" font-family="sans-serif" font-size="13" fill="#212529">${escapeXml(route.name)}</text>`
    );
  });

  lines.push('</svg>');
  return lines.join('\n');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
