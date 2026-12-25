import { describe, expect, test } from 'vitest';
import {
  encodePolyline,
  decodePolyline,
  simplifyPolyline,
  encodeRouteDebugPayload,
  decodeRouteDebugPayload,
  buildDebugShareUrl,
  parseDebugFromUrlHash,
  buildRouteDebugPayload,
  type RouteDebugPayloadV1,
} from './routeDebugEncoding';
import type { RouteOption } from '../types';

describe('Google Encoded Polyline', () => {
  test('round-trips a short path including negatives', () => {
    const points = [
      { lat: 38.5, lng: -120.2 },
      { lat: 40.7, lng: -120.95 },
      { lat: 43.252, lng: -126.453 },
    ];
    const encoded = encodePolyline(points);
    // Classic Google sample polyline for these coords.
    expect(encoded).toBe('_p~iF~ps|U_ulLnnqC_mqNvxq`@');
    const decoded = decodePolyline(encoded);
    expect(decoded).toHaveLength(3);
    for (let i = 0; i < points.length; i++) {
      expect(decoded[i].lat).toBeCloseTo(points[i].lat, 5);
      expect(decoded[i].lng).toBeCloseTo(points[i].lng, 5);
    }
  });

  test('handles single point and empty path', () => {
    expect(encodePolyline([])).toBe('');
    expect(decodePolyline('')).toEqual([]);
    const one = [{ lat: -32.12345, lng: 116.54321 }];
    const decoded = decodePolyline(encodePolyline(one));
    expect(decoded).toHaveLength(1);
    expect(decoded[0].lat).toBeCloseTo(-32.12345, 5);
    expect(decoded[0].lng).toBeCloseTo(116.54321, 5);
  });

  test('preserves precision near 1e-5', () => {
    const points = [
      { lat: 32.7157, lng: -117.1611 },
      { lat: 32.71571, lng: -117.16112 },
      { lat: 33.0, lng: -116.5 },
    ];
    const decoded = decodePolyline(encodePolyline(points));
    for (let i = 0; i < points.length; i++) {
      expect(decoded[i].lat).toBeCloseTo(points[i].lat, 4);
      expect(decoded[i].lng).toBeCloseTo(points[i].lng, 4);
    }
  });
});

describe('Douglas-Peucker simplifyPolyline', () => {
  test('drops collinear midpoints within tolerance', () => {
    const points = [
      { lat: 0, lng: 0 },
      { lat: 0.00005, lng: 0.00005 }, // ~7 m offset — within ~25 m
      { lat: 0.001, lng: 0.001 },
    ];
    const simplified = simplifyPolyline(points, 25);
    expect(simplified.length).toBeLessThan(points.length);
    expect(simplified[0]).toEqual(points[0]);
    expect(simplified[simplified.length - 1]).toEqual(points[points.length - 1]);
  });

  test('keeps sharp corners', () => {
    const points = [
      { lat: 0, lng: 0 },
      { lat: 0, lng: 0.01 },
      { lat: 0.01, lng: 0.01 },
    ];
    const simplified = simplifyPolyline(points, 15);
    expect(simplified).toHaveLength(3);
  });
});

function samplePayload(overrides: Partial<RouteDebugPayloadV1> = {}): RouteDebugPayloadV1 {
  return {
    v: 1,
    sha: 'abc1234',
    o: { n: 'Hooleys', lat: 32.74, lng: -116.94 },
    d: { n: 'Wynola', lat: 33.1, lng: -116.65 },
    opt: {
      i: 0,
      t: 'via Lyons Valley Rd & CA-79',
      km: 91.9,
      mi: 57.1,
      tw: 3.2,
      fw: 0,
      ah: true,
    },
    poly: encodePolyline([
      { lat: 32.74, lng: -116.94 },
      { lat: 32.8, lng: -116.8 },
      { lat: 33.1, lng: -116.65 },
    ]),
    pins: [
      { lat: 32.8, lng: -116.8, r: 'divergence', rd: 'Lyons Valley Rd' },
      { lat: 32.95, lng: -116.72, r: 'canyon-lock', rd: 'Japatul Valley Rd' },
    ],
    rds: ['Lyons Valley Rd', 'CA-79'],
    av: ['CA-94'],
    via: [{ n: 'Barona', lat: 32.95, lng: -116.85 }],
    gm: { ah: true, at: true },
    ...overrides,
  };
}

