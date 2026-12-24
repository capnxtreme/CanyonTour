import { buildGoogleMapsDirUrl } from './googleMapsUrl';

describe('buildGoogleMapsDirUrl', () => {
  test('builds Universal URL with waypoints and avoid=highways', () => {
    const url = buildGoogleMapsDirUrl({
      origin: '32.7435,-116.9355',
      destination: '33.0985,-116.6445',
      waypoints: [
        { lat: 32.72, lon: -116.78 },
        { lat: 33.09, lon: -116.62 },
      ],
      avoidHighways: true,
      travelmode: 'driving',
    });

    expect(url.startsWith('https://www.google.com/maps/dir/?')).toBe(true);
    const params = new URL(url).searchParams;
    expect(params.get('api')).toBe('1');
    expect(params.get('origin')).toBe('32.7435,-116.9355');
    expect(params.get('destination')).toBe('33.0985,-116.6445');
    expect(params.get('travelmode')).toBe('driving');
    expect(params.get('waypoints')).toBe('32.72,-116.78|33.09,-116.62');
    expect(params.get('avoid')).toBe('highways');
  });

  test('omits avoid when highway avoidance is disabled', () => {
    const url = buildGoogleMapsDirUrl({
      origin: 'A',
      destination: 'B',
      avoidHighways: false,
    });
    const params = new URL(url).searchParams;
    expect(params.get('avoid')).toBeNull();
  });

  test('combines highways and tolls', () => {
    const url = buildGoogleMapsDirUrl({
      origin: 'A',
      destination: 'B',
      avoidHighways: true,
      avoidTolls: true,
    });
    expect(new URL(url).searchParams.get('avoid')).toBe('highways,tolls');
  });
});
