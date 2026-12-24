/**
 * Normalize OSM highway display names so equivalent designations collapse
 * (e.g. "Route 79" / "CA 79" / "CA-79" / "State Route 79" → "CA-79").
 * Used only for UI labels — never for routing decisions.
 */

const STATE_ROUTE_PREFIX: Record<string, string> = {
  california: 'CA',
  ca: 'CA',
  arizona: 'AZ',
  az: 'AZ',
  nevada: 'NV',
  nv: 'NV',
  oregon: 'OR',
  or: 'OR',
  washington: 'WA',
  wa: 'WA',
  utah: 'UT',
  ut: 'UT',
  colorado: 'CO',
  co: 'CO',
  newmexico: 'NM',
  nm: 'NM',
  texas: 'TX',
  tx: 'TX',
};

/** Collapse whitespace and unify dashes. */
function tidy(raw: string): string {
  return raw
    .trim()
    .replace(/[\u2010-\u2015−]/g, '-')
    .replace(/\s+/g, ' ');
}

/**
 * Canonical display form for a single road label, or the tidied original when
 * it is not a recognized numbered highway designation.
 */
export function normalizeRoadLabel(label: string): string {
  const cleaned = tidy(label);
  if (!cleaned) return cleaned;

  // Already-compact refs: CA-79, I-8, US-395, SR-94, S1
  const compactRef = cleaned.match(
    /^(I|US|SR|CA|AZ|NV|OR|WA|UT|CO|NM|TX)[-\s]?(\d+[A-Za-z]?)$/i
  );
  if (compactRef) {
    return `${compactRef[1].toUpperCase()}-${compactRef[2].toUpperCase()}`;
  }

  // County / scenic highway letters like S1, S2 (San Diego)
  const letterRef = cleaned.match(/^S-?(\d+)$/i);
  if (letterRef) {
    return `S${letterRef[1]}`;
  }

  // "California State Route 79" / "State Route 79"
  const stateRoute = cleaned.match(
    /^(?:([A-Za-z]+)\s+)?State\s+Route\s+(\d+[A-Za-z]?)$/i
  );
  if (stateRoute) {
    const stateRaw = (stateRoute[1] || 'CA').toLowerCase().replace(/\s+/g, '');
    const prefix = STATE_ROUTE_PREFIX[stateRaw] || 'CA';
    return `${prefix}-${stateRoute[2].toUpperCase()}`;
  }

  // "Route 79" / "Highway 79" / "Hwy 79" (default CA — primary app corridor)
  const routeNum = cleaned.match(/^(?:Route|Highway|Hwy\.?)\s+(\d+[A-Za-z]?)$/i);
  if (routeNum) {
    return `CA-${routeNum[1].toUpperCase()}`;
  }

  // "California 79" / "CA 79" (already handled compact refs above for CA-79)
  const stateNum = cleaned.match(/^([A-Za-z]{2}|[A-Za-z]+)\s+(\d+[A-Za-z]?)$/);
  if (stateNum) {
    const key = stateNum[1].toLowerCase().replace(/\s+/g, '');
    const prefix = STATE_ROUTE_PREFIX[key];
    if (prefix) {
      return `${prefix}-${stateNum[2].toUpperCase()}`;
    }
  }

  return cleaned;
}

/** Identity key for deduping equivalent highway names. */
export function roadLabelDedupeKey(label: string): string {
  return normalizeRoadLabel(label).toLowerCase();
}

/**
 * Deduplicate a list of road labels, keeping the first canonical form for each
 * equivalent designation (preserves encounter order).
 */
export function dedupeRoadLabels(labels: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const label of labels) {
    const canonical = normalizeRoadLabel(label);
    const key = canonical.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(canonical);
  }
  return out;
}
