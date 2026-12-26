import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildArterialTileOverpassQuery,
  buildDiscoveryAroundOverpassQuery,
  buildDiscoveryLocalsAndBordersQuery,
  buildPartialOverpassQuery,
  buildScenicOverpassQuery,
  clearAllOsmCaches,
  clearOsmRoadCache,
  executeHedgedOverpassQuery,
  fetchMissingArterialTiles,
  mapWithConcurrency,
  orderOverpassEndpoints,
  osmClient,
  OVERPASS_ATTEMPT_TIMEOUT_MS,
  OVERPASS_ENDPOINTS,
  OVERPASS_HEDGE_DELAY_MS,
  OVERPASS_MIRROR_COOLDOWN_MS,
  OVERPASS_TILE_CONCURRENCY,
  OVERPASS_TILE_MAX_ATTEMPTS,
  resetMirrorCooldowns,
  RESIDENTIAL_AROUND_METERS,
  WIDE_QUERY_TILE_THRESHOLD,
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
  const body = init?.body;
  if (body instanceof URLSearchParams) {
    return body.get('data') ?? '';
  }
  if (typeof body === 'string') {
    const encoded = body.replace(/^data=/, '');
    return decodeURIComponent(encoded);
  }
  return '';
}

/** Headers that force a CORS OPTIONS preflight for a browser POST. */
function nonSafelistedHeaderNames(init?: RequestInit): string[] {
  if (!init?.headers) return [];
  const headers = new Headers(init.headers);
  const safelisted = new Set(['accept', 'accept-language', 'content-language', 'content-type', 'range']);
  const safelistedContentTypes = new Set([
    'application/x-www-form-urlencoded',
    'multipart/form-data',
    'text/plain',
  ]);
  const offenders: string[] = [];
  headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (!safelisted.has(lower)) {
      offenders.push(name);
      return;
    }
    if (lower === 'content-type') {
      const essence = value.split(';')[0].trim().toLowerCase();
      if (!safelistedContentTypes.has(essence)) {
        offenders.push(name);
      }
    }
  });
  return offenders;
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

describe('buildArterialTileOverpassQuery', () => {
  it('emits a single arterial bbox with no residential / unclassified', () => {
    const tile = osmTileKey(32.75, -116.9);
    const query = buildArterialTileOverpassQuery(tile);
    expect(query).toBeTruthy();
    expect(query!).toContain('(32.5,-117,33,-116.5)');
    expect(query!).toContain(
      'way["highway"~"^(motorway|trunk|primary|secondary|tertiary|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]'
    );
    expect(query!).not.toContain('residential');
    expect(query!).not.toContain('|unclassified|');
    expect(query!).not.toContain('^(residential|unclassified)$');
  });
});

describe('buildDiscoveryLocalsAndBordersQuery', () => {
  it('fetches only start locals + border features (no wide arterials)', () => {
    const query = buildDiscoveryLocalsAndBordersQuery(START, 100);
    expect(query).toContain('^(residential|unclassified)$');
    expect(query).toContain(`(around:${RESIDENTIAL_AROUND_METERS},${START.lat},${START.lon})`);
    expect(query).toContain('node["barrier"="border_control"]');
    expect(query).not.toContain('motorway|trunk|primary');
  });
});

