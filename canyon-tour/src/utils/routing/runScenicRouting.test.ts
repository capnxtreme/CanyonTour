import { describe, expect, it, vi } from 'vitest';
import { runScenicRouting } from './runScenicRouting';
import { buildSyntheticNetwork } from '../../testUtils/syntheticOsm';
import type { Coordinates } from '../../types';

vi.mock('../../services/googleMapsService', () => ({
  getDirections: vi.fn(async () => null),
}));

const start: Coordinates = { lat: 32.7, lon: -116.9 };
const end: Coordinates = { lat: 32.7, lon: -116.8 };

describe('runScenicRouting', () => {
  it('falls back to main-thread generation when Worker is unavailable', async () => {
    const stages: string[] = [];
    const originalWorker = globalThis.Worker;
    // Vitest/jsdom may or may not define Worker — force the fallback path.
    // @ts-expect-error intentional delete for test
    delete globalThis.Worker;

    try {
      const options = await runScenicRouting(buildSyntheticNetwork(), start, end, {
        onProgress: stage => stages.push(stage),
      });
      expect(options.length).toBeGreaterThan(0);
      expect(stages).toEqual([
        'Building road graph…',
        'Finding canyon routes…',
        'Locking Google Maps pins…',
      ]);
    } finally {
      if (originalWorker) {
        globalThis.Worker = originalWorker;
      }
    }
  });

  it('reports staged progress in order on the main-thread path', async () => {
    const stages: string[] = [];
    // @ts-expect-error intentional
    delete globalThis.Worker;

    await runScenicRouting(buildSyntheticNetwork(), start, end, {
      onProgress: stage => stages.push(stage),
    });

    expect(stages[0]).toBe('Building road graph…');
    expect(stages[1]).toBe('Finding canyon routes…');
    expect(stages[2]).toBe('Locking Google Maps pins…');
  });
});
