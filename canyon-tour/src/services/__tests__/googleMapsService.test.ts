import { geocodeLocation, getEnhancedRouteBoundingBoxFromCoords } from '../googleMapsService';

// Mock fetch
global.fetch = vi.fn();

describe('googleMapsService', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', 'test-key');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('getEnhancedRouteBoundingBoxFromCoords', () => {
    it('uses wide scenic padding so canyon detours like Sunrise Hwy stay in-bounds', async () => {
      // Hooley's → Wynola chord (~48 km). Old 20% / 20 km cap truncated Sunrise Hwy.
      const start = { lat: 32.7435, lon: -116.9355 };
      const end = { lat: 33.0985, lon: -116.6445 };
      const bbox = await getEnhancedRouteBoundingBoxFromCoords(start, end);
      expect(bbox).toBeTruthy();
      const [minLat, minLon, maxLat, maxLon] = bbox!.split(',').map(Number);

      // Sunrise Highway near Mt. Laguna sits around lon -116.42 / lat 32.89.
      expect(minLon).toBeLessThan(-116.42);
      expect(maxLon).toBeGreaterThan(-116.42);
      expect(minLat).toBeLessThan(32.7);
      expect(maxLat).toBeGreaterThan(33.05);

      // Buffer should be well above the old 9.6 km (20% of 48 km) value.
      const latBufferKm = (maxLat - Math.max(start.lat, end.lat)) * 111.32;
      expect(latBufferKm).toBeGreaterThan(15);
    });
  });

  describe('geocodeLocation', () => {
    it('should successfully geocode a valid location', async () => {
      const mockResponse = {
        status: 'OK',
        results: [{
          geometry: {
            location: {
              lat: 32.7034289,
              lng: -116.8686038
            }
          }
        }]
      };

      (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse
      });

      const result = await geocodeLocation('jamul casino');
      
      expect(result).toEqual({
        lat: 32.7034289,
        lon: -116.8686038
      });
    });

    it('should handle ZERO_RESULTS gracefully', async () => {
      const mockResponse = {
        status: 'ZERO_RESULTS',
        results: []
      };

      (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: true,
        json: async () => mockResponse
      });

      const result = await geocodeLocation('invalid location');
      
      expect(result).toBeNull();
    });

    it('should handle network errors', async () => {
      (global.fetch as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error('Network error'));

      const result = await geocodeLocation('jamul casino');
      
      expect(result).toBeNull();
    });

    it('should fall back to US-scoped Nominatim when no API key is set', async () => {
      vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', '');

      (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: true,
        json: async () => [{
          display_name: 'Jamul, San Diego County, California, United States',
          lat: '32.7171',
          lon: '-116.876',
        }]
      });

      const result = await geocodeLocation('Jamul, CA');

      expect(result).toEqual({ lat: 32.7171, lon: -116.876 });
      const requestedUrl = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(requestedUrl).toContain('nominatim.openstreetmap.org');
      expect(requestedUrl).toContain('countrycodes=us');
      expect(requestedUrl).not.toContain('key=');
    });

    it('should pass proximity viewbox bias to Nominatim in keyless mode', async () => {
      vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', '');

      (global.fetch as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
        ok: true,
        json: async () => [{
          display_name: 'Wynola, San Diego County, California, United States',
          lat: '33.0975',
          lon: '-116.6456',
        }]
      });

      const result = await geocodeLocation('Wynola', {
        bias: { lat: 32.7435, lon: -116.9355 },
      });

      expect(result).toEqual({ lat: 33.0975, lon: -116.6456 });
      const requestedUrl = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(requestedUrl).toContain('countrycodes=us');
      expect(requestedUrl).toContain('viewbox=');
      expect(requestedUrl).toContain('bounded=0');
    });

    it('should fall back to Photon US hits when Nominatim finds nothing (no API key)', async () => {
      vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', '');

      (global.fetch as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [],
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({
            features: [{
              geometry: { coordinates: [-116.9355, 32.7435], type: 'Point' },
              properties: {
                name: "Hooley's Public House",
                city: 'El Cajon',
                state: 'California',
                country: 'United States',
                countrycode: 'US',
              },
            }],
          }),
        });

      const result = await geocodeLocation("Hooley's El Cajon", {
        bias: { lat: 32.79, lon: -116.96 },
      });

      expect(result).toEqual({ lat: 32.7435, lon: -116.9355 });
      const photonUrl = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[1][0] as string;
      expect(photonUrl).toContain('photon.komoot.io');
    });

    it('should return null when Nominatim and Photon find nothing (no API key)', async () => {
      vi.stubEnv('VITE_GOOGLE_MAPS_API_KEY', '');

      (global.fetch as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({
          ok: true,
          json: async () => [],
        })
        .mockResolvedValueOnce({
          ok: true,
          json: async () => ({ features: [] }),
        });

      const result = await geocodeLocation('nowhere at all xyz');

      expect(result).toBeNull();
    });
  });
});