describe('mapWithConcurrency / fetchMissingArterialTiles', () => {
  it('caps Overpass tile concurrency at 2 and retries at most twice', () => {
    expect(OVERPASS_TILE_CONCURRENCY).toBe(2);
    expect(WIDE_QUERY_TILE_THRESHOLD).toBe(4);
    expect(OVERPASS_TILE_MAX_ATTEMPTS).toBe(2);
  });

  it('runs at most N workers at a time', async () => {
    vi.useFakeTimers();
    try {
      let inflight = 0;
      let maxInflight = 0;
      const items = [1, 2, 3, 4, 5, 6];
      const pending = mapWithConcurrency(items, 2, async item => {
        inflight += 1;
        maxInflight = Math.max(maxInflight, inflight);
        await new Promise(r => setTimeout(r, 20));
        inflight -= 1;
        return item * 10;
      });
      await vi.advanceTimersByTimeAsync(200);
      const results = await pending;
      expect(results).toEqual([10, 20, 30, 40, 50, 60]);
      expect(maxInflight).toBeLessThanOrEqual(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries failed tiles once with backoff and continues on peripheral failure', async () => {
    vi.useFakeTimers();
    try {
      const tiles = [
        osmTileKey(39.7, -105.0),
        osmTileKey(40.5, -105.8), // far / peripheral relative to Denver-ish center
      ];
      let calls = 0;
      const executeQuery = async () => {
        calls += 1;
        // Tile 0: attempt 1 fails, attempt 2 succeeds. Tile 1: succeeds first try.
        if (calls === 1) return null;
        return { elements: [{ type: 'way', id: calls, tags: { highway: 'secondary' } }] };
      };

      const pending = fetchMissingArterialTiles(tiles, {
        concurrency: 1,
        center: { lat: 39.7392, lon: -104.9903 },
        radiusKm: 100,
        executeQuery,
      });
      // Single backoff between the two attempts on the first tile (1.5s).
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;

      expect(result.hits.size).toBe(2);
      expect(calls).toBe(3); // fail + retry on tile0, one success on tile1
    } finally {
      vi.useRealTimers();
    }
  });

  it('round-robins starting mirrors across concurrent tiles', async () => {
    resetMirrorCooldowns();
    vi.stubGlobal('fetch', vi.fn());
    try {
      const tiles = [
        osmTileKey(32.75, -116.9),
        osmTileKey(33.25, -116.9),
        osmTileKey(32.75, -116.4),
      ];
      const firstUrlByTile: string[] = [];
      (fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string) => {
        firstUrlByTile.push(url as string);
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            elements: [{ type: 'way', id: firstUrlByTile.length, tags: { highway: 'secondary' } }],
          }),
        });
      });

      await fetchMissingArterialTiles(tiles, { concurrency: 1 });

      // concurrency 1 → tiles run in index order; each wins on its rotated first mirror.
      expect(firstUrlByTile).toEqual([
        OVERPASS_ENDPOINTS[0],
        OVERPASS_ENDPOINTS[1],
        OVERPASS_ENDPOINTS[2],
      ]);
    } finally {
      vi.unstubAllGlobals();
      resetMirrorCooldowns();
    }
  });
});

