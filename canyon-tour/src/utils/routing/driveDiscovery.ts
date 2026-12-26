/**
 * Meetup-only drive discovery: start with a meetup spot (no destination),
 * find distinct canyon corridors radiating outward, then finish at a local
 * breakfast/coffee spot or close a scenic loop back to Start.
 *
 * 100% general — zero hardcoded roads, towns, or café names. Breakfast
 * ranking uses OSM amenity/shop/cuisine tags only; corridor selection uses
 * geometry + highway class + twistiness from CORE_SCENIC_PROFILE.
 */
import * as geolib from 'geolib';
import { Coordinates, RouteOption } from '../../types';
import {
  BreakfastPoi,
  fetchBreakfastPoisNear,
  formatBreakfastCardBadge,
  formatBreakfastDestinationLabel,
  pickBestBreakfastNear,
} from '../../services/osm/breakfastPois';
import {
  breakfastPoiInStartingCountry,
  collectInternationalCrossingNodeIds,
  filterOsmToStartingCountry,
  isInStartingCountry,
  pathStaysInStartingCountry,
} from '../../services/osm/internationalBorder';
import { calculateDistance } from './geoUtils';
import {
  CORE_SCENIC_PROFILE,
  GraphPath,
  computeScenicReachTree,
  findBestPath,
  pathFromReachTree,
  pathOverlapFraction,
  scenicPathAvoidsHighways,
  type ScenicReachStats,
  type ScenicReachTree,
} from './graphRouter';
import {
  buildRoadGraph,
  findNearestNode,
  snapToRoutableComponent,
  RoadGraph,
  GraphNode,
} from './roadGraph';
import { concatenatePaths } from './scenicSpur';
import { stripOutAndBackSpurs, hasUndirectedRetrace } from './pathContiguity';
import { buildAvoidRoadPenalties } from './avoidRoads';
import {
  deriveRouteOptionTitles,
  estimatePathDurationMinutes,
  pathToPolyline,
  pathToWaypoints,
  summarizeProminentRoads,
  buildGoogleMapsLegsForPath,
  type ScenicRoutingProgressStage,
} from './graphRouteGenerator';
import { resetPinSession, registerDeferredPinOption } from './pinSession';
import { formatMiles } from '../formatRouteCopy';
import { mapsPlaceOrCoord } from './googleMapsLegs';

/** Drive-length pills in the discovery bar. */
export type DriveLengthPreset = '1hr' | '2hrs' | '3plus';

/** Finish toggle: breakfast/coffee (default) vs scenic loop. */
export type DiscoveryFinishMode = 'breakfast' | 'scenic_loop';

export interface DriveLengthSpec {
  preset: DriveLengthPreset;
  label: string;
  /** Regional road-fetch radius around Start (km). */
  searchRadiusKm: number;
  /** Target one-way distance band (miles). */
  minMiles: number;
  maxMiles: number;
  /** Soft duration band (minutes) for scoring. */
  minMinutes: number;
  maxMinutes: number;
}

export const DRIVE_LENGTH_SPECS: Record<DriveLengthPreset, DriveLengthSpec> = {
  '1hr': {
    preset: '1hr',
    label: '~1 hr',
    searchRadiusKm: 45,
    minMiles: 35,
    maxMiles: 55,
    minMinutes: 45,
    maxMinutes: 75,
  },
  '2hrs': {
    preset: '2hrs',
    label: '~2 hrs',
    searchRadiusKm: 75,
    minMiles: 65,
    maxMiles: 105,
    minMinutes: 90,
    maxMinutes: 140,
  },
  '3plus': {
    preset: '3plus',
    label: '3+ hrs',
    // 100 km disk (~26 tiles max) — wide enough for 105–170 mi twisty bands
    // without the old 110 km AABB dumping 30 metro/mountain tiles at once.
    searchRadiusKm: 100,
    minMiles: 105,
    maxMiles: 170,
    minMinutes: 150,
    maxMinutes: 240,
  },
};

