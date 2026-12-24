export interface RoadSuitability {
  exclude: boolean;
  penaltyScore: number;
  reasons: string[];
}

/** OSM surface values that are not paved enough for a sports-car scenic drive. */
const UNPAVED_SURFACES = new Set([
  'unpaved',
  'dirt',
  'earth',
  'ground',
  'gravel',
  'fine_gravel',
  'pebblestone',
  'compacted',
  'sand',
  'mud',
  'grass',
  'wood',
  'rock',
  'clay',
  'cobblestone',
]);

/** Non-public access / motor_vehicle values — never enter the road graph. */
const RESTRICTED_ACCESS = new Set([
  'private',
  'no',
  'forestry',
  'agricultural',
  'customers',
  'delivery',
  'destination',
  'permit',
  'military',
  'restricted',
  'emergency',
]);

/**
 * USFS / National Forest road refs (e.g. `FR 13S03`, `FS 1N09`, `NFSR 2S01`).
 * These are narrow single-lane backcountry roads — never for spirited scenic drives.
 * Matched on OSM `ref` only (name-free).
 */
const USFS_FOREST_ROAD_REF = /^(FR|FS|NF|NFSR)\b/i;

/**
 * Determines if a road is suitable for scenic driving by checking for exclusion criteria
 * and applying penalties for undesirable characteristics.
 *
 * Decisions are based purely on OSM metadata (surface, lanes, width, access,
 * tracktype, smoothness, ref class) — never on street names, per the routing rules.
 */
export function getRoadSuitability(tags: any): RoadSuitability {
  const reasons: string[] = [];
  let penaltyScore = 0;
  let exclude = false;

  // --- EXCLUSION RULES ---
  // Rule: Exclude US Forest Service forest roads (narrow single-lane).
  if (tags.ref != null && USFS_FOREST_ROAD_REF.test(String(tags.ref).trim())) {
    reasons.push(`Exclude: USFS forest road ref ('${tags.ref}')`);
    exclude = true;
  }
  if (tags.forest_road === 'yes' || tags['highway:forest_road'] === 'yes') {
    reasons.push(`Exclude: forest_road tag`);
    exclude = true;
  }

  // Rule: Exclude unpaved / non-paved surfaces
  if (tags.surface) {
    const surface = String(tags.surface).toLowerCase();
    if (UNPAVED_SURFACES.has(surface)) {
      reasons.push(`Exclude: unpaved surface ('${surface}')`);
      exclude = true;
    }
  }

  // Rule: Any tracktype tag marks a forest/track-style road — exclude even when
  // surface=asphalt (common on USFS roads that Google flags as restricted).
  if (tags.tracktype) {
    reasons.push(`Exclude: tracktype ('${tags.tracktype}')`);
    exclude = true;
  }

  // Rule: Exclude roads with less than 2 lanes (freeway classes exempt —
  // ramps are often tagged lanes=1 but are required for I-8 / CA-94 access).
  const isFreewayClass = ['motorway', 'trunk', 'motorway_link', 'trunk_link'].includes(tags.highway);
  if (tags.lanes && !isFreewayClass) {
    const lanes = parseInt(tags.lanes, 10);
    if (!isNaN(lanes) && lanes < 2) {
      reasons.push(`Exclude: less than 2 lanes (${lanes})`);
      exclude = true;
    }
  }

  // Rule: Exclude roads that are too narrow (proxy for < 2 lanes)
  if (tags.width && !isFreewayClass) {
    const width = parseFloat(tags.width);
    if (!isNaN(width) && width < 5.5) { // Assuming a 2-lane road needs at least 5.5m
      reasons.push(`Exclude: road too narrow (${width}m)`);
      exclude = true;
    }
  }

  // Rule: Exclude tracks and service roads that are not meant for general traffic
  if (['track', 'service', 'path', 'driveway'].includes(tags.highway)) {
    reasons.push(`Exclude: unsuitable highway type ('${tags.highway}')`);
    exclude = true;
  }

  // Rule: Exclude roads with prohibitive access or vehicle restrictions
  const access = tags.access != null ? String(tags.access).toLowerCase() : '';
  const motorVehicle = tags.motor_vehicle != null ? String(tags.motor_vehicle).toLowerCase() : '';
  const vehicle = tags.vehicle != null ? String(tags.vehicle).toLowerCase() : '';
  if (
    RESTRICTED_ACCESS.has(access) ||
    RESTRICTED_ACCESS.has(motorVehicle) ||
    vehicle === 'no' ||
    tags['4wd_only'] === 'yes'
  ) {
    reasons.push(`Exclude: restricted access or vehicle type`);
    exclude = true;
  }

  // Impassable smoothness is undriveable — hard exclude.
  if (tags.smoothness && String(tags.smoothness).toLowerCase() === 'impassable') {
    reasons.push(`Exclude: impassable smoothness`);
    exclude = true;
  }

  // If road is excluded, return immediately with the reason
  if (exclude) {
    return { exclude: true, penaltyScore: 100, reasons };
  }

  // --- DE-PRIORITIZATION (PENALTIES) for roads that are not excluded ---

  // Check for physical width restrictions (as a penalty if not an exclusion)
  if (tags['maxwidth:physical']) {
    const maxWidth = parseFloat(tags['maxwidth:physical']);
    if (!isNaN(maxWidth) && maxWidth < 3.0) {
      reasons.push(`Penalty: tight physical width restriction (${maxWidth}m)`);
      penaltyScore += 0.4;
    }
  }

  // Smoothness: keep intermediate mild; strongly penalize bad and worse so
  // rough frontage cannot beat a clean short freeway bridge between canyons.
  // Applied in edgeCost as multiplier *= (1 + penaltyScore).
  if (tags.smoothness) {
    const smoothness = String(tags.smoothness).toLowerCase();
    if (['very_bad', 'horrible', 'very_horrible'].includes(smoothness)) {
      reasons.push(`Penalty: poor smoothness ('${smoothness}')`);
      penaltyScore += 3.0;
    } else if (smoothness === 'bad') {
      reasons.push(`Penalty: rough surface ('${smoothness}')`);
      penaltyScore += 1.8;
    } else if (smoothness === 'intermediate') {
      reasons.push(`Penalty: middling smoothness ('${smoothness}')`);
      penaltyScore += 0.2;
    }
  }

  return {
    exclude: false,
    penaltyScore,
    reasons
  };
}
