import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearOsmCorridorIdbCache,
  extractLocalElements,
  findCoveringOsmRegion,
  mergeOsmElements,
  OSM_CACHE_MAX_ENTRIES,
  OSM_CACHE_TTL_MS,
  OSM_TILE_CACHE_MAX_ENTRIES,
  OSM_TILE_SIZE_DEG,
  osmLocalCacheKey,
  osmTileBBox,
  osmTileKey,
  partitionArterialsIntoTiles,
  readOsmCorridorCache,
  readOsmLocalCache,
  readOsmTileCache,
  readOsmTiles,
  tilesCoveringBBox,
  tilesCoveringDisk,
  tilesCoveringRing,
  writeOsmCorridorCache,
  writeOsmCorridorCacheWithBBox,
  writeOsmLocalCache,
  writeOsmTileCache,
  writeOsmTiles,
} from './osmCache';

const START = { lat: 32.7435, lon: -116.9355 };
const END = { lat: 33.0985, lon: -116.6445 };

describe('osmCache geographic helpers', () => {
  it('builds stable 0.5° arterial-tier tile keys', () => {
    expect(OSM_TILE_SIZE_DEG).toBe(0.5);
    expect(osmTileKey(32.7435, -116.9355)).toBe('tile:a:32.5,-117.0');
    expect(osmTileKey(33.0, -116.5)).toBe('tile:a:33.0,-116.5');
    expect(osmTileBBox('tile:a:32.5,-117.0')).toEqual({
      south: 32.5,
      west: -117,
      north: 33,
      east: -116.5,
    });
    // Legacy keys still parse for bbox math.
    expect(osmTileBBox('tile:32.5,-117.0')).toEqual({
      south: 32.5,
      west: -117,
      north: 33,
      east: -116.5,
    });
  });

  it('covers a search disk with fewer tiles than the AABB', () => {
    const denver = { lat: 39.7392, lon: -104.9903 };
    const disk = tilesCoveringDisk(denver, 110);
    const aabb = tilesCoveringBBox(
      denver.lat - 110 / 111.32,
      denver.lon - 110 / (111.32 * Math.cos((denver.lat * Math.PI) / 180)),
      denver.lat + 110 / 111.32,
      denver.lon + 110 / (111.32 * Math.cos((denver.lat * Math.PI) / 180))
    );
    expect(disk.length).toBeGreaterThan(0);
    expect(disk.length).toBeLessThan(aabb.length);
    expect(disk.every(k => k.startsWith('tile:a:'))).toBe(true);
  });

  it('lists tiles covering a bbox without gaps or duplicates', () => {
    const keys = tilesCoveringBBox(32.6, -117.1, 33.1, -116.4);
    expect(keys).toContain('tile:a:32.5,-117.5');
    expect(keys).toContain('tile:a:32.5,-117.0');
    expect(keys).toContain('tile:a:33.0,-116.5');
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('covers a corridor ring AABB', () => {
    const coverage = tilesCoveringRing([
      { lat: 32.7, lon: -116.9 },
      { lat: 33.1, lon: -116.6 },
      { lat: 33.1, lon: -116.9 },
      { lat: 32.7, lon: -116.6 },
      { lat: 32.7, lon: -116.9 },
    ]);
    expect(coverage.tileKeys.length).toBeGreaterThan(0);
    expect(coverage.bbox.south).toBeCloseTo(32.7);
    expect(coverage.bbox.north).toBeCloseTo(33.1);
  });

  it('merges elements deduped by type+id', () => {
    const merged = mergeOsmElements(
      [{ type: 'way', id: 1 }, { type: 'node', id: 2 }],
      [{ type: 'way', id: 1 }, { type: 'way', id: 3 }]
    );
    expect(merged).toEqual([
      { type: 'way', id: 1 },
      { type: 'node', id: 2 },
      { type: 'way', id: 3 },
    ]);
  });

  it('partitions arterial ways into tiles and extracts local ways', () => {
    const elements = [
      {
        type: 'way',
        id: 1,
        tags: { highway: 'secondary' },
        nodes: [10, 11],
      },
      {
        type: 'way',
        id: 2,
        tags: { highway: 'residential' },
        nodes: [12],
      },
      { type: 'node', id: 10, lat: 32.6, lon: -116.9 },
      { type: 'node', id: 11, lat: 32.7, lon: -116.8 },
      { type: 'node', id: 12, lat: 32.74, lon: -116.93 },
    ];
    const tile = osmTileKey(32.6, -116.9);
    const partitioned = partitionArterialsIntoTiles(elements, [tile]);
    const tileEls = partitioned.get(tile)?.elements ?? [];
    expect(tileEls.some((e: any) => e.id === 1)).toBe(true);
    expect(tileEls.some((e: any) => e.id === 2)).toBe(false);

    const locals = extractLocalElements(elements);
    expect(locals.elements.some((e: any) => e.id === 2)).toBe(true);
    expect(locals.elements.some((e: any) => e.id === 1)).toBe(false);
  });

  it('builds local cache keys from rounded coords', () => {
    expect(osmLocalCacheKey(START)).toBe('local:32.74,-116.94');
  });
});

describe('osmCache (no IndexedDB)', () => {
  const original = globalThis.indexedDB;

  beforeEach(() => {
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
    expect(await readOsmTileCache('tile:a:32.5,-117.0')).toBeNull();
    expect(await readOsmLocalCache(START)).toBeNull();
  });

  it('write no-ops when indexedDB is unavailable', async () => {
    await expect(
      writeOsmCorridorCache(START, END, { elements: [{ id: 1 }] })
    ).resolves.toBeUndefined();
    await expect(
      writeOsmTileCache('tile:a:32.5,-117.0', { elements: [{ id: 1 }] })
    ).resolves.toBeUndefined();
    await expect(
      writeOsmLocalCache(START, { elements: [{ id: 1 }] })
    ).resolves.toBeUndefined();
  });
});

describe('osmCache (fake IndexedDB)', () => {
  type Entry = {
    key: string;
    data: { elements: unknown[] };
    fetchedAt: number;
    complete?: boolean;
    south?: number;
    west?: number;
    north?: number;
    east?: number;
  };
  let stores: Record<string, Map<string, Entry>>;

  function installFakeIdb() {
    stores = {
      corridors: new Map(),
      tiles: new Map(),
      locals: new Map(),
    };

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

    const objectStoreFor = (name: string) => {
      const store = stores[name] ?? new Map();
      stores[name] = store;
      return {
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
    };

    const db = {
      objectStoreNames: {
        contains: (name: string) =>
          name === 'corridors' || name === 'tiles' || name === 'locals',
      },
      transaction: (name: string | string[]) => {
        const storeName = Array.isArray(name) ? name[0] : name;
        const tx = {
          objectStore: () => objectStoreFor(storeName),
          oncomplete: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onabort: null as ((ev: Event) => void) | null,
        };
        queueMicrotask(() => tx.oncomplete?.(new Event('complete')));
        return tx;
      },
      close: () => undefined,
    };

    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: {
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
      },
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

  it('evicts oldest corridor entries when over the max cap', async () => {
    const base = 1_700_000_000_000;
    for (let i = 0; i < OSM_CACHE_MAX_ENTRIES + 3; i++) {
      const start = { lat: START.lat + i * 0.01, lon: START.lon };
      await writeOsmCorridorCache(start, END, { elements: [{ id: i }] }, base + i);
    }

    const oldestStart = { lat: START.lat, lon: START.lon };
    const newestStart = {
      lat: START.lat + (OSM_CACHE_MAX_ENTRIES + 2) * 0.01,
      lon: START.lon,
    };
    expect(await readOsmCorridorCache(oldestStart, END, base + 100)).toBeNull();
    expect(await readOsmCorridorCache(newestStart, END, base + 100)).toEqual({
      elements: [{ id: OSM_CACHE_MAX_ENTRIES + 2 }],
    });
    expect(stores.corridors.size).toBe(OSM_CACHE_MAX_ENTRIES);
  });

  it('round-trips complete tiles and ignores incomplete ones', async () => {
    const key = 'tile:a:32.5,-117.0';
    await writeOsmTileCache(key, { elements: [{ type: 'way', id: 1 }] }, Date.now(), true);
    expect(await readOsmTileCache(key)).toEqual({ elements: [{ type: 'way', id: 1 }] });

    await writeOsmTileCache(
      'tile:a:33.0,-116.5',
      { elements: [{ type: 'way', id: 2 }] },
      Date.now(),
      false
    );
    expect(await readOsmTileCache('tile:a:33.0,-116.5')).toBeNull();
  });

  it('caps the tile LRU at 240 so multi-region discovery does not thrash', async () => {
    expect(OSM_TILE_CACHE_MAX_ENTRIES).toBe(240);

    const base = 1_700_000_000_000;
    const keys: string[] = [];
    // One past the cap forces eviction of the oldest (by fetchedAt) entry.
    for (let i = 0; i < OSM_TILE_CACHE_MAX_ENTRIES + 1; i++) {
      const key = osmTileKey(10 + i * OSM_TILE_SIZE_DEG + 0.1, -100.1);
      keys.push(key);
      await writeOsmTileCache(key, { elements: [{ id: i }] }, base + i, true);
    }

    expect(new Set(keys).size).toBe(keys.length);
    expect(stores.tiles.size).toBe(OSM_TILE_CACHE_MAX_ENTRIES);
    expect(await readOsmTileCache(keys[0], base + 10_000)).toBeNull();
    expect(
      await readOsmTileCache(keys[keys.length - 1], base + 10_000)
    ).toEqual({ elements: [{ id: OSM_TILE_CACHE_MAX_ENTRIES }] });
  });

  it('reports missing tiles for partial coverage', async () => {
    await writeOsmTiles(
      new Map([
        ['tile:a:32.5,-117.0', { elements: [{ id: 1 }] }],
      ]),
      Date.now(),
      true
    );
    const { hits, missing } = await readOsmTiles([
      'tile:a:32.5,-117.0',
      'tile:a:33.0,-116.5',
    ]);
    expect(hits.size).toBe(1);
    expect(missing).toEqual(['tile:a:33.0,-116.5']);
  });

  it('finds a covering region for a nested corridor bbox', async () => {
    await writeOsmCorridorCacheWithBBox(
      START,
      END,
      { elements: [{ type: 'way', id: 99 }] },
      { south: 32.5, west: -117.2, north: 33.3, east: -116.4 }
    );

    const hit = await findCoveringOsmRegion({
      south: 32.7,
      west: -117.0,
      north: 33.1,
      east: -116.6,
    });
    expect(hit).toEqual({ elements: [{ type: 'way', id: 99 }] });

    const miss = await findCoveringOsmRegion({
      south: 32.0,
      west: -117.0,
      north: 33.1,
      east: -116.6,
    });
    expect(miss).toBeNull();
  });

  it('round-trips endpoint local buffers', async () => {
    const payload = { elements: [{ type: 'way', id: 5, tags: { highway: 'unclassified' } }] };
    await writeOsmLocalCache(START, payload);
    expect(await readOsmLocalCache(START)).toEqual(payload);
  });
});