/**
 * After stripOutAndBackSpurs, a scenic loop must still be a real drive — not
 * the tiny suburban remnant left when a canyon stem was chopped off.
 * Scales with the chosen length pill (≈0.55× one-way min band, ≥20 km).
 */
export function minScenicLoopMeters(spec: DriveLengthSpec): number {
  return Math.max(metersFromMiles(spec.minMiles) * 0.55, 20_000);
}

/** Soft floor for length-weighted twistiness on a surviving scenic loop. */
export const MIN_SCENIC_LOOP_AVG_TWIST = 0.8;

/**
 * Post-strip quality gate for meetup scenic loops. Rejects micro-neighborhood
 * remnants and loops that lost most of their outbound canyon to spur stripping.
 */
export function isViableScenicLoopAfterStrip(
  combined: GraphPath,
  outbound: GraphPath,
  spec: DriveLengthSpec
): boolean {
  if (combined.edges.length === 0 || combined.totalLengthMeters <= 0) return false;
  if (combined.totalLengthMeters < minScenicLoopMeters(spec)) return false;
  // Stripping chopped away a huge chunk of the canyon stem.
  if (combined.totalLengthMeters < outbound.totalLengthMeters * 0.85) return false;
  // Flat suburban circle left behind after a twisty stem was removed.
  if (combined.averageTwistiness < MIN_SCENIC_LOOP_AVG_TWIST) return false;
  return true;
}

/** How many distinct corridors to discover (top 3 shown, next via Show 3 more). */
export const DISCOVERY_CORRIDOR_TARGET = 9;
export const DISCOVERY_PAGE_SIZE = 3;

/** Minimum angular separation between selected corridor bearings (degrees). */
export const MIN_CORRIDOR_ANGULAR_SEPARATION_DEG = 40;

/** Max edge-length overlap between two selected corridors. */
export const MAX_CORRIDOR_PATH_OVERLAP = 0.45;

export type DiscoveryProgressStage =
  | ScenicRoutingProgressStage
  | 'Scanning canyon corridors…'
  | 'Finding local breakfast spots…'
  | 'Building scenic loops…';

export interface DiscoveredCorridor {
  apexNodeId: number;
  apex: Coordinates;
  bearingDeg: number;
  path: GraphPath;
  score: number;
  stats: ScenicReachStats;
}

export interface DriveDiscoveryOptions {
  driveLength?: DriveLengthPreset;
  finishMode?: DiscoveryFinishMode;
  avoidRoads?: string[];
  originName?: string;
  onProgress?: (stage: DiscoveryProgressStage) => void;
  /**
   * Inject breakfast POIs (tests). When omitted and finishMode is breakfast,
   * a live Overpass POI query runs around the discovered apexes.
   */
  breakfastPois?: BreakfastPoi[];
  /** Skip the live POI Overpass fetch (tests / offline). */
  skipBreakfastFetch?: boolean;
  /** Cap on corridors to materialize into RouteOptions (default 9). */
  maxCorridors?: number;
  /**
   * When true, skip pin placement during discovery so cards + polylines paint
   * first. Pins are filled later via `ensureRoutePins`. Default false keeps
   * tests on the eager path.
   */
  deferPins?: boolean;
}

function metersFromMiles(miles: number): number {
  return miles * 1609.344;
}

/** Bearing from start → point in [0, 360). */
export function bearingDegrees(from: Coordinates, to: Coordinates): number {
  const raw = geolib.getGreatCircleBearing(
    { latitude: from.lat, longitude: from.lon },
    { latitude: to.lat, longitude: to.lon }
  );
  return ((raw % 360) + 360) % 360;
}

/** Smallest angle between two bearings (0–180). */
export function angularSeparationDeg(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return Math.min(d, 360 - d);
}

/**
 * Canyon corridor score: high cumulative twistiness + sustained rural canyon
 * mileage − freeway share. Pure geometry / class stats — no street names.
 */
