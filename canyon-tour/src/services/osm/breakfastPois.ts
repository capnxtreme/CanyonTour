/**
 * Lightweight Overpass helpers for local breakfast / coffee destinations.
 * Filtering and ranking are name-based only for chain exclusion — never used
 * to prefer specific scenic roads or regions.
 */
import { Coordinates } from '../../types';
import { calculateDistance } from '../../utils/routing/geoUtils';
import { executeHedgedOverpassQuery } from './osmClient';

/** Search radius around each canyon apex for breakfast/coffee POIs (meters). */
export const BREAKFAST_POI_RADIUS_METERS = 10_000;

/**
 * Cap apex centers in one POI Overpass round-trip. 9 corridors × 10 km circles
 * across a metro foothills belt is a heavy multi-around query; 6 is enough for
 * the first discovery page plus a spare.
 */
export const MAX_BREAKFAST_POI_CENTERS = 6;

/** Collapse apexes closer than this (meters) before querying Overpass. */
export const BREAKFAST_POI_CENTER_DEDUPE_METERS = 4_000;

/** Default Overpass server timeout for the tiny batched POI query. */
const POI_SERVER_TIMEOUT_SECONDS = 25;

/**
 * Mega-chains / convenience / gas — excluded so discovery finishes at real
 * local cafés and diners (case-insensitive substring match on `name`).
 */
export const CHAIN_NAME_BLOCKLIST = [
  'starbucks',
  "mcdonald's",
  'mcdonalds',
  'burger king',
  "wendy's",
  'wendys',
  'taco bell',
  'subway',
  "dunkin'",
  'dunkin',
  'jack in the box',
  "carl's jr",
  'carls jr',
  'kfc',
  "domino's",
  'dominos',
  'pizza hut',
  'panda express',
  'chipotle',
  'panera',
  "denny's",
  'dennys',
  'ihop',
  'waffle house',
  'circle k',
  '7-eleven',
  '7 eleven',
  'chevron',
  'shell',
  'arco',
  'mobil',
] as const;

export type BreakfastPoiKind = 'cafe' | 'bakery' | 'restaurant' | 'diner' | 'coffee_shop';

export interface BreakfastPoi {
  id: string;
  name: string;
  coordinates: Coordinates;
  amenity?: string;
  shop?: string;
  cuisine?: string;
  openingHours?: string;
  website?: string;
  addrStreet?: string;
  addrCity?: string;
  addrHousenumber?: string;
  /** OSM `addr:country` when present (ISO or name) — used by border guard. */
  addrCountry?: string;
  kind: BreakfastPoiKind;
}

export interface RankedBreakfastPoi extends BreakfastPoi {
  score: number;
  distanceMeters: number;
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, ' ');
}

/** True when the OSM name matches a known mega-chain / fast-food brand. */
export function isBlockedChainName(name: string): boolean {
  const n = normalizeName(name);
  if (!n) return true;
  return CHAIN_NAME_BLOCKLIST.some(blocked => n === blocked || n.includes(blocked));
}

function inferKind(tags: Record<string, string | undefined>): BreakfastPoiKind | null {
  const amenity = (tags.amenity || '').toLowerCase();
  const shop = (tags.shop || '').toLowerCase();
  if (amenity === 'fast_food') return null;
  if (amenity === 'cafe') return 'cafe';
  if (amenity === 'bakery' || shop === 'bakery') return 'bakery';
  if (shop === 'coffee') return 'coffee_shop';
  if (amenity === 'restaurant') {
    const cuisine = (tags.cuisine || '').toLowerCase();
    if (/\bdiner\b/.test(cuisine)) return 'diner';
    return 'restaurant';
  }
  return null;
}

/**
 * Accept only named local breakfast/coffee spots — never fast_food, never
 * drive-thrus, never mega-chains.
 */
export function isQualifyingBreakfastPoi(tags: Record<string, string | undefined>): boolean {
  const name = tags.name?.trim();
  if (!name) return false;
  if (isBlockedChainName(name)) return false;

  const amenity = (tags.amenity || '').toLowerCase();
  if (amenity === 'fast_food') return false;
  if ((tags.drive_through || tags.drive_thru || '').toLowerCase() === 'yes') return false;

  return inferKind(tags) !== null;
}

/** Score morning/local cues — higher is better. Pure OSM-tag logic. */
export function scoreBreakfastPoi(poi: BreakfastPoi): number {
  let score = 0;
  if (poi.kind === 'cafe' || poi.kind === 'coffee_shop') score += 40;
  if (poi.kind === 'bakery') score += 35;
  if (poi.kind === 'diner') score += 30;
  if (poi.kind === 'restaurant') score += 12;

  const cuisine = (poi.cuisine || '').toLowerCase();
  if (/\b(breakfast|brunch|pancake|coffee|bakery|diner|cafe|american)\b/.test(cuisine)) {
    score += 25;
  }

  if (poi.openingHours) score += 8;
  if (poi.website) score += 6;
  if (poi.addrStreet) score += 10;
  if (poi.addrCity) score += 4;

  return score;
}

export function formatBreakfastDestinationLabel(poi: BreakfastPoi): string {
  const town = poi.addrCity?.trim();
  if (town) return `${poi.name}, ${town}, CA`;
  return poi.name;
}

/** Compact card badge: café name + optional town. */
export function formatBreakfastCardBadge(poi: BreakfastPoi): string {
  const town = poi.addrCity?.trim();
  return town ? `☕ ${poi.name} · ${town}` : `☕ ${poi.name}`;
}

/**
 * Rank POIs near a canyon apex: morning/local score first, then closer wins.
 * Soft distance decay beyond ~8 km so remote apexes still get a nearby pick.
 */
