/**
 * Keyless US-biased place / POI search via Nominatim + Photon.
 *
 * - Always scopes Nominatim to the US (`countrycodes=us`).
 * - Soft-biases with a viewbox / Photon lat/lon when a proximity point is known
 *   (browser geolocation or an already-chosen start coordinate).
 * - Falls back / merges Photon results (filtered to US) when Nominatim is weak
 *   on partial business names.
 * - Compact labels (e.g. "Hooleys, El Cajon, CA") for autocomplete display.
 */

import { formatCompactLocationLabel } from '../utils/formatLocationLabel';

export interface LocationSuggestion {
  label: string;
  lat: number;
  lon: number;
}

export interface LocationBias {
  lat: number;
  lon: number;
}

export interface LocationSearchOptions {
  bias?: LocationBias | null;
  limit?: number;
  signal?: AbortSignal;
}

/** Soft viewbox half-size in degrees (~100 km). Prefer nearby without hiding far US hits. */
export const VIEWBOX_HALF_DEG = 0.9;

const NOMINATIM_SEARCH = 'https://nominatim.openstreetmap.org/search';
const PHOTON_SEARCH = 'https://photon.komoot.io/api/';

export function buildViewbox(bias: LocationBias, halfDeg: number = VIEWBOX_HALF_DEG): string {
  // Nominatim viewbox: left,top,right,bottom = minLon,maxLat,maxLon,minLat
  const left = bias.lon - halfDeg;
  const right = bias.lon + halfDeg;
  const top = bias.lat + halfDeg;
  const bottom = bias.lat - halfDeg;
  return `${left},${top},${right},${bottom}`;
}

export function buildNominatimSearchUrl(
  query: string,
  options: { bias?: LocationBias | null; limit?: number } = {}
): string {
  const limit = options.limit ?? 5;
  const params = new URLSearchParams({
    format: 'json',
    // Structured address fields let POI labels keep street/neighborhood
    // disambiguation (Bird Rock Coffee → La Jolla Blvd, not downtown SD).
    addressdetails: '1',
    limit: String(limit),
    countrycodes: 'us',
    q: query,
  });
  if (options.bias) {
    params.set('viewbox', buildViewbox(options.bias));
    params.set('bounded', '0');
  }
  return `${NOMINATIM_SEARCH}?${params.toString()}`;
}

export function buildPhotonSearchUrl(
  query: string,
  options: { bias?: LocationBias | null; limit?: number } = {}
): string {
  const limit = options.limit ?? 5;
  const params = new URLSearchParams({
    q: query,
    limit: String(limit),
  });
  if (options.bias) {
    params.set('lat', String(options.bias.lat));
    params.set('lon', String(options.bias.lon));
  }
  return `${PHOTON_SEARCH}?${params.toString()}`;
}