export function scoreCorridorCandidate(stats: ScenicReachStats): number {
  if (stats.lengthMeters <= 0) return -Infinity;
  const avgTwist = stats.twistinessLength / stats.lengthMeters;
  const canyonShare = stats.canyonMeters / stats.lengthMeters;
  const freewayShare = stats.freewayMeters / stats.lengthMeters;
  return (
    avgTwist * 4 +
    canyonShare * 6 +
    (stats.canyonMeters / 1000) * 0.35 -
    freewayShare * 8 -
    (stats.freewayMeters / 1000) * 0.5
  );
}

/**
 * Greedy angular + path-overlap diversity: keep the highest-scoring corridors
 * that are ≥ MIN_CORRIDOR_ANGULAR_SEPARATION_DEG apart (or low path overlap).
 */
export function selectDiverseCorridors(
  candidates: DiscoveredCorridor[],
  limit: number = DISCOVERY_CORRIDOR_TARGET,
  options?: {
    minAngularSeparationDeg?: number;
    maxPathOverlap?: number;
  }
): DiscoveredCorridor[] {
  const minAngle = options?.minAngularSeparationDeg ?? MIN_CORRIDOR_ANGULAR_SEPARATION_DEG;
  const maxOverlap = options?.maxPathOverlap ?? MAX_CORRIDOR_PATH_OVERLAP;
  const sorted = [...candidates].sort((a, b) => b.score - a.score);
  const kept: DiscoveredCorridor[] = [];

  for (const candidate of sorted) {
    if (kept.length >= limit) break;
    const tooClose = kept.some(
      existing =>
        angularSeparationDeg(existing.bearingDeg, candidate.bearingDeg) < minAngle
    );
    if (tooClose) continue;
    // Also reject high overlap even when angles differ (shared long approach).
    if (kept.some(existing => pathOverlapFraction(candidate.path, existing.path) > maxOverlap)) {
      continue;
    }
    kept.push(candidate);
  }

  return kept;
}

/** Slice discovered options into pages of 3 for "Show 3 more". */
export function batchDiscoveryOptions<T>(
  all: T[],
  pageSize: number = DISCOVERY_PAGE_SIZE
): { visible: T[]; remaining: number; nextOffset: number } {
  const visible = all.slice(0, pageSize);
  return {
    visible,
    remaining: Math.max(0, all.length - pageSize),
    nextOffset: Math.min(all.length, pageSize),
  };
}

export function revealNextDiscoveryBatch<T>(
  all: T[],
  currentlyVisible: number,
  pageSize: number = DISCOVERY_PAGE_SIZE
): { visible: T[]; remaining: number } {
  const nextCount = Math.min(all.length, currentlyVisible + pageSize);
  return {
    visible: all.slice(0, nextCount),
    remaining: Math.max(0, all.length - nextCount),
  };
}

