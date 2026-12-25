import {
  buildNominatimSearchUrl,
  buildPhotonSearchUrl,
  buildViewbox,
  geocodeUsLocation,
  searchLocations,
} from '../locationSearch';

describe('locationSearch helpers', () => {
  test('Nominatim URL always includes countrycodes=us and addressdetails=1', () => {
    const url = buildNominatimSearchUrl("Hooley's");
    expect(url).toContain('nominatim.openstreetmap.org/search');
    expect(url).toContain('countrycodes=us');
    expect(url).toContain('addressdetails=1');
    expect(url).toMatch(/q=Hooley/);
    expect(url).not.toContain('viewbox=');
  });

  test('Nominatim URL adds soft viewbox + bounded=0 when bias is set', () => {
    const bias = { lat: 32.79, lon: -116.96 };
    const url = buildNominatimSearchUrl("Hooley's El Cajon", { bias, limit: 5 });
    const parsed = new URL(url);
    expect(parsed.searchParams.get('countrycodes')).toBe('us');
    expect(parsed.searchParams.get('viewbox')).toBe(buildViewbox(bias));
    expect(parsed.searchParams.get('bounded')).toBe('0');
  });

  test('Photon URL includes lat/lon when bias is set', () => {
    const bias = { lat: 32.79, lon: -116.96 };
    const url = buildPhotonSearchUrl("Hooley's", { bias });
    expect(url).toContain('photon.komoot.io/api/');
    expect(url).toContain('lat=32.79');
    expect(url).toContain('lon=-116.96');
  });
});

describe('searchLocations', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('sends countrycodes=us and merges Photon US hits when Nominatim is empty', async () => {
    (fetch as ReturnType<typeof vi.fn>)
      .mockResolvedValueOnce({
        ok: true,
        json: async () => [],
      })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          features: [
            {
              geometry: { coordinates: [-116.9355, 32.7435], type: 'Point' },
              properties: {
                name: "Hooley's Public House",
                city: 'El Cajon',
                state: 'California',
                country: 'United States',
                countrycode: 'US',
              },
            },
            {
              geometry: { coordinates: [-2.519, 53.494], type: 'Point' },
              properties: {
                name: "Hooley's",
                city: 'Leigh',
                country: 'United Kingdom',
                countrycode: 'GB',
              },
            },
          ],
        }),
      });

    const results = await searchLocations("Hooley's", {
      bias: { lat: 32.79, lon: -116.96 },
    });

    const nominatimUrl = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(nominatimUrl).toContain('countrycodes=us');
    expect(nominatimUrl).toContain('viewbox=');
    expect(nominatimUrl).toContain('bounded=0');

    const photonUrl = (fetch as ReturnType<typeof vi.fn>).mock.calls[1][0] as string;
    expect(photonUrl).toContain('photon.komoot.io');
    expect(photonUrl).toContain('lat=32.79');
    expect(photonUrl).toContain('lon=-116.96');

    expect(results).toHaveLength(1);
    expect(results[0].label).toBe("Hooley's Public House, El Cajon, CA");
    expect(results[0].lat).toBeCloseTo(32.7435);
    expect(results[0].lon).toBeCloseTo(-116.9355);
  });

  test('does not call Photon when Nominatim already fills the limit', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () =>
        Array.from({ length: 5 }, (_, i) => ({
          display_name: `Place ${i}, California, United States`,
          lat: String(32.7 + i * 0.01),
          lon: String(-116.9 - i * 0.01),
        })),
    });

    const results = await searchLocations('Julian');
    expect(results).toHaveLength(5);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string).toContain(
      'nominatim.openstreetmap.org'
    );
  });

  test('keeps street/neighborhood in Nominatim POI labels for branch disambiguation', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          display_name:
            'Bird Rock Coffee Roasters, La Jolla Boulevard, Bird Rock, La Jolla, San Diego, San Diego County, California, 92037, United States',
          name: 'Bird Rock Coffee Roasters',
          lat: '32.813',
          lon: '-117.268',
          address: {
            amenity: 'Bird Rock Coffee Roasters',
            road: 'La Jolla Boulevard',
            suburb: 'Bird Rock',
            city: 'San Diego',
            state: 'California',
            postcode: '92037',
            country: 'United States',
          },
        },
      ],
    });

    const results = await searchLocations('Bird Rock Coffee');
    expect(results).toHaveLength(1);
    // Human-readable, not raw coordinates — street keeps the La Jolla branch.
    expect(results[0].label).toBe(
      'Bird Rock Coffee Roasters, La Jolla Boulevard, San Diego, CA'
    );
    expect(results[0].lat).toBeCloseTo(32.813);
    expect(results[0].lon).toBeCloseTo(-117.268);
  });
});

describe('geocodeUsLocation', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', vi.fn());
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test('returns first US hit and scopes Nominatim to countrycodes=us', async () => {
    (fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      ok: true,
      json: async () => [
        {
          display_name: 'Wynola, San Diego County, California, United States',
          lat: '33.0975',
          lon: '-116.6456',
        },
      ],
    });

    const coords = await geocodeUsLocation('Wynola');
    expect(coords).toEqual({ lat: 33.0975, lon: -116.6456 });
    const url = (fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(url).toContain('countrycodes=us');
  });
});