describe('orderOverpassEndpoints / mirror cooldowns', () => {
  beforeEach(() => {
    resetMirrorCooldowns();
    vi.useFakeTimers();
  });

  afterEach(() => {
    resetMirrorCooldowns();
    vi.useRealTimers();
  });

  it('rotates the starting mirror by startOffset', () => {
    expect(orderOverpassEndpoints(OVERPASS_ENDPOINTS, 0)).toEqual([...OVERPASS_ENDPOINTS]);
    expect(orderOverpassEndpoints(OVERPASS_ENDPOINTS, 1)).toEqual([
      OVERPASS_ENDPOINTS[1],
      OVERPASS_ENDPOINTS[2],
      OVERPASS_ENDPOINTS[0],
    ]);
    expect(orderOverpassEndpoints(OVERPASS_ENDPOINTS, 2)).toEqual([
      OVERPASS_ENDPOINTS[2],
      OVERPASS_ENDPOINTS[0],
      OVERPASS_ENDPOINTS[1],
    ]);
  });

  it('keeps cooled-down mirrors last while preserving round-robin within groups', async () => {
    vi.stubGlobal('fetch', vi.fn());
    try {
      // Fail mirror #0 immediately, succeed on #1 → #0 enters cooldown.
      (fetch as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({}) })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ elements: [{ type: 'way', id: 1 }] }),
        });

      await executeHedgedOverpassQuery('cool-first', { startOffset: 0 });

      // Offset 0 rotate [0,1,2] → healthy [1,2] ahead of cooled [0].
      expect(orderOverpassEndpoints(OVERPASS_ENDPOINTS, 0)).toEqual([
        OVERPASS_ENDPOINTS[1],
        OVERPASS_ENDPOINTS[2],
        OVERPASS_ENDPOINTS[0],
      ]);
      // Offset 2 rotate [2,0,1] → healthy [2,1] ahead of cooled [0].
      expect(orderOverpassEndpoints(OVERPASS_ENDPOINTS, 2)).toEqual([
        OVERPASS_ENDPOINTS[2],
        OVERPASS_ENDPOINTS[1],
        OVERPASS_ENDPOINTS[0],
      ]);

      await vi.advanceTimersByTimeAsync(OVERPASS_MIRROR_COOLDOWN_MS);
      expect(orderOverpassEndpoints(OVERPASS_ENDPOINTS, 0)).toEqual([...OVERPASS_ENDPOINTS]);
    } finally {
      vi.unstubAllGlobals();
    }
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
    resetMirrorCooldowns();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    resetMirrorCooldowns();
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

  it('uses a CORS-simple POST (no preflight-triggering headers)', async () => {
    const payload = { elements: [{ type: 'way', id: 42 }] };
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => payload,
    });

    await executeHedgedOverpassQuery('node(1);out;');

    expect(fetch).toHaveBeenCalledTimes(1);
    const [, init] = (fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit];
    expect(init.method).toBe('POST');
    expect(init.body).toBeInstanceOf(URLSearchParams);
    expect((init.body as URLSearchParams).get('data')).toBe('node(1);out;');
    // Zero custom headers — User-Agent / Accept / etc. would force OPTIONS.
    expect(init.headers).toBeUndefined();
    expect(nonSafelistedHeaderNames(init)).toEqual([]);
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

  it('does not prematurely hedge when mirror #1 responds under the 18s hedge delay', async () => {
    vi.useFakeTimers();
    const payload = { elements: [{ type: 'way', id: 1 }] };

    (fetch as ReturnType<typeof vi.fn>).mockImplementation(() => {
      return new Promise(resolve => {
        setTimeout(() => {
          resolve({
            ok: true,
            status: 200,
            json: async () => payload,
          });
        }, 12_000);
      });
    });

    const pending = executeHedgedOverpassQuery('query');
    // Typical metro tile latency — still below OVERPASS_HEDGE_DELAY_MS.
    await vi.advanceTimersByTimeAsync(12_000);
    const result = await pending;

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(OVERPASS_ENDPOINTS[0]);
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
    // Still alone just before the hedge fires.
    await vi.advanceTimersByTimeAsync(OVERPASS_HEDGE_DELAY_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20);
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

  it('accepts empty payloads when acceptEmpty is set (ocean tiles)', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ elements: [] }),
    });

    const rejected = await executeHedgedOverpassQuery('query');
    expect(rejected).toBeNull();

    const accepted = await executeHedgedOverpassQuery('query', { acceptEmpty: true });
    expect(accepted).toEqual({ elements: [] });
  });

  it('deprioritizes a mirror after 429/504 for 60s, then restores it', async () => {
    vi.useFakeTimers();
    const payload = { elements: [{ type: 'way', id: 3 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    await executeHedgedOverpassQuery('q1');
    const calls = (fetch as ReturnType<typeof vi.fn>).mock.calls;
    expect(calls[0][0]).toBe(OVERPASS_ENDPOINTS[0]);
    expect(calls[1][0]).toBe(OVERPASS_ENDPOINTS[1]);

    // Cooldown still active — next query should skip maps.mail.ru.
    await executeHedgedOverpassQuery('q2');
    expect(calls[2][0]).toBe(OVERPASS_ENDPOINTS[1]);

    await vi.advanceTimersByTimeAsync(OVERPASS_MIRROR_COOLDOWN_MS);
    await executeHedgedOverpassQuery('q3');
    expect(calls[3][0]).toBe(OVERPASS_ENDPOINTS[0]);
  });

  it('still tries cooled-down mirrors when every host is degraded', async () => {
    const payload = { elements: [{ type: 'way', id: 5 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 503, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) })
      // All three cooled — next query still falls back to them in round-robin order.
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    expect(await executeHedgedOverpassQuery('all-fail')).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(3);

    const recovered = await executeHedgedOverpassQuery('fallback');
    expect(recovered).toEqual(payload);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[3][0]).toBe(OVERPASS_ENDPOINTS[0]);
  });

  it('keeps a 60s client abort budget and an 18s hedge delay', () => {
    expect(OVERPASS_ATTEMPT_TIMEOUT_MS).toBe(60_000);
    expect(OVERPASS_HEDGE_DELAY_MS).toBe(18_000);
    expect(OVERPASS_MIRROR_COOLDOWN_MS).toBe(60_000);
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
    resetMirrorCooldowns();
    installFakeIdb();
    await clearAllOsmCaches();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(async () => {
    clearOsmRoadCache();
    resetMirrorCooldowns();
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

    // Leave ≤ WIDE_QUERY_TILE_THRESHOLD missing so the bundled partial path runs.
    const cachedTiles = coverage.tileKeys.slice(0, Math.max(0, coverage.tileKeys.length - 2));
    const missingTiles = coverage.tileKeys.slice(cachedTiles.length);
    expect(missingTiles.length).toBeGreaterThan(0);
    expect(missingTiles.length).toBeLessThanOrEqual(WIDE_QUERY_TILE_THRESHOLD);

    const cachedWay = {
      type: 'way',
      id: 10,
      tags: { highway: 'secondary' },
      nodes: [1],
    };
    for (const cachedTile of cachedTiles) {
      await writeOsmTileCache(
        cachedTile,
        { elements: [cachedWay, { type: 'node', id: 1, lat: 32.8, lon: -116.9 }] },
        Date.now(),
        true
      );
    }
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
    expect(query).toContain('tertiary');
    expect(query).not.toContain('residential');
    const ids = (result?.elements ?? []).map((e: { id?: number }) => e.id);
    expect(ids.filter(id => id === 10)).toHaveLength(1);
    expect(ids).toContain(11);
    expect(ids).toContain(20);
  });

  it('throttles wide missing-tile backfills to ≤2 concurrent Overpass calls', async () => {
    vi.useFakeTimers();
    try {
    const corridor = buildRotatedCorridorPolygon(START, END);
    const coverage = tilesCoveringRing(corridor.ring);
    expect(coverage.tileKeys.length).toBeGreaterThan(WIDE_QUERY_TILE_THRESHOLD);

    // Cache nothing — but force the non-cold path by writing one incomplete? 
    // Cold start uses polygon. Seed one complete tile so we take the partial path.
    await writeOsmTileCache(
      coverage.tileKeys[0],
      {
        elements: [
          { type: 'way', id: 1, tags: { highway: 'secondary' }, nodes: [1] },
          { type: 'node', id: 1, lat: 32.8, lon: -116.9 },
        ],
      },
      Date.now(),
      true
    );
    await writeOsmLocalCache(START, {
      elements: [{ type: 'way', id: 20, tags: { highway: 'residential' }, nodes: [2] }],
    });
    await writeOsmLocalCache(END, {
      elements: [{ type: 'way', id: 21, tags: { highway: 'residential' }, nodes: [3] }],
    });

    let inflight = 0;
    let maxInflight = 0;
    (fetch as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise(r => setTimeout(r, 15));
      inflight -= 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          elements: [
            { type: 'way', id: 99, tags: { highway: 'tertiary' }, nodes: [9] },
            { type: 'node', id: 9, lat: 32.9, lon: -116.8 },
          ],
        }),
      };
    });

    const pending = osmClient.fetchRoadData(START, END);
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await pending;
    expect(result).toBeTruthy();
    expect(fetch).toHaveBeenCalled();
    // One request per missing tile (hedge not needed when first mirror wins fast).
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(
      coverage.tileKeys.length - 1
    );
    expect(maxInflight).toBeLessThanOrEqual(OVERPASS_TILE_CONCURRENCY);
    const query = decodePostedQuery((fetch as ReturnType<typeof vi.fn>).mock.calls[0][1]);
    expect(query).not.toContain('(poly:');
    expect(query).not.toContain('residential');
    } finally {
      vi.useRealTimers();
    }
  });
});
