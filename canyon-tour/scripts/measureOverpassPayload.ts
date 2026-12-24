/**
 * One-shot Overpass payload size measurement for Hooley's → Wynola.
 * Run: FORCE_LIVE=1 npx tsx scripts/measureOverpassPayload.ts
 */
import {
  clearAllOsmCaches,
  osmClient,
  buildScenicOverpassQuery,
} from '../src/services/osm/osmClient';
import { buildRotatedCorridorPolygon } from '../src/services/osm/corridorPolygon';

const START = { lat: 32.7435, lon: -116.9355 };
const END = { lat: 33.0985, lon: -116.6445 };

async function main() {
  await clearAllOsmCaches();
  const corridor = buildRotatedCorridorPolygon(START, END);
  const q = buildScenicOverpassQuery(START, END, corridor);
  console.log(
    `Corridor half-width ${(corridor.halfWidthMeters / 1000).toFixed(1)} km, ` +
      `chord ${(corridor.chordMeters / 1000).toFixed(1)} km`
  );
  console.log('Poly:', corridor.overpassPolyFilter);
  console.log('Query chars:', q.length);

  const t0 = Date.now();
  const data = await osmClient.fetchRoadData(START, END);
  const ms = Date.now() - t0;
  if (!data) {
    console.error('FAILED');
    process.exit(1);
  }
  const json = JSON.stringify(data);
  const mb = Buffer.byteLength(json) / (1024 * 1024);
  console.log(
    JSON.stringify({
      elements: data.elements.length,
      mb: Number(mb.toFixed(2)),
      fetchSec: Number((ms / 1000).toFixed(1)),
    })
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
