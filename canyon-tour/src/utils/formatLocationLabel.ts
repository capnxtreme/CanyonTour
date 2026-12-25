/**
 * Compact 1–2 line place labels for autocomplete (Nominatim / Photon).
 * Example: "Hooleys, El Cajon, CA" instead of a full postal address dump.
 * Multi-location POIs keep a street or neighborhood so Google Maps resolves
 * the correct branch (e.g. "Bird Rock Coffee, La Jolla Blvd, San Diego, CA").
 */

const US_STATE_ABBREV: Record<string, string> = {
  alabama: 'AL',
  alaska: 'AK',
  arizona: 'AZ',
  arkansas: 'AR',
  california: 'CA',
  colorado: 'CO',
  connecticut: 'CT',
  delaware: 'DE',
  florida: 'FL',
  georgia: 'GA',
  hawaii: 'HI',
  idaho: 'ID',
  illinois: 'IL',
  indiana: 'IN',
  iowa: 'IA',
  kansas: 'KS',
  kentucky: 'KY',
  louisiana: 'LA',
  maine: 'ME',
  maryland: 'MD',
  massachusetts: 'MA',
  michigan: 'MI',
  minnesota: 'MN',
  mississippi: 'MS',
  missouri: 'MO',
  montana: 'MT',
  nebraska: 'NE',
  nevada: 'NV',
  'new hampshire': 'NH',
  'new jersey': 'NJ',
  'new mexico': 'NM',
  'new york': 'NY',
  'north carolina': 'NC',
  'north dakota': 'ND',
  ohio: 'OH',
  oklahoma: 'OK',
  oregon: 'OR',
  pennsylvania: 'PA',
  'rhode island': 'RI',
  'south carolina': 'SC',
  'south dakota': 'SD',
  tennessee: 'TN',
  texas: 'TX',
  utah: 'UT',
  vermont: 'VT',
  virginia: 'VA',
  washington: 'WA',
  'west virginia': 'WV',
  wisconsin: 'WI',
  wyoming: 'WY',
  'district of columbia': 'DC',
};

const DROP_EXACT = new Set([
  'united states',
  'united states of america',
  'usa',
  'us',
]);

/** Tokens that look like street names (keep as POI disambiguators). */
const ROAD_HINT =
  /\b(blvd|boulevard|ave|avenue|st|street|rd|road|dr|drive|hwy|highway|way|lane|ln|ct|court|cir|circle|pkwy|parkway|ter|terrace|pl|place|trail|trl)\b/i;

export function abbreviateUsState(value: string | undefined | null): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return US_STATE_ABBREV[trimmed.toLowerCase()] || trimmed;
}

export interface StructuredPlaceParts {
  name?: string | null;
  houseNumber?: string | null;
  road?: string | null;
  city?: string | null;
  town?: string | null;
  village?: string | null;
  hamlet?: string | null;
  suburb?: string | null;
  neighbourhood?: string | null;
  county?: string | null;
  state?: string | null;
  postcode?: string | null;
  country?: string | null;
  displayName?: string | null;
}

function localityFromParts(parts: StructuredPlaceParts): string | null {
  return (
    parts.city ||
    parts.town ||
    parts.village ||
    parts.hamlet ||
    parts.suburb ||
    null
  );
}

/**
 * Street or neighborhood used to disambiguate multi-location POIs without
 * dumping a full postal address.
 */
function disambiguatorFromParts(parts: StructuredPlaceParts, city: string | null): string | null {
  const road = [parts.houseNumber, parts.road].filter(Boolean).join(' ').trim();
  if (road) return road;

  const neighborhood = (parts.neighbourhood || parts.suburb || '').trim();
  if (neighborhood && neighborhood.toLowerCase() !== (city || '').toLowerCase()) {
    return neighborhood;
  }
  return null;
}

/**
 * Build a short label from structured geocoder fields when available.
 */
export function formatCompactLocationLabel(parts: StructuredPlaceParts): string {
  const state = abbreviateUsState(parts.state || undefined);
  const city = localityFromParts(parts)?.trim() || null;
  const name = parts.name?.trim() || null;
  const road = [parts.houseNumber, parts.road].filter(Boolean).join(' ').trim() || null;
  const disambiguator = disambiguatorFromParts(parts, city);

  // Named POI with street/neighborhood → keep readable disambiguation so
  // Google Maps origin/destination resolve the correct branch.
  if (name && disambiguator && city && state) {
    return `${name}, ${disambiguator}, ${city}, ${state}`;
  }
  if (name && disambiguator && city) {
    return `${name}, ${disambiguator}, ${city}`;
  }
  if (name && disambiguator && state) {
    return `${name}, ${disambiguator}, ${state}`;
  }

  const primary = name || road;
  if (primary && city && state) return `${primary}, ${city}, ${state}`;
  if (primary && city) return `${primary}, ${city}`;
  if (primary && state) return `${primary}, ${state}`;
  if (city && state) return `${city}, ${state}`;
  if (primary) return primary;
  if (city) return city;

  if (parts.displayName) {
    return shortenDisplayName(parts.displayName);
  }
  return 'Unknown place';
}

/**
 * Shorten a Nominatim-style comma-separated display_name.
 * For POIs, keep one street or neighborhood token between the name and city
 * so chain locations stay distinguishable.
 */
export function shortenDisplayName(displayName: string): string {
  const tokens = displayName
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  if (tokens.length === 0) return displayName;
  if (tokens.length === 1) return tokens[0];

  const kept: string[] = [];
  let state: string | null = null;

  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (DROP_EXACT.has(lower)) continue;
    if (/^\d{5}(-\d{4})?$/.test(token)) continue; // ZIP
    if (/^\d+$/.test(token)) continue; // bare house number
    if (/\bcounty\b/i.test(token)) continue;

    const abbrev = abbreviateUsState(token);
    if (abbrev && abbrev.length === 2 && US_STATE_ABBREV[token.toLowerCase()]) {
      state = abbrev;
      continue;
    }
    if (/^[A-Za-z]{2}$/.test(token) && Object.values(US_STATE_ABBREV).includes(token.toUpperCase())) {
      state = token.toUpperCase();
      continue;
    }

    kept.push(token);
  }

  const primary = kept[0];
  const city = kept.length > 1 ? kept[kept.length - 1] : null;
  const middle = kept.slice(1, -1);

  // Prefer a road-like token; else the last neighborhood before the city
  // (e.g. "La Jolla" before "San Diego").
  let disambiguator: string | null = null;
  for (const token of middle) {
    if (ROAD_HINT.test(token)) {
      disambiguator = token;
      break;
    }
  }
  if (!disambiguator && middle.length > 0) {
    disambiguator = middle[middle.length - 1];
  }

  const parts: string[] = [];
  if (primary) parts.push(primary);
  if (disambiguator && disambiguator !== primary && disambiguator !== city) {
    parts.push(disambiguator);
  }
  if (city && city !== primary) parts.push(city);
  if (state) parts.push(state);

  return parts.length > 0 ? parts.join(', ') : displayName;
}
