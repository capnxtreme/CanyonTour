import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildDiscoveryAroundOverpassQuery,
  buildPartialOverpassQuery,
  buildScenicOverpassQuery,
  clearAllOsmCaches,
  clearOsmRoadCache,
  executeHedgedOverpassQuery,
  osmClient,
  OVERPASS_ATTEMPT_TIMEOUT_MS,
  OVERPASS_ENDPOINTS,
  OVERPASS_HEDGE_DELAY_MS,
  RESIDENTIAL_AROUND_METERS,
} from './osmClient';
import {
  osmLocalCacheKey,
  osmTileKey,
  tilesCoveringRing,
  writeOsmLocalCache,
  writeOsmTileCache,
} from './osmCache';
import { buildRotatedCorridorPolygon } from './corridorPolygon';

const START = { lat: 32.7435, lon: -116.9355 };
const END = { lat: 33.0985, lon: -116.6445 };
const END_NEARBY = { lat: 33.05, lon: -116.70 };

function decodePostedQuery(init?: RequestInit): string {
  const body = typeof init?.body === 'string' ? init.body : '';
  const encoded = body.replace(/^data=/, '');
  return decodeURIComponent(encoded);
}

describe('buildScenicOverpassQuery', () => {
  it('queries arterials inside a rotated corridor polygon without residential/unclassified', () => {
    const query = buildScenicOverpassQuery(START, END);

    expect(query).toContain(
      'way["highway"~"^(motorway|trunk|primary|secondary|tertiary|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]'
    );
    expect(query).not.toContain('|unclassified|');
    expect(query).toMatch(/\(poly:"[\d.\-\s]+"\)/);
    expect(query).toContain('[timeout:45]');
    // Residential must not be in the corridor arterial regex.
    expect(query).not.toMatch(
      /highway"~"\^\(motorway\|trunk\|primary\|secondary\|tertiary\|.*residential/
    );
  });

  it('fetches residential and unclassified only near start and end', () => {
    const query = buildScenicOverpassQuery(START, END);

    expect(query).toContain('way["highway"~"^(residential|unclassified)$"]');
    expect(query).toContain(
      `(around:${RESIDENTIAL_AROUND_METERS},${START.lat},${START.lon})`
    );
    expect(query).toContain(
      `(around:${RESIDENTIAL_AROUND_METERS},${END.lat},${END.lon})`
    );
  });

  it('uses slim Overpass output (out body; >; out skel qt;)', () => {
    const query = buildScenicOverpassQuery(START, END);

    expect(query).toContain('out body;');
    expect(query).toContain('>;');
    expect(query).toContain('out skel qt;');
    expect(query).not.toContain('(._;>;);');
    expect(query).not.toMatch(/\nout;\s*$/);
  });

  it('keeps surface and tracktype exclusions', () => {
    const query = buildScenicOverpassQuery(START, END);

    expect(query).toContain('["tracktype"!~"."]');
    expect(query).toContain('["surface"!~"unpaved|gravel');
  });
});

describe('buildDiscoveryAroundOverpassQuery', () => {
  it('includes border-control features in the same Overpass round-trip', () => {
    const query = buildDiscoveryAroundOverpassQuery(START, 75);

    expect(query).toContain('way["highway"~"^(motorway|trunk|primary|secondary|tertiary');
    expect(query).toContain(`(around:75000,${START.lat},${START.lon})`);
    expect(query).toContain('out body;');
    expect(query).toContain('out skel qt;');
    // Border features are printed with tags AFTER skel so tags survive.
    expect(query).toContain('node["barrier"="border_control"]');
    expect(query).toContain('node["amenity"="customs"]');
    expect(query).toContain('way["barrier"="border_control"]');
    expect(query).toContain('way["border_type"="nation"]');
    const skelIdx = query.indexOf('out skel qt;');
    const borderIdx = query.indexOf('node["barrier"="border_control"]');
    expect(skelIdx).toBeGreaterThan(-1);
    expect(borderIdx).toBeGreaterThan(skelIdx);
  });
});

describe('buildPartialOverpassQuery', () => {
  it('emits bbox arterial clauses for missing tiles plus optional locals', () => {
    const tile = osmTileKey(32.75, -116.9);
    const query = buildPartialOverpassQuery({
      missingTileKeys: [tile],
      fetchLocalStart: true,
      fetchLocalEnd: false,
      startCoords: START,
      endCoords: END,
    });

    expect(query).toBeTruthy();
    expect(query!).toContain('(32.5,-117,33,-116.5)');
    expect(query!).toContain('way["highway"~"^(residential|unclassified)$"]');
    expect(query!).toContain(
      `(around:${RESIDENTIAL_AROUND_METERS},${START.lat},${START.lon})`
    );
    expect(query!).not.toContain(
      `(around:${RESIDENTIAL_AROUND_METERS},${END.lat},${END.lon})`
    );
  });

  it('returns null when nothing is missing', () => {
    expect(
      buildPartialOverpassQuery({
        missingTileKeys: [],
        fetchLocalStart: false,
        fetchLocalEnd: false,
        startCoords: START,
        endCoords: END,
      })
    ).toBeNull();
  });
});

describe('executeHedgedOverpassQuery', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('returns the first successful mirror and does not launch others when fast', async () => {
    const payload = { elements: [{ type: 'way', id: 1 }] };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    });

    const result = await executeHedgedOverpassQuery('query');
    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(OVERPASS_ENDPOINTS[0]);
  });

  it('hedges immediately on fast failure (429) and uses the next mirror', async () => {
    const payload = { elements: [{ type: 'node', id: 9, lat: 1, lon: 2 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    const result = await executeHedgedOverpassQuery('query');
    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(OVERPASS_ENDPOINTS[0]);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[1][0]).toBe(OVERPASS_ENDPOINTS[1]);
  });

  it('launches mirror #2 after the hedge delay when mirror #1 headers stall, then aborts #1', async () => {
    vi.useFakeTimers();
    const payload = { elements: [{ type: 'way', id: 7 }] };
    const aborted: boolean[] = [];

    (fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (url === OVERPASS_ENDPOINTS[0]) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => {
            aborted.push(true);
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          };
          if (signal?.aborted) {
            onAbort();
            return;
          }
          signal?.addEventListener('abort', onAbort);
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => payload,
      });
    });

    const pending = executeHedgedOverpassQuery('query');
    await vi.advanceTimersByTimeAsync(OVERPASS_HEDGE_DELAY_MS + 20);
    const result = await pending;

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(aborted.length).toBeGreaterThanOrEqual(1);
  });

  it('fails over on empty payloads and network errors', async () => {
    const payload = { elements: [{ type: 'way', id: 11 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ elements: [] }) })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    const result = await executeHedgedOverpassQuery('query');
    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('returns null when every Overpass mirror fails', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 504,
      json: async () => ({}),
    });

    const result = await executeHedgedOverpassQuery('query');
    expect(result).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(OVERPASS_ENDPOINTS.length);
  });

  it('keeps a 60s client abort budget and a ~7s hedge delay', () => {
    expect(OVERPASS_ATTEMPT_TIMEOUT_MS).toBe(60_000);
    expect(OVERPASS_HEDGE_DELAY_MS).toBe(7_000);
  });
});

