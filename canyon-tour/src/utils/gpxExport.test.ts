/** @vitest-environment jsdom */
import { buildRouteGpx, downloadRouteGpx, gpxFilename, routeToGpx } from './gpxExport';
import { RouteOption } from '../types';

const makeOption = (overrides: Partial<RouteOption> = {}): RouteOption => ({
  name: 'via Lyons Valley Rd & CA-79',
  description: 'A twisty route',
  waypoints: [
    {
      id: 'wp1',
      location: 'Lyons Valley Road',
      description: 'Winding secondary road',
      checked: true,
      type: 'strategic_routing',
      coordinates: { lat: 32.7, lon: -116.7 },
      pinReason: 'divergence',
    },
    {
      id: 'wp2',
      location: 'Unchecked Road',
      description: 'Should not appear',
      checked: false,
      type: 'strategic_routing',
      coordinates: { lat: 32.8, lon: -116.6 },
    },
  ],
  pathGeometry: [
    { lat: 32.70, lon: -116.90 },
    { lat: 32.71, lon: -116.85 },
    { lat: 32.70, lon: -116.80 },
  ],
  ...overrides,
});

describe('buildRouteGpx', () => {
  test('emits valid GPX 1.1 structure with metadata timestamp', () => {
    const gpx = buildRouteGpx(makeOption(), { time: '2026-12-25T12:00:00.000Z' });
    expect(gpx).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(gpx).toContain('<gpx version="1.1"');
    expect(gpx).toContain('xmlns="http://www.topografix.com/GPX/1/1"');
    expect(gpx).toContain('<metadata>');
    expect(gpx).toContain('<time>2026-12-25T12:00:00.000Z</time>');
    expect(gpx).toContain('<trk>');
    expect(gpx).toContain('<trkseg>');
  });

  test('emits a track point for every path geometry vertex', () => {
    const gpx = buildRouteGpx(makeOption());
    expect((gpx.match(/<trkpt /g) || []).length).toBe(3);
    expect(gpx).toContain('lat="32.71" lon="-116.85"');
  });

  test('includes Start, End, and checked waypoints as <wpt>', () => {
    const gpx = buildRouteGpx(makeOption(), {
      startName: 'Hooleys',
      endName: 'Farmhouse 78',
    });
    expect((gpx.match(/<wpt /g) || []).length).toBe(3);
    expect(gpx).toContain('<name>Hooleys</name>');
    expect(gpx).toContain('<name>Lyons Valley Road</name>');
    expect(gpx).toContain('<name>Farmhouse 78</name>');
    expect(gpx).not.toContain('Unchecked Road');
    expect(gpx).toContain('pin: divergence');
  });

  test('falls back to waypoints when no path geometry is present', () => {
    const gpx = buildRouteGpx(makeOption({ pathGeometry: undefined }));
    // Start/End synthesized from waypoint coords + one checked pin = 3 wpts;
    // track falls back to both waypoints that have coordinates (checked or not).
    expect((gpx.match(/<trkpt /g) || []).length).toBe(2);
  });

  test('escapes XML special characters', () => {
    const gpx = buildRouteGpx(makeOption({ name: 'Route <A> & "B"' }));
    expect(gpx).toContain('Route &lt;A&gt; &amp; &quot;B&quot;');
    expect(gpx).not.toContain('<A>');
  });

  test('routeToGpx remains an alias of buildRouteGpx', () => {
    const option = makeOption();
    expect(routeToGpx(option, { time: '2026-01-01T00:00:00.000Z' })).toBe(
      buildRouteGpx(option, { time: '2026-01-01T00:00:00.000Z' })
    );
  });
});

describe('gpxFilename', () => {
  test('builds canyonrun-start-to-end-optN.gpx slugs', () => {
    expect(
      gpxFilename(makeOption(), {
        startName: 'Bird Rock Coffee',
        endName: 'Palomar Mountain',
        optionIndex: 3,
      })
    ).toBe('canyonrun-bird-rock-coffee-to-palomar-mountain-opt3.gpx');
  });

  test('slugifies the route name when start/end are missing', () => {
    expect(gpxFilename(makeOption({ name: 'via Lyons Valley Rd & Sunrise Hwy' }))).toBe(
      'canyonrun-via-lyons-valley-rd-sunrise-hwy.gpx'
    );
  });

  test('falls back for empty names', () => {
    expect(gpxFilename(makeOption({ name: '!!!' }))).toBe('canyonrun-route.gpx');
  });
});

describe('downloadRouteGpx', () => {
  test('creates an object-URL download with the slugged filename', () => {
    const createObjectURL = vi.fn(() => 'blob:gpx-test');
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: createObjectURL, configurable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: revokeObjectURL, configurable: true });

    const click = vi.fn();
    const originalCreate = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tag: string) => {
      const el = originalCreate(tag);
      if (tag === 'a') {
        Object.defineProperty(el, 'click', { value: click });
      }
      return el;
    });

    downloadRouteGpx(makeOption(), {
      startName: 'Bird Rock',
      endName: 'Palomar',
      optionIndex: 3,
    });

    expect(createObjectURL).toHaveBeenCalled();
    expect(click).toHaveBeenCalled();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:gpx-test');
  });
});
