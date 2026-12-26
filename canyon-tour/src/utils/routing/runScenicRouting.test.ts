import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  runDriveDiscovery,
  runScenicRouting,
  ensureRoutePins,
  __resetRoutingSessionForTests,
} from './runScenicRouting';
import { buildSyntheticNetwork } from '../../testUtils/syntheticOsm';
import type { Coordinates } from '../../types';

vi.mock('../../services/googleMapsService', () => ({
  getDirections: vi.fn(async () => null),
}));

const start: Coordinates = { lat: 32.7, lon: -116.9 };
const end: Coordinates = { lat: 32.7, lon: -116.8 };

type FakeWorkerInstance = {
  onmessage: ((event: MessageEvent) => void) | null;
  onerror: ((event: { message?: string; error?: Error }) => void) | null;
  postMessage: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
};

function installThrowingWorker(): () => void {
  const originalWorker = globalThis.Worker;
  globalThis.Worker = class {
    constructor() {
      throw new Error('Failed to construct Worker');
    }
  } as unknown as typeof Worker;
  return () => {
    if (originalWorker) {
      globalThis.Worker = originalWorker;
    } else {
      // @ts-expect-error intentional delete for test cleanup
      delete globalThis.Worker;
    }
  };
}

function installErrorEventWorker(): {
  restore: () => void;
  instances: FakeWorkerInstance[];
} {
  const originalWorker = globalThis.Worker;
  const instances: FakeWorkerInstance[] = [];

  globalThis.Worker = class {
    onmessage: FakeWorkerInstance['onmessage'] = null;
    onerror: FakeWorkerInstance['onerror'] = null;
    postMessage = vi.fn();
    terminate = vi.fn();

    constructor() {
      instances.push(this);
      // Deferred so the caller can attach onerror (matches browser 404 timing).
      queueMicrotask(() => {
        this.onerror?.({
          message: 'Failed to load routing worker script',
          error: new Error('Routing worker failed'),
        });
      });
    }
  } as unknown as typeof Worker;

  return {
    instances,
    restore: () => {
      if (originalWorker) {
        globalThis.Worker = originalWorker;
      } else {
        // @ts-expect-error intentional delete for test cleanup
        delete globalThis.Worker;
      }
    },
  };
}

afterEach(() => {
  __resetRoutingSessionForTests();
  vi.restoreAllMocks();
});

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
      // Pins are deferred — generation no longer blocks on pin placement.
      expect(stages).toEqual(['Building road graph…', 'Finding canyon routes…']);
      expect(options[0].pinsStatus).toBe('pending');
      expect(options[0].waypoints).toEqual([]);
      expect(options[0].pathGeometry?.length).toBeGreaterThan(1);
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
    expect(stages).not.toContain('Locking Google Maps pins…');
  });

  it('falls back to main-thread when Worker constructor throws', async () => {
    const restore = installThrowingWorker();
    const stages: string[] = [];
    try {
      const options = await runScenicRouting(buildSyntheticNetwork(), start, end, {
        onProgress: stage => stages.push(stage),
      });
      expect(options.length).toBeGreaterThan(0);
      expect(stages).toEqual(['Building road graph…', 'Finding canyon routes…']);
    } finally {
      restore();
    }
  });

  it('falls back to main-thread when Worker fires an error event (script 404)', async () => {
    const { restore, instances } = installErrorEventWorker();
    const stages: string[] = [];
    try {
      const options = await runScenicRouting(buildSyntheticNetwork(), start, end, {
        onProgress: stage => stages.push(stage),
      });
      expect(options.length).toBeGreaterThan(0);
      expect(stages).toEqual(['Building road graph…', 'Finding canyon routes…']);
      expect(instances[0]?.terminate).toHaveBeenCalled();
    } finally {
      restore();
    }
  });

  it('ensureRoutePins materializes deferred pins on the main-thread session', async () => {
    // @ts-expect-error intentional
    delete globalThis.Worker;

    const options = await runScenicRouting(buildSyntheticNetwork(), start, end);
    expect(options[0].pinsStatus).toBe('pending');

    const stages: string[] = [];
    const withPins = await ensureRoutePins(options[0], {
      onProgress: stage => stages.push(stage),
      enrichDirections: false,
    });
    expect(stages).toContain('Locking Google Maps pins…');
    expect(withPins.pinsStatus).toBe('ready');
    expect(withPins.waypoints.length).toBeGreaterThanOrEqual(0);
    expect(withPins.waypoints.length).toBeLessThanOrEqual(9);
  });
});

describe('runDriveDiscovery', () => {
  it('falls back to main-thread when Worker constructor throws', async () => {
    const restore = installThrowingWorker();
    const stages: string[] = [];
    try {
      const options = await runDriveDiscovery(buildSyntheticNetwork(), start, {
        finishMode: 'scenic_loop',
        skipBreakfastFetch: true,
        onProgress: stage => stages.push(stage),
      });
      // Synthetic network may or may not yield corridors; fallback must not throw.
      expect(Array.isArray(options)).toBe(true);
      expect(stages[0]).toBe('Building road graph…');
      expect(stages).toContain('Scanning canyon corridors…');
    } finally {
      restore();
    }
  });

  it('falls back to main-thread when Worker fires an error event (script 404)', async () => {
    const { restore, instances } = installErrorEventWorker();
    const stages: string[] = [];
    try {
      const options = await runDriveDiscovery(buildSyntheticNetwork(), start, {
        finishMode: 'scenic_loop',
        skipBreakfastFetch: true,
        onProgress: stage => stages.push(stage),
      });
      expect(Array.isArray(options)).toBe(true);
      expect(stages[0]).toBe('Building road graph…');
      expect(stages).toContain('Scanning canyon corridors…');
      expect(instances[0]?.terminate).toHaveBeenCalled();
    } finally {
      restore();
    }
  });
});
