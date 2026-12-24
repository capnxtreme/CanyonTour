import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildScenicOverpassQuery,
  clearOsmRoadCache,
  osmClient,
  OVERPASS_ATTEMPT_TIMEOUT_MS,
  OVERPASS_ENDPOINTS,
  RESIDENTIAL_AROUND_METERS,
} from './osmClient';

vi.mock('../googleMapsService', () => ({
  getEnhancedRouteBoundingBoxFromCoords: vi.fn(async () => '32.5,-117.2,33.2,-116.3'),
}));

const START = { lat: 32.7435, lon: -116.9355 };
const END = { lat: 33.0985, lon: -116.6445 };

function decodePostedQuery(init?: RequestInit): string {
  const body = typeof init?.body === 'string' ? init.body : '';
  const encoded = body.replace(/^data=/, '');
  return decodeURIComponent(encoded);
}

describe('buildScenicOverpassQuery', () => {
  it('queries arterials across the scenic bbox without residential', () => {
    const query = buildScenicOverpassQuery('32.5,-117.2,33.2,-116.3', START, END);

    expect(query).toContain('way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]');
    expect(query).toContain('(32.5,-117.2,33.2,-116.3)');
    // Residential must not be in the wide-bbox arterial regex.
    expect(query).not.toMatch(
      /highway"~"\^\(motorway\|trunk\|primary\|secondary\|tertiary\|unclassified\|residential/
    );
  });

  it('fetches residential only near start and end', () => {
    const query = buildScenicOverpassQuery('32.5,-117.2,33.2,-116.3', START, END);

    expect(query).toContain(`way["highway"="residential"]`);
    expect(query).toContain(
      `(around:${RESIDENTIAL_AROUND_METERS},${START.lat},${START.lon})`
    );
    expect(query).toContain(
      `(around:${RESIDENTIAL_AROUND_METERS},${END.lat},${END.lon})`
    );
  });

  it('uses slim Overpass output (out body; >; out skel qt;)', () => {
    const query = buildScenicOverpassQuery('32.5,-117.2,33.2,-116.3', START, END);

    expect(query).toContain('out body;');
    expect(query).toContain('>;');
    expect(query).toContain('out skel qt;');
    expect(query).not.toContain('(._;>;);');
    expect(query).not.toMatch(/\nout;\s*$/);
  });

  it('keeps surface and tracktype exclusions', () => {
    const query = buildScenicOverpassQuery('32.5,-117.2,33.2,-116.3', START, END);

    expect(query).toContain('["tracktype"!~"."]');
    expect(query).toContain('["surface"!~"unpaved|gravel');
  });
});

describe('osmClient.fetchRoadData', () => {
  beforeEach(() => {
    clearOsmRoadCache();
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    clearOsmRoadCache();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('posts the scoped query to the first Overpass endpoint on success', async () => {
    const payload = { elements: [{ type: 'way', id: 1, tags: { highway: 'secondary' }, nodes: [1, 2] }] };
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
    expect(query).toContain('out body;');
  });

  it('fails over to the next mirror on 429 / 504', async () => {
    const payload = { elements: [{ type: 'node', id: 9, lat: 1, lon: 2 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: false, status: 429, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    const result = await osmClient.fetchRoadData(START, END);

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(OVERPASS_ENDPOINTS[0]);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[1][0]).toBe(OVERPASS_ENDPOINTS[1]);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[2][0]).toBe(OVERPASS_ENDPOINTS[2]);
  });

  it('fails over on network errors', async () => {
    const payload = { elements: [{ type: 'way', id: 3 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    const result = await osmClient.fetchRoadData(START, END);

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('fails over when a mirror returns HTTP 200 with an empty payload', async () => {
    const payload = { elements: [{ type: 'way', id: 11 }] };
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ elements: [] }) })
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => payload });

    const result = await osmClient.fetchRoadData(START, END);

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(2);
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

  it('caches successful responses for the same corridor', async () => {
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

  it('does not cache failed fetches', async () => {
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: false, status: 504, json: async () => ({}) })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ elements: [{ type: 'node', id: 1 }] }),
      });

    expect(await osmClient.fetchRoadData(START, END)).toBeNull();
    expect(await osmClient.fetchRoadData(START, END)).toEqual({
      elements: [{ type: 'node', id: 1 }],
    });
    expect(fetch).toHaveBeenCalledTimes(OVERPASS_ENDPOINTS.length + 1);
  });

  it(`aborts a hung attempt after ~${OVERPASS_ATTEMPT_TIMEOUT_MS}ms and fails over`, async () => {
    vi.useFakeTimers();
    const payload = { elements: [{ type: 'way', id: 7 }] };

    (fetch as ReturnType<typeof vi.fn>).mockImplementation((url: string, init?: RequestInit) => {
      const signal = init?.signal as AbortSignal | undefined;
      if (url === OVERPASS_ENDPOINTS[0]) {
        return new Promise((_resolve, reject) => {
          const onAbort = () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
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

    const pending = osmClient.fetchRoadData(START, END);
    await vi.advanceTimersByTimeAsync(OVERPASS_ATTEMPT_TIMEOUT_MS + 50);
    const result = await pending;

    expect(result).toEqual(payload);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
