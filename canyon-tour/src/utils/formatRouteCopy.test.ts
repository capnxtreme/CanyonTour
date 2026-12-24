import {
  formatDuration,
  formatMiles,
  formatRouteStats,
  formatWaypointCount,
  kmToMiles,
} from './formatRouteCopy';

describe('formatRouteCopy', () => {
  test('converts kilometers to miles', () => {
    expect(kmToMiles(1.609344)).toBeCloseTo(1, 5);
    expect(kmToMiles(91.9)).toBeCloseTo(57.1, 1);
  });

  test('formats miles with one decimal by default', () => {
    expect(formatMiles(91.9)).toBe('57.1 mi');
    expect(formatMiles(16.09344)).toBe('10.0 mi');
    expect(formatMiles(null)).toBeNull();
  });

  test('formats duration as hours and minutes', () => {
    expect(formatDuration(96)).toBe('1h 36m');
    expect(formatDuration(45)).toBe('45m');
    expect(formatDuration(undefined)).toBeNull();
  });

  test('pluralizes waypoints', () => {
    expect(formatWaypointCount(0)).toBe('0 waypoints');
    expect(formatWaypointCount(1)).toBe('1 waypoint');
    expect(formatWaypointCount(6)).toBe('6 waypoints');
  });

  test('builds a card stats line', () => {
    expect(
      formatRouteStats({
        waypointCount: 6,
        distanceKm: 91.9,
        durationMinutes: 96,
      })
    ).toBe('6 waypoints · 57.1 mi · 1h 36m');

    expect(
      formatRouteStats({
        waypointCount: 1,
        distanceKm: 16.09344,
      })
    ).toBe('1 waypoint · 10.0 mi');
  });
});