function sampleCandidatesInBand(
  graph: RoadGraph,
  startNode: GraphNode,
  tree: ScenicReachTree,
  spec: DriveLengthSpec,
  filters?: {
    minCanyonMeters?: number;
    minAvgTwist?: number;
    /** Expand the distance band by this fraction when a coastal start needs slack. */
    bandSlack?: number;
  }
): DiscoveredCorridor[] {
  const slack = filters?.bandSlack ?? 0;
  const minM = metersFromMiles(spec.minMiles) * (1 - slack);
  const maxM = metersFromMiles(spec.maxMiles) * (1 + slack);
  const minCanyon = filters?.minCanyonMeters ?? 5_000;
  const minAvgTwist = filters?.minAvgTwist ?? 0.95;
  const startCoord: Coordinates = { lat: startNode.lat, lon: startNode.lon };

  // Bucket by ~8° sectors; keep the best-scoring node per sector so we don't
  // evaluate tens of thousands of near-duplicate endpoints.
  const sectorBest = new Map<number, DiscoveredCorridor>();

  for (const [nodeId, stats] of tree.stats) {
    if (nodeId === startNode.id) continue;
    if (stats.lengthMeters < minM || stats.lengthMeters > maxM) continue;
    // Require some real canyon character — skip pure freeway / suburban stubs.
    const avgTwist =
      stats.lengthMeters > 0 ? stats.twistinessLength / stats.lengthMeters : 0;
    if (stats.canyonMeters < minCanyon && avgTwist < minAvgTwist) {
      continue;
    }
    // Hard-reject freeway-dominated paths even if they wiggle.
    if (stats.freewayMeters / stats.lengthMeters > 0.45) continue;

    const node = graph.nodes.get(nodeId);
    if (!node) continue;
    const apex: Coordinates = { lat: node.lat, lon: node.lon };
    // International-border guard: never finish a discovery corridor abroad.
    if (!isInStartingCountry(startCoord, apex)) continue;

    const bearingDeg = bearingDegrees(startCoord, apex);
    const sector = Math.floor(bearingDeg / 8);
    const score = scoreCorridorCandidate(stats);
    const existing = sectorBest.get(sector);
    if (existing && existing.score >= score) continue;

    const path = pathFromReachTree(graph, startNode.id, nodeId, tree);
    if (!path || path.edges.length === 0) continue;
    const cleaned = stripOutAndBackSpurs(path);
    if (hasUndirectedRetrace(cleaned)) continue;

    const pathPoints = cleaned.edges.flatMap(e => e.geometry);
    if (!pathStaysInStartingCountry(startCoord, pathPoints)) continue;

    sectorBest.set(sector, {
      apexNodeId: nodeId,
      apex,
      bearingDeg,
      path: cleaned,
      score,
      stats,
    });
  }

  return [...sectorBest.values()];
}

/**
 * Discover top distinct canyon corridors radiating from Start within the
 * drive-length distance band.
 */
export function discoverCanyonCorridors(
  graph: RoadGraph,
  start: Coordinates,
  spec: DriveLengthSpec,
  options?: {
    avoidRoads?: string[];
    maxCorridors?: number;
  }
): DiscoveredCorridor[] {
  const startNode = snapToRoutableComponent(graph, start) ?? findNearestNode(graph, start);
  if (!startNode) return [];

  const avoidPenalties = buildAvoidRoadPenalties(graph, options?.avoidRoads);
  // Extra headroom so coastal meetups can still reach inland canyon apexes.
  const maxLengthMeters = metersFromMiles(spec.maxMiles) * 1.35;
  const tree = computeScenicReachTree(graph, startNode.id, CORE_SCENIC_PROFILE, {
    edgePenalties: avoidPenalties.size > 0 ? avoidPenalties : undefined,
    maxLengthMeters,
  });

  let candidates = sampleCandidatesInBand(graph, startNode, tree, spec);
  // Coastal / suburban starts often need a looser band to surface inland canyons.
  if (candidates.length < 2) {
    candidates = sampleCandidatesInBand(graph, startNode, tree, spec, {
      minCanyonMeters: 3_000,
      minAvgTwist: 0.8,
      bandSlack: 0.2,
    });
  }
  return selectDiverseCorridors(candidates, options?.maxCorridors ?? DISCOVERY_CORRIDOR_TARGET);
}

function townFromNearbyRoads(path: GraphPath): string | undefined {
  // Prefer a place-like name from the outer third of the corridor (display only).
  const edges = path.edges;
  if (edges.length === 0) return undefined;
  const startIdx = Math.floor(edges.length * 0.65);
  for (let i = edges.length - 1; i >= startIdx; i--) {
    const name = typeof edges[i].tags?.name === 'string' ? edges[i].tags.name.trim() : '';
    if (name && !/\b(road|rd|highway|hwy|street|st|avenue|ave|boulevard|blvd)\b/i.test(name)) {
      // Likely a place / pass — not used for routing.
      if (name.length <= 40) return name;
    }
  }
  return undefined;
}