function dedupeSuggestions(items: LocationSuggestion[]): LocationSuggestion[] {
  const seen = new Set<string>();
  return items.filter((s) => {
    const key = `${s.lat.toFixed(4)},${s.lon.toFixed(4)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface NominatimAddress {
  name?: string;
  amenity?: string;
  shop?: string;
  tourism?: string;
  leisure?: string;
  office?: string;
  road?: string;
  pedestrian?: string;
  house_number?: string;
  suburb?: string;
  neighbourhood?: string;
  city?: string;
  town?: string;
  village?: string;
  hamlet?: string;
  county?: string;
  state?: string;
  postcode?: string;
  country?: string;
}

function mapNominatimResults(results: unknown): LocationSuggestion[] {
  if (!Array.isArray(results)) return [];
  return results
    .map(
      (r: {
        display_name?: string;
        name?: string;
        lat?: string;
        lon?: string;
        address?: NominatimAddress;
      }) => {
        if (!r?.display_name || r.lat == null || r.lon == null) return null;
        const lat = parseFloat(r.lat);
        const lon = parseFloat(r.lon);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
        const addr = r.address || {};
        const poiName =
          r.name ||
          addr.name ||
          addr.amenity ||
          addr.shop ||
          addr.tourism ||
          addr.leisure ||
          addr.office ||
          null;
        return {
          label: formatCompactLocationLabel({
            name: poiName,
            houseNumber: addr.house_number,
            road: addr.road || addr.pedestrian,
            city: addr.city || addr.town || addr.village || addr.hamlet,
            suburb: addr.suburb,
            neighbourhood: addr.neighbourhood,
            county: addr.county,
            state: addr.state,
            postcode: addr.postcode,
            country: addr.country,
            displayName: r.display_name,
          }),
          lat,
          lon,
        };
      }
    )
    .filter((s): s is LocationSuggestion => s !== null);
}

interface PhotonFeature {
  geometry?: { coordinates?: [number, number] };
  properties?: {
    name?: string;
    street?: string;
    housenumber?: string;
    city?: string;
    district?: string;
    locality?: string;
    suburb?: string;
    state?: string;
    country?: string;
    countrycode?: string;
    postcode?: string;
  };
}

function mapPhotonResults(payload: unknown): LocationSuggestion[] {
  const features = (payload as { features?: PhotonFeature[] })?.features;
  if (!Array.isArray(features)) return [];

  return features
    .filter((f) => (f.properties?.countrycode || '').toUpperCase() === 'US')
    .map((f) => {
      const coords = f.geometry?.coordinates;
      if (!coords || coords.length < 2) return null;
      const [lon, lat] = coords;
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
      const props = f.properties || {};
      return {
        label: formatCompactLocationLabel({
          name: props.name,
          houseNumber: props.housenumber,
          road: props.street,
          city: props.city,
          suburb: props.suburb || props.district || props.locality,
          state: props.state,
          postcode: props.postcode,
          country: props.country,
        }),
        lat,
        lon,
      };
    })
    .filter((s): s is LocationSuggestion => s !== null);
}

async function fetchJson(url: string, signal?: AbortSignal): Promise<unknown | null> {
  try {
    const response = await fetch(url, {
      signal,
      headers: { Accept: 'application/json' },
    });
    if (!response.ok) return null;
    return await response.json();
  } catch (error: unknown) {
    if (error instanceof DOMException && error.name === 'AbortError') throw error;
    return null;
  }
}

/**
 * Search US places/POIs. Nominatim is primary; Photon fills gaps for partial
 * business names. Both honor an optional proximity bias.
 */
export async function searchLocations(
  query: string,
  options: LocationSearchOptions = {}
): Promise<LocationSuggestion[]> {
  const trimmed = query.trim();
  if (trimmed.length < 3) return [];

  const limit = options.limit ?? 5;
  const bias = options.bias ?? null;

  const nominatimUrl = buildNominatimSearchUrl(trimmed, { bias, limit });
  const nominatimRaw = await fetchJson(nominatimUrl, options.signal);
  const nominatimHits = mapNominatimResults(nominatimRaw);

  // Photon when Nominatim is thin — partial POI names like "Hooley's" often miss.
  let photonHits: LocationSuggestion[] = [];
  if (nominatimHits.length < limit) {
    const photonUrl = buildPhotonSearchUrl(trimmed, {
      bias,
      limit: limit - nominatimHits.length + 2,
    });
    const photonRaw = await fetchJson(photonUrl, options.signal);
    photonHits = mapPhotonResults(photonRaw);
  }

  return dedupeSuggestions([...nominatimHits, ...photonHits]).slice(0, limit);
}

/**
 * Resolve a single US coordinate for free-text geocoding (Generate without
 * picking a suggestion). Same US + bias + Photon fallback as autocomplete.
 */
export async function geocodeUsLocation(
  query: string,
  options: { bias?: LocationBias | null; signal?: AbortSignal } = {}
): Promise<LocationBias | null> {
  const results = await searchLocations(query, {
    bias: options.bias,
    limit: 5,
    signal: options.signal,
  });
  if (results.length === 0) return null;
  return { lat: results[0].lat, lon: results[0].lon };
}
