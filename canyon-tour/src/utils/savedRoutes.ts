/**
 * Saved routes persistence (localStorage). Stores the shareable output of a
 * generated route so it can be reloaded without re-running discovery.
 */

export interface SavedRoute {
  id: string;
  name: string;
  start: string;
  end: string;
  waypointLocations: string[];
  routeUrl: string;
  /**
   * Legacy field from older saves. Waze deep links do not support multi-
   * waypoint routes, so new saves omit this. Still accepted when reading
   * older localStorage entries.
   */
  wazeUrl?: string;
  savedAt: string; // ISO timestamp
}

const STORAGE_KEY = 'canyon-tour-saved-routes';

function normalizeSavedRoute(raw: unknown): SavedRoute | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    typeof r.name !== 'string' ||
    typeof r.start !== 'string' ||
    typeof r.end !== 'string' ||
    typeof r.routeUrl !== 'string' ||
    typeof r.savedAt !== 'string'
  ) {
    return null;
  }
  const waypointLocations = Array.isArray(r.waypointLocations)
    ? r.waypointLocations.filter((w): w is string => typeof w === 'string')
    : [];
  const normalized: SavedRoute = {
    id: r.id,
    name: r.name,
    start: r.start,
    end: r.end,
    waypointLocations,
    routeUrl: r.routeUrl,
    savedAt: r.savedAt,
  };
  // Preserve legacy wazeUrl if present so older entries round-trip cleanly,
  // but never require it for new saves.
  if (typeof r.wazeUrl === 'string') {
    normalized.wazeUrl = r.wazeUrl;
  }
  return normalized;
}

export function getSavedRoutes(): SavedRoute[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map(normalizeSavedRoute)
      .filter((route): route is SavedRoute => route !== null);
  } catch {
    return [];
  }
}

export function saveRoute(route: Omit<SavedRoute, 'id' | 'savedAt'>): SavedRoute {
  // New saves omit legacy `wazeUrl` even if a caller still passes it.
  const saved: SavedRoute = {
    name: route.name,
    start: route.start,
    end: route.end,
    waypointLocations: route.waypointLocations,
    routeUrl: route.routeUrl,
    // Date.now() alone can collide for rapid saves; UUID guarantees uniqueness.
    id: `route-${crypto.randomUUID()}`,
    savedAt: new Date().toISOString(),
  };
  const routes = getSavedRoutes();
  routes.unshift(saved);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(routes));
  return saved;
}

export function deleteSavedRoute(id: string): SavedRoute[] {
  const routes = getSavedRoutes().filter(route => route.id !== id);
  localStorage.setItem(STORAGE_KEY, JSON.stringify(routes));
  return routes;
}

export function renameSavedRoute(id: string, name: string): SavedRoute[] {
  const trimmed = name.trim();
  const routes = getSavedRoutes().map(route =>
    route.id === id && trimmed.length > 0 ? { ...route, name: trimmed } : route
  );
  localStorage.setItem(STORAGE_KEY, JSON.stringify(routes));
  return routes;
}
