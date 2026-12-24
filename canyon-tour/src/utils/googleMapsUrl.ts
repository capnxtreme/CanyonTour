/**
 * Google Maps Directions Universal URL builder.
 *
 * Docs (2026): https://www.google.com/maps/dir/?api=1&origin=...&destination=...
 *   &waypoints=lat,lon|lat,lon&travelmode=driving&avoid=highways
 *
 * `avoid` accepts comma-separated: highways, tolls, ferries.
 */

export type MapsWaypoint = string | { lat: number; lon: number };

export interface GoogleMapsDirUrlOptions {
  origin: string;
  destination: string;
  waypoints?: MapsWaypoint[];
  travelmode?: 'driving' | 'walking' | 'bicycling' | 'transit';
  avoidHighways?: boolean;
  avoidTolls?: boolean;
  avoidFerries?: boolean;
}

function formatWaypoint(wp: MapsWaypoint): string {
  if (typeof wp === 'string') return wp;
  return `${wp.lat},${wp.lon}`;
}

/**
 * Build an official Google Maps Universal Directions URL.
 * Scenic/twisty routes should pass avoidHighways=true so Google stays off freeways.
 */
export function buildGoogleMapsDirUrl(options: GoogleMapsDirUrlOptions): string {
  const params = new URLSearchParams();
  params.set('api', '1');
  params.set('origin', options.origin);
  params.set('destination', options.destination);
  params.set('travelmode', options.travelmode ?? 'driving');

  if (options.waypoints && options.waypoints.length > 0) {
    params.set('waypoints', options.waypoints.map(formatWaypoint).join('|'));
  }

  const avoid: string[] = [];
  if (options.avoidHighways) avoid.push('highways');
  if (options.avoidTolls) avoid.push('tolls');
  if (options.avoidFerries) avoid.push('ferries');
  if (avoid.length > 0) {
    params.set('avoid', avoid.join(','));
  }

  return `https://www.google.com/maps/dir/?${params.toString()}`;
}