function overlookLabel(corridor: DiscoveredCorridor): {
  destinationName: string;
  badge: string;
  town?: string;
} {
  const roads = summarizeProminentRoads(corridor.path, 2);
  const roadHint = roads[0];
  const town = townFromNearbyRoads(corridor.path);
  const destinationName = town
    ? `Scenic overlook near ${town}`
    : roadHint
      ? `Scenic overlook via ${roadHint}`
      : 'Scenic canyon overlook';
  const badge = town
    ? `🏔 Overlook · ${town}`
    : roadHint
      ? `🏔 Overlook · ${roadHint}`
      : '🏔 Scenic overlook';
  return { destinationName, badge, town };
}

function routeOptionFromDiscoveredPath(params: {
  path: GraphPath;
  graph: RoadGraph;
  start: Coordinates;
  end: Coordinates;
  originName?: string;
  destinationName: string;
  destinationBadge: string;
  finishKind: 'breakfast' | 'overlook' | 'scenic_loop';
  title?: string;
  deferPins?: boolean;
}): RouteOption {
  const {
    path,
    graph,
    start,
    end,
    originName,
    destinationName,
    destinationBadge,
    finishKind,
    title,
    deferPins = false,
  } = params;

  const profile = CORE_SCENIC_PROFILE;
  const avoidHighways = scenicPathAvoidsHighways(path);
  const originLabel = mapsPlaceOrCoord(originName, start);
  const destinationLabel = mapsPlaceOrCoord(destinationName, end);

  let waypoints: RouteOption['waypoints'] = [];
  let googleMapsLegs: RouteOption['googleMapsLegs'];
  let pinOptionIndex: number | undefined;
  let pinsStatus: RouteOption['pinsStatus'] = 'ready';

  if (deferPins) {
    pinOptionIndex = registerDeferredPinOption({
      path,
      previousPaths: [],
      destinationSpur: null,
      viaNodeIds: [],
      originName: originLabel,
      destinationName: destinationLabel,
      start,
      end,
    });
    pinsStatus = 'pending';
  } else {
    waypoints = pathToWaypoints(path, profile, graph, null, [], []);
    googleMapsLegs = buildGoogleMapsLegsForPath({
      path,
      graph,
      profile,
      waypoints,
      destinationSpur: null,
      viaNodeIds: [],
      originName: originLabel,
      destinationName: destinationLabel,
    });
  }

  const prominentRoads = summarizeProminentRoads(path, 5);
  const roadSummary = prominentRoads.slice(0, 3).join(', ');
  const distanceKm = path.totalLengthMeters / 1000;
  const milesLabel = formatMiles(distanceKm) ?? `${distanceKm.toFixed(0)} mi`;
  const freewayMeters = path.edges
    .filter(e => e.highway === 'motorway' || e.highway === 'motorway_link')
    .reduce((sum, e) => sum + e.lengthMeters, 0);
  const freewayPct =
    path.totalLengthMeters > 0
      ? Math.round((freewayMeters / path.totalLengthMeters) * 1000) / 10
      : 0;

  const derivedTitle = title ?? deriveRouteOptionTitles([path])[0] ?? 'Scenic drive';
  const option: RouteOption = {
    name: derivedTitle,
    strategy: finishKind === 'scenic_loop' ? 'discovery_loop' : 'discovery',
    description:
      `${milesLabel} of selected roads` +
      (roadSummary ? ` along ${roadSummary}` : '') +
      `, average twistiness ${path.averageTwistiness.toFixed(1)}.`,
    waypoints,
    start,
    end,
    totalTwistiness: path.averageTwistiness,
    freewayPct,
    pathGeometry: pathToPolyline(path).map(({ point }) => point),
    avoidHighways,
    prominentRoads,
    distance: distanceKm,
    duration: estimatePathDurationMinutes(path),
    destinationName,
    destinationBadge,
    finishKind,
    pinsStatus,
    pinOptionIndex,
  };

  if (googleMapsLegs) {
    option.googleMapsLegs = googleMapsLegs;
  }

  return option;
}

