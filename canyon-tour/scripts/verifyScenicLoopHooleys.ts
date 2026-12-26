/**
 * Live Overpass check: Hooleys → Scenic Loop (~1 hr and ~2 hrs).
 *
 * Run from canyon-tour/:
 *   npx tsx scripts/verifyScenicLoopHooleys.ts
 */
import { osmClient } from '../src/services/osm/osmClient';
import {
  DRIVE_LENGTH_SPECS,
  generateDiscoveredDriveOptions,
  minScenicLoopMeters,
  type DriveLengthPreset,
} from '../src/utils/routing/driveDiscovery';
import { formatMiles } from '../src/utils/formatRouteCopy';
import type { Coordinates, RouteOption } from '../src/types';

const HOOLEYS: Coordinates = { lat: 32.7371474, lon: -116.939942 };
const PRESETS: DriveLengthPreset[] = ['1hr', '2hrs'];

function summarize(option: RouteOption, index: number): string {
  const km = option.distance ?? 0;
  const mi = formatMiles(km) ?? `${(km * 0.621371).toFixed(1)} mi`;
  const mins =
    option.duration != null ? `${Math.round(option.duration)} min` : '? min';
  const twist = option.totalTwistiness?.toFixed(2) ?? '?';
  const roads = (option.prominentRoads || []).slice(0, 4).join(', ') || '(unnamed)';
  return (
    `  ${index + 1}. ${option.name}\n` +
    `     badge: ${option.destinationBadge ?? '(none)'}\n` +
    `     ${km.toFixed(1)} km / ${mi} · ${mins} · twist ${twist}\n` +
    `     roads: ${roads}`
  );
}

async function fetchWithRetries(
  start: Coordinates,
  radiusKm: number,
  attempts = 3
): Promise<{ elements: any[] } | null> {
  for (let i = 1; i <= attempts; i++) {
    const osmData = await osmClient.fetchRoadDataAround(start, radiusKm);
    if (osmData) return osmData;
    console.warn(`  Overpass fetch failed (attempt ${i}/${attempts}); retrying…`);
  }
  return null;
}

async function runPreset(preset: DriveLengthPreset): Promise<void> {
  const spec = DRIVE_LENGTH_SPECS[preset];
  const floorKm = minScenicLoopMeters(spec) / 1000;
  console.log(`\n=== Hooleys Scenic Loop · ${spec.label} ===`);
  console.log(
    `minScenicLoopMeters floor: ${floorKm.toFixed(1)} km (` +
      `${(floorKm * 0.621371).toFixed(1)} mi)`
  );
  console.log(`Fetching regional roads (~${spec.searchRadiusKm} km)…`);

  const osmData = await fetchWithRetries(HOOLEYS, spec.searchRadiusKm);
  if (!osmData) {
    console.error('Failed to fetch OSM data.');
    return;
  }
  console.log(`OSM elements: ${osmData.elements.length}`);

  const options = await generateDiscoveredDriveOptions(osmData, HOOLEYS, {
    driveLength: preset,
    finishMode: 'scenic_loop',
    originName: 'Hooleys',
    maxCorridors: 9,
    onProgress: stage => console.log(`  … ${stage}`),
  });

  if (options.length === 0) {
    console.log('No scenic loops returned (all candidates rejected or none found).');
    return;
  }

  console.log(`Returned ${options.length} scenic loop(s):\n`);
  let tinyCount = 0;
  for (let i = 0; i < options.length; i++) {
    const opt = options[i];
    console.log(summarize(opt, i));
    const meters = (opt.distance ?? 0) * 1000;
    if (meters < minScenicLoopMeters(spec)) {
      tinyCount += 1;
      console.log('     ⚠️ BELOW minScenicLoopMeters — should not happen');
    }
  }
  if (tinyCount === 0) {
    console.log(`\n✓ Zero tiny neighborhood loops under the ${floorKm.toFixed(1)} km floor.`);
  } else {
    console.error(`\n✗ ${tinyCount} loop(s) slipped under the distance floor.`);
    process.exitCode = 1;
  }
}

async function main() {
  console.log('Hooleys Scenic Loop — live Overpass verification');
  console.log(`Meetup: ${HOOLEYS.lat}, ${HOOLEYS.lon}`);
  for (const preset of PRESETS) {
    await runPreset(preset);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
