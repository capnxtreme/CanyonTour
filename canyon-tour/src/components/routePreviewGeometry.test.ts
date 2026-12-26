import {
  buildRoutePreviewView,
  LOOP_ENDPOINT_MERGE_METERS,
  shouldMergeLoopEndpoints,
} from './routePreviewGeometry';

describe('shouldMergeLoopEndpoints', () => {
  const meetup = { lat: 32.7371474, lon: -116.939942 };

  test('merges when start and end are the same scenic-loop meetup', () => {
    expect(shouldMergeLoopEndpoints(meetup, meetup)).toBe(true);
  });

  test('merges when start and end are within ~50 m', () => {
    // ~11 m north of meetup (still a loop pin).
    const near = { lat: meetup.lat + 0.0001, lon: meetup.lon };
    expect(shouldMergeLoopEndpoints(meetup, near)).toBe(true);
    expect(LOOP_ENDPOINT_MERGE_METERS).toBe(50);
  });

  test('keeps separate START/END when endpoints are far apart', () => {
    const destination = { lat: 32.85, lon: -116.7 };
    expect(shouldMergeLoopEndpoints(meetup, destination)).toBe(false);
  });

  test('does not merge when either endpoint is missing', () => {
    expect(shouldMergeLoopEndpoints(meetup, null)).toBe(false);
    expect(shouldMergeLoopEndpoints(null, meetup)).toBe(false);
    expect(shouldMergeLoopEndpoints(undefined, undefined)).toBe(false);
  });
});

describe('buildRoutePreviewView', () => {
  test('returns null for empty input', () => {
    expect(buildRoutePreviewView([])).toBeNull();
  });

  test('projects points inside the SVG bounds', () => {
    const view = buildRoutePreviewView([
      { lat: 32.7, lon: -116.9 },
      { lat: 32.75, lon: -116.8 },
      { lat: 32.72, lon: -116.85 },
    ]);
    expect(view).not.toBeNull();
    const { WIDTH, HEIGHT, project } = view!;

    const a = project({ lat: 32.7, lon: -116.9 });
    const b = project({ lat: 32.75, lon: -116.8 });

    expect(a.x).toBeGreaterThanOrEqual(0);
    expect(a.x).toBeLessThanOrEqual(WIDTH);
    expect(a.y).toBeGreaterThanOrEqual(0);
    expect(a.y).toBeLessThanOrEqual(HEIGHT);
    expect(b.x).toBeGreaterThan(a.x); // east is to the right
    expect(b.y).toBeLessThan(a.y); // north is up (smaller y)
  });

  test('handles a single point without NaN', () => {
    const view = buildRoutePreviewView([{ lat: 33.0, lon: -117.0 }]);
    expect(view).not.toBeNull();
    const p = view!.project({ lat: 33.0, lon: -117.0 });
    expect(Number.isFinite(p.x)).toBe(true);
    expect(Number.isFinite(p.y)).toBe(true);
  });
});
