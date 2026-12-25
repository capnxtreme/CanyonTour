/**
 * Live Overpass verification for meetup-only drive discovery.
 *
 * Run from canyon-tour/:
 *   npx tsx scripts/demoDriveDiscovery.ts
 *
 * Fetches regional OSM around two San Diego meetups at ~2 hrs /
 * Breakfast / Coffee and prints the top 3 discovered destinations,
 * canyon roads, miles, and pin counts.
 */

import { osmClient } from '../src/services/osm/osmClient';
import {
  DRIVE_LENGTH_SPECS,
  generateDiscoveredDriveOptions,
} from '../src/utils/routing/driveDiscovery';
import { formatMiles } from '../src/utils/formatRouteCopy';
import type { Coordinates, RouteOption } from '../src/types';

const MEETUPS: Array<{ label: string; start: Coordinates }> = [
  {
    label: 'Hooleys, Rancho San Diego',
    start: { lat: 32.7371474, lon: -116.939942 },
  },
  {
    label: 'Bird Rock Coffee',
    start: { lat: 32.8790118, lon: -117.2325729 },
  },
];

function summarize(option: RouteOption, index: number): string {
  const miles = formatMiles(option.distance) ?? '? mi';
  const mins =
    option.duration != null ? `${Math.round(option.duration)} min` : '? min';
  const pins = option.waypoints.length;
  const roads = (option.prominentRoads || []).slice(0, 3).join(', ') || '(unnamed)';
  const dest = option.destinationBadge || option.destinationName || '(unknown)';
  return (
    `  ${index + 1}. ${dest}\n` +
    `     roads: ${roads}\n` +
    `     ${miles} · ${mins} · twist ${option.totalTwistiness?.toFixed(1) ?? '?'} · ${pins} pins` +
    (option.finishKind ? ` · ${option.finishKind}` : '')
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

async function runMeetup(label: string, start: Coordinates): Promise<void> {
  const spec = DRIVE_LENGTH_SPECS['2hrs'];
  console.log(`\n=== ${label} (${start.lat}, ${start.lon}) ===`);
  console.log(`Fetching regional roads (~${spec.searchRadiusKm} km)…`);

  const osmData = await fetchWithRetries(start, spec.searchRadiusKm);
  if (!osmData) {
    console.error('Failed to fetch OSM data.');
    return;
  }
  console.log(`OSM elements: ${osmData.elements.length}`);

  const options = await generateDiscoveredDriveOptions(osmData, start, {
    driveLength: '2hrs',
    finishMode: 'breakfast',
    originName: label,
    maxCorridors: 6,
    onProgress: stage => console.log(`  … ${stage}`),
  });

  if (options.length === 0) {
    console.log('No discovered drives.');
    return;
  }

  console.log(`Discovered ${options.length} drives (showing top 3):\n`);
  for (let i = 0; i < Math.min(3, options.length); i++) {
    console.log(summarize(options[i], i));
  }
}

async function main() {
  console.log('Meetup-only drive discovery — live Overpass verification');
  console.log('Preset: ~2 hrs · Breakfast / Coffee');
  for (const meetup of MEETUPS) {
    await runMeetup(meetup.label, meetup.start);
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
