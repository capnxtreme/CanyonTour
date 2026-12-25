/**
 * Display helpers for route cards: US miles, duration, waypoint pluralization.
 * Distances elsewhere in the app are stored in kilometers.
 */

const KM_PER_MILE = 1.609344;

export function kmToMiles(km: number): number {
  return km / KM_PER_MILE;
}

/** e.g. `57.1 mi` — one decimal when ≥10 mi would still look clean at one. */
export function formatMiles(km: number | undefined | null): string | null {
  if (km == null || !Number.isFinite(km)) return null;
  const miles = kmToMiles(km);
  const rounded = miles >= 100 ? miles.toFixed(0) : miles.toFixed(1);
  return `${rounded} mi`;
}

export function formatDuration(minutes: number | undefined | null): string | null {
  if (minutes == null || !Number.isFinite(minutes)) return null;
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const mins = total % 60;
  if (hours <= 0) return `${mins}m`;
  return `${hours}h ${mins}m`;
}

export function formatWaypointCount(count: number): string {
  const n = Math.max(0, Math.floor(count));
  return n === 1 ? '1 waypoint' : `${n} waypoints`;
}

/** Card subtitle: `6 waypoints · 57.1 mi · 1h 36m · twist 2.4` (skips missing parts). */
export function formatRouteStats(options: {
  waypointCount?: number;
  distanceKm?: number | null;
  durationMinutes?: number | null;
  twistiness?: number | null;
}): string {
  const parts: string[] = [];
  if (options.waypointCount !== undefined) {
    parts.push(formatWaypointCount(options.waypointCount));
  }
  const miles = formatMiles(options.distanceKm ?? null);
  if (miles) parts.push(miles);
  const duration = formatDuration(options.durationMinutes ?? null);
  if (duration) parts.push(duration);
  if (options.twistiness != null && Number.isFinite(options.twistiness)) {
    parts.push(`twist ${options.twistiness.toFixed(1)}`);
  }
  return parts.join(' · ');
}
