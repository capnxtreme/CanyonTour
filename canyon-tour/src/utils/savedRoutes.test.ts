/** @vitest-environment jsdom */
import { getSavedRoutes, saveRoute, deleteSavedRoute, renameSavedRoute } from './savedRoutes';

describe('savedRoutes', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  test('starts empty', () => {
    expect(getSavedRoutes()).toEqual([]);
  });

  test('saves and retrieves a route without wazeUrl', () => {
    const saved = saveRoute({
      name: 'via Lyons Valley Rd: Jamul → Descanso',
      start: 'Jamul, CA',
      end: 'Descanso, CA',
      waypointLocations: ['Lyons Valley Road', 'Japatul Valley Road'],
      routeUrl: 'https://www.google.com/maps/dir/a/b',
    });

    const routes = getSavedRoutes();
    expect(routes).toHaveLength(1);
    expect(routes[0].id).toBe(saved.id);
    expect(routes[0].name).toBe('via Lyons Valley Rd: Jamul → Descanso');
    expect(routes[0].waypointLocations).toHaveLength(2);
    expect(routes[0].savedAt).toBeTruthy();
    expect(routes[0].wazeUrl).toBeUndefined();
    expect(JSON.stringify(routes[0])).not.toContain('waze');
  });

  test('reads legacy localStorage entries that still have wazeUrl', () => {
    localStorage.setItem(
      'canyon-tour-saved-routes',
      JSON.stringify([
        {
          id: 'route-legacy',
          name: 'legacy',
          start: 'a',
          end: 'b',
          waypointLocations: [],
          routeUrl: 'https://maps.example/legacy',
          wazeUrl: 'https://waze.com/ul?q=Descanso',
          savedAt: '2024-01-01T00:00:00.000Z',
        },
      ])
    );

    const routes = getSavedRoutes();
    expect(routes).toHaveLength(1);
    expect(routes[0].routeUrl).toBe('https://maps.example/legacy');
    expect(routes[0].wazeUrl).toBe('https://waze.com/ul?q=Descanso');
  });

  test('newest routes come first', () => {
    saveRoute({ name: 'first', start: 'a', end: 'b', waypointLocations: [], routeUrl: 'u1' });
    saveRoute({ name: 'second', start: 'c', end: 'd', waypointLocations: [], routeUrl: 'u2' });

    const routes = getSavedRoutes();
    expect(routes.map(r => r.name)).toEqual(['second', 'first']);
  });

  test('deletes a route by id', () => {
    const keep = saveRoute({ name: 'keep', start: 'a', end: 'b', waypointLocations: [], routeUrl: 'u1' });
    const remove = saveRoute({ name: 'remove', start: 'c', end: 'd', waypointLocations: [], routeUrl: 'u2' });

    const remaining = deleteSavedRoute(remove.id);
    expect(remaining).toHaveLength(1);
    expect(remaining[0].id).toBe(keep.id);
    expect(getSavedRoutes()).toHaveLength(1);
  });

  test('renames a route by id', () => {
    const saved = saveRoute({ name: 'old name', start: 'a', end: 'b', waypointLocations: [], routeUrl: 'u' });

    const updated = renameSavedRoute(saved.id, '  Sunday Canyon Run  ');
    expect(updated[0].name).toBe('Sunday Canyon Run');
    expect(getSavedRoutes()[0].name).toBe('Sunday Canyon Run');
  });

  test('ignores rename to empty name', () => {
    const saved = saveRoute({ name: 'keep me', start: 'a', end: 'b', waypointLocations: [], routeUrl: 'u' });

    const updated = renameSavedRoute(saved.id, '   ');
    expect(updated[0].name).toBe('keep me');
  });

  test('survives corrupted storage gracefully', () => {
    localStorage.setItem('canyon-tour-saved-routes', 'not-json{');
    expect(getSavedRoutes()).toEqual([]);
  });
});