describe('route debug payload encode/decode', () => {
  test('round-trips CT1 token', () => {
    const payload = samplePayload();
    const token = encodeRouteDebugPayload(payload);
    expect(token.startsWith('CT1.')).toBe(true);
    const decoded = decodeRouteDebugPayload(token);
    expect(decoded).toEqual(payload);
  });

  test('buildDebugShareUrl embeds #route=CT1....', () => {
    const payload = samplePayload();
    const url = buildDebugShareUrl(payload, 'https://example.com/canyon/');
    expect(url).toMatch(/^https:\/\/example\.com\/canyon\/#route=CT1\./);
    const hash = '#' + url.split('#')[1];
    expect(parseDebugFromUrlHash(hash)?.opt.t).toBe(payload.opt.t);
  });

  test('parseDebugFromUrlHash accepts raw CT1 token paste', () => {
    const token = encodeRouteDebugPayload(samplePayload());
    expect(parseDebugFromUrlHash(token)?.sha).toBe('abc1234');
    expect(parseDebugFromUrlHash(`#route=${token}`)?.sha).toBe('abc1234');
  });

  test('keeps payload compact for a ~60–100 mi corridor', () => {
    // Simulate a long canyon polyline (~800 points → simplify → encode).
    const dense: { lat: number; lng: number }[] = [];
    for (let i = 0; i < 800; i++) {
      const t = i / 799;
      dense.push({
        lat: 32.74 + t * 0.36 + Math.sin(i / 7) * 0.002,
        lng: -116.94 + t * 0.29 + Math.cos(i / 9) * 0.002,
      });
    }
    const simplified = simplifyPolyline(dense, 20);
    const payload = samplePayload({
      poly: encodePolyline(simplified),
      pins: Array.from({ length: 9 }, (_, i) => ({
        lat: 32.74 + i * 0.04,
        lng: -116.94 + i * 0.03,
        r: i % 2 === 0 ? 'divergence' : 'canyon-lock',
        rd: `Road ${i}`,
      })),
    });
    const token = encodeRouteDebugPayload(payload);
    const shareUrl = buildDebugShareUrl(payload, 'https://example.com/');
    expect(token.length).toBeLessThan(4500);
    expect(shareUrl.length).toBeLessThan(6000);
  });

  test('rejects corrupt / invalid / unknown-version tokens gracefully', () => {
    expect(decodeRouteDebugPayload('')).toBeNull();
    expect(decodeRouteDebugPayload('CT1.%%%')).toBeNull();
    expect(decodeRouteDebugPayload('CT1.not-valid-base64!!!')).toBeNull();
    expect(decodeRouteDebugPayload('CT2.aaaa')).toBeNull();
    expect(parseDebugFromUrlHash('#route=garbage')).toBeNull();
    expect(parseDebugFromUrlHash('#other=stuff')).toBeNull();

    // Valid base64url JSON but wrong schema version.
    const badVersion = btoa(JSON.stringify({ v: 99, o: {}, d: {} }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(decodeRouteDebugPayload(`CT1.${badVersion}`)).toBeNull();

    // Missing required fields.
    const incomplete = btoa(JSON.stringify({ v: 1, sha: 'x' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');
    expect(decodeRouteDebugPayload(`CT1.${incomplete}`)).toBeNull();
  });

  test('buildRouteDebugPayload assembles from a live RouteOption', () => {
    const option: RouteOption = {
      name: 'via Lyons Valley Rd',
      distance: 91.9,
      duration: 96,
      totalTwistiness: 3.2,
      freewayPct: 1.5,
      avoidHighways: true,
      prominentRoads: ['Lyons Valley Rd', 'CA-79'],
      pathGeometry: [
        { lat: 32.74, lon: -116.94 },
        { lat: 32.8, lon: -116.8 },
        { lat: 33.1, lon: -116.65 },
      ],
      waypoints: [
        {
          id: '1',
          location: 'Lyons Valley Rd',
          description: 'divergence pin',
          checked: true,
          type: 'strategic_routing',
          coordinates: { lat: 32.8, lon: -116.8 },
          pinReason: 'divergence',
        },
      ],
    };
    const payload = buildRouteDebugPayload({
      option,
      optionIndex: 0,
      originName: 'Hooleys',
      origin: { lat: 32.74, lon: -116.94 },
      destinationName: 'Wynola',
      destination: { lat: 33.1, lon: -116.65 },
      avoidRoads: ['CA-94'],
      viaStops: [{ label: 'Barona', coordinates: { lat: 32.95, lon: -116.85 } }],
      sha: 'deadbeef',
    });
    expect(payload.v).toBe(1);
    expect(payload.sha).toBe('deadbeef');
    expect(payload.o.n).toBe('Hooleys');
    expect(payload.d.n).toBe('Wynola');
    expect(payload.opt.t).toContain('Lyons');
    expect(payload.opt.ah).toBe(true);
    expect(payload.opt.fw).toBeCloseTo(1.5);
    expect(payload.pins[0].r).toBe('divergence');
    expect(payload.pins[0].rd).toBe('Lyons Valley Rd');
    expect(payload.rds).toEqual(['Lyons Valley Rd', 'CA-79']);
    expect(payload.av).toEqual(['CA-94']);
    expect(payload.via?.[0].n).toBe('Barona');
    expect(decodePolyline(payload.poly).length).toBeGreaterThanOrEqual(2);
  });
});