describe('osmClient.fetchRoadData', () => {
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
        return {
          objectStore: () => objectStoreFor(storeName),
          oncomplete: null as ((ev: Event) => void) | null,
          onerror: null as ((ev: Event) => void) | null,
          onabort: null as ((ev: Event) => void) | null,
        };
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

  const originalIdb = globalThis.indexedDB;

  beforeEach(async () => {
    clearOsmRoadCache();
    installFakeIdb();
    await clearAllOsmCaches();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(async () => {
    clearOsmRoadCache();
    await clearAllOsmCaches();
    Object.defineProperty(globalThis, 'indexedDB', {
      configurable: true,
      writable: true,
      value: originalIdb,
    });
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('posts the corridor query to the first Overpass endpoint on cold success', async () => {
    const payload = {
      elements: [{ type: 'way', id: 1, tags: { highway: 'secondary' }, nodes: [1, 2] }],
    };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => payload,
    });

    const result = await osmClient.fetchRoadData(START, END);

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe(OVERPASS_ENDPOINTS[0]);
    const query = decodePostedQuery(init);
    expect(query).toContain(`(around:${RESIDENTIAL_AROUND_METERS},${START.lat},${START.lon})`);
    expect(query).toMatch(/\(poly:"/);
    expect(query).toContain('out body;');
    expect(query).toContain('^(residential|unclassified)$');
  });

  it('fails over to the next mirror on 429 / 504 via hedging', async () => {
    const payload = { elements: [{ type: 'node', id: 9, lat: 1, lon: 2 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    const result = await osmClient.fetchRoadData(START, END);

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('caches successful responses for the same corridor in memory', async () => {
    const payload = { elements: [{ type: 'way', id: 42 }] };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    });

    const first = await osmClient.fetchRoadData(START, END);
    const second = await osmClient.fetchRoadData(START, END);

    expect(first).toEqual(payload);
    expect(second).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('returns null when every Overpass mirror fails', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: false,
      status: 504,
      json: async () => ({}),
    });

    const result = await osmClient.fetchRoadData(START, END);
    expect(result).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(OVERPASS_ENDPOINTS.length);
  });

  it('serves a different Start→End from complete regional tiles with 0 network calls', async () => {
    const corridor = buildRotatedCorridorPolygon(START, END_NEARBY);
    const coverage = tilesCoveringRing(corridor.ring);
    const sharedWay = {
      type: 'way',
      id: 100,
      tags: { highway: 'secondary' },
      nodes: [1, 2],
    };
    const sharedNodes = [
      { type: 'node', id: 1, lat: 32.8, lon: -116.8 },
      { type: 'node', id: 2, lat: 32.9, lon: -116.7 },
    ];

    for (const tile of coverage.tileKeys) {
      await writeOsmTileCache(tile, { elements: [sharedWay, ...sharedNodes] }, Date.now(), true);
    }
    await writeOsmLocalCache(START, {
      elements: [{ type: 'way', id: 200, tags: { highway: 'residential' }, nodes: [3] }],
    });
    await writeOsmLocalCache(END_NEARBY, {
      elements: [{ type: 'way', id: 201, tags: { highway: 'unclassified' }, nodes: [4] }],
    });

    const result = await osmClient.fetchRoadData(START, END_NEARBY);

    expect(fetch).not.toHaveBeenCalled();
    expect(result?.elements.some((e: { id?: number }) => e.id === 100)).toBe(true);
    expect(result?.elements.some((e: { id?: number }) => e.id === 200)).toBe(true);
    expect(result?.elements.some((e: { id?: number }) => e.id === 201)).toBe(true);
    expect(osmLocalCacheKey(START)).toMatch(/^local:/);
  });

  it('fetches only missing tiles on a partial tile-cache hit and merges deduped elements', async () => {
    const corridor = buildRotatedCorridorPolygon(START, END);
    const coverage = tilesCoveringRing(corridor.ring);
    expect(coverage.tileKeys.length).toBeGreaterThan(1);

    const cachedTile = coverage.tileKeys[0];
    const missingTiles = coverage.tileKeys.slice(1);
    const cachedWay = {
      type: 'way',
      id: 10,
      tags: { highway: 'secondary' },
      nodes: [1],
    };
    await writeOsmTileCache(
      cachedTile,
      { elements: [cachedWay, { type: 'node', id: 1, lat: 32.8, lon: -116.9 }] },
      Date.now(),
      true
    );
    await writeOsmLocalCache(START, {
      elements: [{ type: 'way', id: 20, tags: { highway: 'residential' }, nodes: [2] }],
    });
    await writeOsmLocalCache(END, {
      elements: [{ type: 'way', id: 21, tags: { highway: 'residential' }, nodes: [3] }],
    });

    const freshWay = {
      type: 'way',
      id: 11,
      tags: { highway: 'tertiary' },
      nodes: [4],
    };
    // Duplicate of cached way should be deduped on merge.
    const duplicateCached = { ...cachedWay };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        elements: [
          duplicateCached,
          freshWay,
          { type: 'node', id: 4, lat: 33.0, lon: -116.7 },
        ],
      }),
    });

    const result = await osmClient.fetchRoadData(START, END);

    expect(fetch).toHaveBeenCalledTimes(1);
    const query = decodePostedQuery((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1]);
    // Partial path uses tile bboxes, not the rotated corridor polygon.
    expect(query).not.toContain('(poly:');
    expect(missingTiles.length).toBeGreaterThan(0);
    expect(query).toContain('tertiary');
    const ids = (result?.elements ?? []).map((e: { id?: number }) => e.id);
    expect(ids.filter(id => id === 10)).toHaveLength(1);
    expect(ids).toContain(11);
    expect(ids).toContain(20);
  });
});
