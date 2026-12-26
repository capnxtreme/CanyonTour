/**
 * Measure how much wall time moving pathToWaypoints off the critical path saves
 * on the Lyons Valley fixture (offline, deterministic).
 *
 * Usage: npx tsx scripts/benchmarkDeferPins.ts
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  generateScenicRouteOptions,
  materializeOptionPins,
} from '../src/utils/routing/graphRouteGenerator';

const fixturePath = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '../src/services/osm/__fixtures__/lyons_valley.json'
);
const osmData = JSON.parse(readFileSync(fixturePath, 'utf8'));

const start = { lat: 32.717, lon: -116.876 }; // Jamul-ish
const end = { lat: 32.852, lon: -116.622 }; // Descanso-ish

async function timeOnce(label: string, fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  const ms = performance.now() - t0;
  console.log(`${label}: ${ms.toFixed(1)} ms`);
  return ms;
}

async function main() {
  // Warm-up (JIT / module init)
  await generateScenicRouteOptions(osmData, start, end, {
    skipDirections: true,
    deferPins: true,
  });

  const eagerSamples: number[] = [];
  const deferSamples: number[] = [];
  const pinSamples: number[] = [];

  for (let i = 0; i < 3; i++) {
    eagerSamples.push(
      await timeOnce(`eager generate #${i + 1}`, () =>
        generateScenicRouteOptions(osmData, start, end, { skipDirections: true })
      )
    );

    const deferred = await timeOnce(`defer generate #${i + 1}`, async () => {
      return generateScenicRouteOptions(osmData, start, end, {
        skipDirections: true,
        deferPins: true,
      });
    });
    deferSamples.push(deferred);

    const options = await generateScenicRouteOptions(osmData, start, end, {
      skipDirections: true,
      deferPins: true,
    });
    const pinMs = await timeOnce(`materialize pins (all ${options.length} opts) #${i + 1}`, async () => {
      for (const opt of options) {
        materializeOptionPins(opt);
      }
    });
    pinSamples.push(pinMs);
  }

  const avg = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const eagerAvg = avg(eagerSamples);
  const deferAvg = avg(deferSamples);
  const pinAvg = avg(pinSamples);
  const saved = eagerAvg - deferAvg;

  console.log('\n=== Summary (Lyons Valley fixture, skipDirections) ===');
  console.log(`Eager generate (pins on critical path): ${eagerAvg.toFixed(1)} ms avg`);
  console.log(`Deferred generate (cards/polylines only): ${deferAvg.toFixed(1)} ms avg`);
  console.log(`Later pin materialize (all options):     ${pinAvg.toFixed(1)} ms avg`);
  console.log(
    `Critical-path savings: ${saved.toFixed(1)} ms (${((saved / eagerAvg) * 100).toFixed(0)}% faster to first paint)`
  );
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