/**
 * Soft-penalize outbound edges so the return leg takes a different corridor
 * back to Start (out-and-back-free scenic loop).
 */
function buildLoopReturnPenalties(outbound: GraphPath): Map<string, number> {
  const penalties = new Map<string, number>();
  for (const edge of outbound.edges) {
    penalties.set(edge.id, 8);
  }
  return penalties;
}

function buildScenicLoopOption(
  graph: RoadGraph,
  start: Coordinates,
  startNode: GraphNode,
  corridor: DiscoveredCorridor,
  spec: DriveLengthSpec,
  originName?: string,
  deferPins = false
): RouteOption | null {
  const outbound = corridor.path;
  const returnPenalties = buildLoopReturnPenalties(outbound);
  const returnPath = findBestPath(
    graph,
    corridor.apexNodeId,
    startNode.id,
    CORE_SCENIC_PROFILE,
    returnPenalties
  );
  if (!returnPath || returnPath.edges.length === 0) return null;

  const combined = stripOutAndBackSpurs(concatenatePaths(outbound, returnPath));
  if (combined.edges.length === 0 || hasUndirectedRetrace(combined)) return null;

  // Require the return to share less than half of the outbound edges.
  if (pathOverlapFraction(returnPath, outbound) > 0.55) return null;

  // Post-strip gate: do not ship a 4-mile suburban remnant after chopping a
  // canyon out-and-back stem (length floor + strip-loss + twistiness).
  if (!isViableScenicLoopAfterStrip(combined, outbound, spec)) return null;

  const roads = summarizeProminentRoads(combined, 2);
  const viaLabel = roads.length > 0 ? roads.join(' & ') : 'canyon loop';
  const destinationName = originName?.trim() || 'Meetup start';
  return routeOptionFromDiscoveredPath({
    path: combined,
    graph,
    start,
    end: start,
    originName,
    destinationName,
    destinationBadge: `🔁 Scenic loop · ${viaLabel}`,
    finishKind: 'scenic_loop',
    title: `loop via ${viaLabel}`,
    deferPins,
  });
}

async function buildBreakfastOptions(
  graph: RoadGraph,
  start: Coordinates,
  corridors: DiscoveredCorridor[],
  options: DriveDiscoveryOptions
): Promise<RouteOption[]> {
  options.onProgress?.('Finding local breakfast spots…');

  let pois = options.breakfastPois ?? [];
  if (!options.skipBreakfastFetch && options.breakfastPois === undefined) {
    pois = await fetchBreakfastPoisNear(corridors.map(c => c.apex));
  }
  // Drop cafés across an international border (addr:country + polygon).
  pois = pois.filter(p => breakfastPoiInStartingCountry(start, p));

  const deferPins = Boolean(options.deferPins);
  if (!deferPins) {
    options.onProgress?.('Locking Google Maps pins…');
  }
  const results: RouteOption[] = [];
  const usedPoiIds = new Set<string>();

  for (const corridor of corridors) {
    const remaining = pois.filter(p => !usedPoiIds.has(p.id));
    const best = pickBestBreakfastNear(corridor.apex, remaining, {
      maxDistanceMeters: 12_000,
    });

    if (best) {
      usedPoiIds.add(best.id);
      // Route Start → breakfast through the unified scenic algorithm (single
      // corridor option — diversity already came from apex selection).
      const startSnap =
        snapToRoutableComponent(graph, start) ?? findNearestNode(graph, start);
      const endSnap = findNearestNode(graph, best.coordinates);
      const path =
        startSnap && endSnap
          ? findBestPath(
              graph,
              startSnap.id,
              endSnap.id,
              CORE_SCENIC_PROFILE,
              options.avoidRoads && options.avoidRoads.length > 0
                ? buildAvoidRoadPenalties(graph, options.avoidRoads)
                : undefined
            ) ?? corridor.path
          : corridor.path;

      const cleaned = stripOutAndBackSpurs(path);
      const destinationName = formatBreakfastDestinationLabel(best);
      const option = routeOptionFromDiscoveredPath({
        path: cleaned,
        graph,
        start,
        end: best.coordinates,
        originName: options.originName,
        destinationName,
        destinationBadge: formatBreakfastCardBadge(best),
        finishKind: 'breakfast',
        title: deriveRouteOptionTitles([cleaned])[0],
        deferPins,
      });
      results.push(option);
      continue;
    }

    // Graceful fallback: scenic overlook / canyon apex.
    const overlook = overlookLabel(corridor);
    const option = routeOptionFromDiscoveredPath({
      path: corridor.path,
      graph,
      start,
      end: corridor.apex,
      originName: options.originName,
      destinationName: overlook.destinationName,
      destinationBadge: overlook.badge,
      finishKind: 'overlook',
      title: deriveRouteOptionTitles([corridor.path])[0],
      deferPins,
    });
    results.push(option);
  }

  return results;
}