export function rankBreakfastPoisNear(
  apex: Coordinates,
  pois: BreakfastPoi[],
  options?: { maxDistanceMeters?: number }
): RankedBreakfastPoi[] {
  const maxDistance = options?.maxDistanceMeters ?? 12_000;
  const ranked: RankedBreakfastPoi[] = [];

  for (const poi of pois) {
    const distanceMeters = calculateDistance(apex, poi.coordinates);
    if (distanceMeters > maxDistance) continue;
    const base = scoreBreakfastPoi(poi);
    const distancePenalty = distanceMeters / 500; // ~2 pts per km
    ranked.push({
      ...poi,
      distanceMeters,
      score: base - distancePenalty,
    });
  }

  ranked.sort((a, b) => b.score - a.score || a.distanceMeters - b.distanceMeters);
  return ranked;
}

/** Best breakfast/coffee near an apex, or null when nothing qualifies. */
export function pickBestBreakfastNear(
  apex: Coordinates,
  pois: BreakfastPoi[],
  options?: { maxDistanceMeters?: number }
): RankedBreakfastPoi | null {
  return rankBreakfastPoisNear(apex, pois, options)[0] ?? null;
}

/**
 * Keep the first N apexes after dropping near-duplicates. Pure geometry —
 * never prefers a town or café by name.
 */
export function selectBreakfastPoiCenters(
  centers: Coordinates[],
  options?: {
    maxCenters?: number;
    dedupeMeters?: number;
  }
): Coordinates[] {
  const maxCenters = options?.maxCenters ?? MAX_BREAKFAST_POI_CENTERS;
  const dedupeMeters = options?.dedupeMeters ?? BREAKFAST_POI_CENTER_DEDUPE_METERS;
  const selected: Coordinates[] = [];
  for (const center of centers) {
    if (selected.length >= maxCenters) break;
    const tooClose = selected.some(
      existing => calculateDistance(existing, center) < dedupeMeters
    );
    if (tooClose) continue;
    selected.push(center);
  }
  return selected;
}

/**
 * One batched Overpass query: small circles around each canyon apex.
 * Nodes + ways (centroids from first tagged node) with a real `name`.
 * Centers are deduped + capped so 3+ hrs discovery never asks for a
 * mega multi-around dump across an entire metro foothills belt.
 */
export function buildBreakfastPoiOverpassQuery(
  centers: Coordinates[],
  radiusMeters: number = BREAKFAST_POI_RADIUS_METERS
): string | null {
  const capped = selectBreakfastPoiCenters(centers);
  if (capped.length === 0) return null;

  const clauses = capped.flatMap(c => {
    const around = `(around:${Math.round(radiusMeters)},${c.lat},${c.lon})`;
    return [
      `node["amenity"~"^(cafe|restaurant|bakery)$"]["name"]${around};`,
      `node["shop"~"^(bakery|coffee)$"]["name"]${around};`,
      `way["amenity"~"^(cafe|restaurant|bakery)$"]["name"]${around};`,
      `way["shop"~"^(bakery|coffee)$"]["name"]${around};`,
    ];
  });

  return `[out:json][timeout:${POI_SERVER_TIMEOUT_SECONDS}];
(
  ${clauses.join('\n  ')}
);
out center;`;
}

function elementToPoi(element: any): BreakfastPoi | null {
  if (!element || !element.tags) return null;
  const tags = element.tags as Record<string, string | undefined>;
  if (!isQualifyingBreakfastPoi(tags)) return null;
  const kind = inferKind(tags);
  if (!kind) return null;

  let lat: number | undefined;
  let lon: number | undefined;
  if (typeof element.lat === 'number' && typeof element.lon === 'number') {
    lat = element.lat;
    lon = element.lon;
  } else if (element.center && typeof element.center.lat === 'number') {
    lat = element.center.lat;
    lon = element.center.lon;
  }
  if (lat === undefined || lon === undefined) return null;

  const name = tags.name!.trim();
  return {
    id: `${element.type || 'n'}/${element.id}`,
    name,
    coordinates: { lat, lon },
    amenity: tags.amenity,
    shop: tags.shop,
    cuisine: tags.cuisine,
    openingHours: tags.opening_hours,
    website: tags.website || tags['contact:website'],
    addrStreet: tags['addr:street'],
    addrCity: tags['addr:city'] || tags['addr:town'] || tags['addr:place'],
    addrHousenumber: tags['addr:housenumber'],
    addrCountry: tags['addr:country'] || tags['addr:country_code'],
    kind,
  };
}

/** Parse Overpass JSON into deduped qualifying breakfast POIs. */
export function parseBreakfastPoisFromOsm(data: { elements?: any[] } | null): BreakfastPoi[] {
  if (!data?.elements?.length) return [];
  const byKey = new Map<string, BreakfastPoi>();
  for (const element of data.elements) {
    const poi = elementToPoi(element);
    if (!poi) continue;
    const key = `${normalizeName(poi.name)}@${poi.coordinates.lat.toFixed(4)},${poi.coordinates.lon.toFixed(4)}`;
    if (!byKey.has(key)) byKey.set(key, poi);
  }
  return [...byKey.values()];
}

/** Fetch + parse breakfast/coffee POIs near canyon apexes (hedged Overpass). */
export async function fetchBreakfastPoisNear(
  centers: Coordinates[],
  radiusMeters: number = BREAKFAST_POI_RADIUS_METERS
): Promise<BreakfastPoi[]> {
  const query = buildBreakfastPoiOverpassQuery(centers, radiusMeters);
  if (!query) return [];
  const data = await executeHedgedOverpassQuery(query);
  return parseBreakfastPoisFromOsm(data);
}
