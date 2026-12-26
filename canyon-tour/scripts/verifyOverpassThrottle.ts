/**
 * Live Overpass verification for the tile-throttle / arterial-only fetch path.
 *
 * Reports wall-clock time, disk tile count, way count / payload size, and
 * discovered route titles for:
 *   1. Denver Meetup Discovery (~2 hrs + 3+ hrs, Breakfast / Coffee)
 *   2. San Diego / Hooleys Meetup Discovery (3+ hrs)
 *   3. Hooleys → Farmhouse 78 A→B sanity check
 *
 * Run from canyon-tour/:
 *   npx tsx scripts/verifyOverpassThrottle.ts
 */

import {
  clearAllOsmCaches,
  osmClient,
  OVERPASS_TILE_CONCURRENCY,
  WIDE_QUERY_TILE_THRESHOLD,
} from '../src/services/osm/osmClient';
import { tilesCoveringDisk } from '../src/services/osm/osmCache';
import {
  DRIVE_LENGTH_SPECS,
  generateDiscoveredDriveOptions,
  type DriveLengthPreset,
} from '../src/utils/routing/driveDiscovery';
import { generateScenicRouteOptions } from '../src/utils/routing/graphRouteGenerator';
import { formatMiles } from '../src/utils/formatRouteCopy';
import type { Coordinates, RouteOption } from '../src/types';

const DENVER: Coordinates = { lat: 39.7392, lon: -104.9903 };
const HOOLEYS: Coordinates = { lat: 32.7371474, lon: -116.939942 };
const FARMHOUSE78: Coordinates = { lat: 33.1095066, lon: -116.6744559 };

function wayCount(elements: any[]): number {
  return elements.filter(e => e?.type === 'way').length;
}

function payloadMb(elements: any[]): number {
  return Buffer.byteLength(JSON.stringify({ elements })) / (1024 * 1024);
}

function summarizeTitles(options: RouteOption[]): string {
  if (options.length === 0) return '(none)';
  return options
    .slice(0, 3)
    .map((o, i) => {
      const miles = formatMiles(o.distance) ?? '?';
      const dest = o.destinationBadge || o.destinationName || o.name;
      return `${i + 1}. ${o.name} → ${dest} (${miles})`;
    })
    .join('\n     ');
}

async function runDiscovery(
  label: string,
  start: Coordinates,
  preset: DriveLengthPreset
): Promise<void> {
  await clearAllOsmCaches();
  const spec = DRIVE_LENGTH_SPECS[preset];
  const diskTiles = tilesCoveringDisk(start, spec.searchRadiusKm);
  console.log(`\n=== ${label} · ${spec.label} · Breakfast / Coffee ===`);
  console.log(
    `  radius=${spec.searchRadiusKm} km  diskTiles=${diskTiles.length}  ` +
      `concurrency=${OVERPASS_TILE_CONCURRENCY}  wideThreshold=${WIDE_QUERY_TILE_THRESHOLD}`
  );

  const t0 = Date.now();
  const osmData = await osmClient.fetchRoadDataAround(start, spec.searchRadiusKm);
  const fetchMs = Date.now() - t0;
  if (!osmData) {
    console.error('  FAIL: Overpass fetch returned null');
    return;
  }

  const ways = wayCount(osmData.elements);
  const mb = payloadMb(osmData.elements);
  console.log(
    `  fetch: ${(fetchMs / 1000).toFixed(1)}s  elements=${osmData.elements.length}  ` +
      `ways=${ways}  payload=${mb.toFixed(2)} MB`
  );

  const t1 = Date.now();
  const options = await generateDiscoveredDriveOptions(osmData, start, {
    driveLength: preset,
    finishMode: 'breakfast',
    originName: label,
    maxCorridors: 6,
    skipBreakfastFetch: false,
  });
  const routeMs = Date.now() - t1;
  console.log(`  routes: ${options.length} in ${(routeMs / 1000).toFixed(1)}s`);
  console.log(`     ${summarizeTitles(options)}`);
  console.log(
    `  TOTAL wall-clock: ${((Date.now() - t0) / 1000).toFixed(1)}s`
  );
}

async function runAb(): Promise<void> {
  await clearAllOsmCaches();
  console.log('\n=== Hooleys → Farmhouse 78 (A→B sanity) ===');
  const t0 = Date.now();
  const osmData = await osmClient.fetchRoadData(HOOLEYS, FARMHOUSE78);
  const fetchMs = Date.now() - t0;
  if (!osmData) {
    console.error('  FAIL: Overpass fetch returned null');
    return;
  }
  const ways = wayCount(osmData.elements);
  const mb = payloadMb(osmData.elements);
  console.log(
    `  fetch: ${(fetchMs / 1000).toFixed(1)}s  elements=${osmData.elements.length}  ` +
      `ways=${ways}  payload=${mb.toFixed(2)} MB`
  );

  const t1 = Date.now();
  const options = await generateScenicRouteOptions(osmData, HOOLEYS, FARMHOUSE78, {
    skipDirections: true,
  });
  console.log(`  routes: ${options.length} in ${((Date.now() - t1) / 1000).toFixed(1)}s`);
  console.log(`     ${summarizeTitles(options)}`);
  console.log(`  TOTAL wall-clock: ${((Date.now() - t0) / 1000).toFixed(1)}s`);
}

async function main() {
  console.log('Overpass tile-throttle live verification');
  await runDiscovery('Denver', DENVER, '2hrs');
  await runDiscovery('Denver', DENVER, '3plus');
  await runDiscovery('Hooleys / San Diego', HOOLEYS, '3plus');
  await runAb();
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