/**
 * Meetup-only discovery entry point: regional OSM graph → distinct canyon
 * corridors → breakfast finish or scenic loop → RouteOption[] (≤9).
 */
export async function generateDiscoveredDriveOptions(
  osmData: { elements: any[] },
  start: Coordinates,
  discoveryOptions: DriveDiscoveryOptions = {}
): Promise<RouteOption[]> {
  const driveLength = discoveryOptions.driveLength ?? '2hrs';
  const finishMode = discoveryOptions.finishMode ?? 'breakfast';
  const spec = DRIVE_LENGTH_SPECS[driveLength];
  const maxCorridors = discoveryOptions.maxCorridors ?? DISCOVERY_CORRIDOR_TARGET;

  discoveryOptions.onProgress?.('Building road graph…');
  // International-border guard (discovery only): drop foreign-side ways and
  // sever true border-control crossings so corridors cannot leave the
  // starting country. Zero extra network — barriers arrive in the same
  // Overpass payload; the country check is an in-memory polygon.
  const crossingNodeIds = collectInternationalCrossingNodeIds(osmData, start);
  const countryFiltered = filterOsmToStartingCountry(osmData, start);
  const graph = buildRoadGraph(countryFiltered, {
    splitAtNodeIds: crossingNodeIds,
  });
  if (graph.edges.size === 0) {
    console.warn('Discovery: road graph is empty.');
    return [];
  }

  const startNode =
    snapToRoutableComponent(graph, start) ?? findNearestNode(graph, start);
  if (!startNode) {
    console.warn('Discovery: could not snap start to the road graph.');
    return [];
  }
  if (calculateDistance(start, { lat: startNode.lat, lon: startNode.lon }) > 30_000) {
    console.warn('Discovery: start is too far from suitable roads.');
    return [];
  }

  discoveryOptions.onProgress?.('Scanning canyon corridors…');
  const corridors = discoverCanyonCorridors(graph, start, spec, {
    avoidRoads: discoveryOptions.avoidRoads,
    maxCorridors,
  });
  if (corridors.length === 0) {
    console.warn('Discovery: no canyon corridors found in the distance band.');
    return [];
  }

  const deferPins = Boolean(discoveryOptions.deferPins);
  if (deferPins) {
    resetPinSession(graph, CORE_SCENIC_PROFILE);
  }

  if (finishMode === 'scenic_loop') {
    discoveryOptions.onProgress?.('Building scenic loops…');
    if (!deferPins) {
      discoveryOptions.onProgress?.('Locking Google Maps pins…');
    }
    const loops: RouteOption[] = [];
    for (const corridor of corridors) {
      const loop = buildScenicLoopOption(
        graph,
        start,
        startNode,
        corridor,
        spec,
        discoveryOptions.originName,
        deferPins
      );
      if (loop) loops.push(loop);
    }
    return loops;
  }

  return buildBreakfastOptions(graph, start, corridors, discoveryOptions);
}
