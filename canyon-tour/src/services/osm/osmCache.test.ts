import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearOsmCorridorIdbCache,
  OSM_CACHE_MAX_ENTRIES,
  OSM_CACHE_TTL_MS,
  readOsmCorridorCache,
  writeOsmCorridorCache,
} from './osmCache';

const START = { lat: 32.7435, lon: -116.9355 };
const END = { lat: 33.0985, lon: -116.6445 };

describe('osmCache (no IndexedDB)', () => {
  const original = globalThis.indexedDB;

  beforeEach(() => {
    // Simulate Node / private-browsing: indexedDB missing.
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: undefined,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: original,
    });
  });

  it('read returns null when indexedDB is unavailable', async () => {
    expect(await readOsmCorridorCache(START, END)).toBeNull();
  });

  it('write no-ops when indexedDB is unavailable', async () => {
    await expect(
      writeOsmCorridorCache(START, END, { elements: [{ id: 1 }] })
    ).resolves.toBeUndefined();
  });
});

describe('osmCache (fake IndexedDB)', () => {
  type Entry = { key: string; data: { elements: unknown[] }; fetchedAt: number };
  let store: Map<string, Entry>;

  function installFakeIdb() {
    store = new Map();

    const makeRequest = <T>(result: T, error: Error | null = null): IDBRequest<T> => {
      const request = {
        result,
        error,
        onsuccess: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => {
        if (error) request.onerror?.(new Event('error'));
        else request.onsuccess?.(new Event('success'));
      });
      return request as unknown as IDBRequest<T>;
    };

    const objectStore = {
      get: (key: string) => makeRequest(store.get(key)),
      put: (entry: Entry) => {
        store.set(entry.key, entry);
        return makeRequest(entry.key);
      },
      delete: (key: string) => {
        store.delete(key);
        return makeRequest(undefined);
      },
      clear: () => {
        store.clear();
        return makeRequest(undefined);
      },
      getAll: () => makeRequest([...store.values()]),
    };

    const transaction = () => {
      const tx = {
        objectStore: () => objectStore,
        oncomplete: null as ((ev: Event) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onabort: null as ((ev: Event) => void) | null,
      };
      queueMicrotask(() => tx.oncomplete?.(new Event('complete')));
      return tx;
    };

    const db = {
      objectStoreNames: { contains: () => true },
      transaction,
      close: () => undefined,
    };

    const fakeIdb = {
      open: () => {
        const request = {
          result: db,
          error: null,
          onsuccess: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onblocked: null as ((ev: Event) => void) | null,
          onupgradeneeded: null as ((ev: Event) => void) | null,
        };
        queueMicrotask(() => request.onsuccess?.(new Event('success')));
        return request;
      },
    };

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: fakeIdb,
    });
  }

  const original = globalThis.indexedDB;

  beforeEach(() => {
    installFakeIdb();
  });

  afterEach(async () => {
    await clearOsmCorridorIdbCache();
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: original,
    });
  });

  it('round-trips a corridor payload', async () => {
    const payload = { elements: [{ type: 'way', id: 7 }] };
    await writeOsmCorridorCache(START, END, payload);
    expect(await readOsmCorridorCache(START, END)).toEqual(payload);
  });

  it('returns null after TTL expiry', async () => {
    const now = 1_700_000_000_000;
    await writeOsmCorridorCache(START, END, { elements: [{ id: 1 }] }, now);
    expect(await readOsmCorridorCache(START, END, now + OSM_CACHE_TTL_MS + 1)).toBeNull();
  });

  it('evicts oldest entries when over the max cap', async () => {
    const base = 1_700_000_000_000;
    for (let i = 0; i < OSM_CACHE_MAX_ENTRIES + 3; i++) {
      const start = { lat: START.lat + i * 0.01, lon: START.lon };
      await writeOsmCorridorCache(start, END, { elements: [{ id: i }] }, base + i);
    }

    // Oldest three should be gone; newest should remain.
    const oldestStart = { lat: START.lat, lon: START.lon };
    const newestStart = {
      lat: START.lat + (OSM_CACHE_MAX_ENTRIES + 2) * 0.01,
      lon: START.lon,
    };
    expect(await readOsmCorridorCache(oldestStart, END, base + 100)).toBeNull();
    expect(await readOsmCorridorCache(newestStart, END, base + 100)).toEqual({
      elements: [{ id: OSM_CACHE_MAX_ENTRIES + 2 }],
    });
    expect(store.size).toBe(OSM_CACHE_MAX_ENTRIES);
  });
});
