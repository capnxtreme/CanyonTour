/**
 * Compact versioned route-debug encoding for Copy Debug / instant hash replay.
 *
 * Token format: `CT1.<base64url(JSON)>` — synchronous, zero heavy deps.
 * Intended OSM geometry is Google Encoded Polyline (precision 1e5), optionally
 * Douglas-Peucker simplified (~20 m) so a 60–100 mi corridor stays ~1–3 KB.
 */

import type {
  Coordinates,
  PinPlacementReason,
  RouteOption,
  SuggestedWaypoint,
} from '../types';
import { kmToMiles } from './formatRouteCopy';

export type { PinPlacementReason };

export interface RouteDebugLatLng {
  lat: number;
  lng: number;
}

export interface RouteDebugPlace extends RouteDebugLatLng {
  n: string;
}

export interface RouteDebugPin extends RouteDebugLatLng {
  r?: PinPlacementReason;
  rd?: string;
}

export interface RouteDebugOptionSummary {
  /** 0-based option index. */
  i: number;
  /** Option title. */
  t: string;
  /** Distance in kilometers. */
  km?: number;
  /** Distance in miles. */
  mi?: number;
  /** Average twistiness score. */
  tw?: number;
  /** Freeway length percentage (0–100). */
  fw?: number;
  /** avoid=highways for this option. */
  ah?: boolean;
}

/** Schema version 1 payload — keep keys short for URL size. */
export interface RouteDebugPayloadV1 {
  v: 1;
  sha: string;
  o: RouteDebugPlace;
  d: RouteDebugPlace;
  opt: RouteDebugOptionSummary;
  /** Google Encoded Polyline of the intended OSM path. */
  poly: string;
  pins: RouteDebugPin[];
  /** Major named roads on the intended path. */
  rds?: string[];
  /** Active user avoided road names. */
  av?: string[];
  /** Active user force-via stops. */
  via?: RouteDebugPlace[];
  /**
   * Reconstructible Google Maps share flags (keep hash compact — do not embed
   * the full Maps URL).
   */
  gm?: {
    ah?: boolean;
    at?: boolean;
  };
}

const TOKEN_PREFIX = 'CT1.';
const DEFAULT_SIMPLIFY_TOLERANCE_M = 20;

declare const __APP_GIT_SHA__: string | undefined;

/** Build/git short hash injected via Vite `define`, else `'dev'`. */
export function getAppGitSha(): string {
  try {
    if (typeof __APP_GIT_SHA__ === 'string' && __APP_GIT_SHA__.length > 0) {
      return __APP_GIT_SHA__;
    }
  } catch {
    // undefined in some test runners without define
  }
  return 'dev';
}

// ---------------------------------------------------------------------------
// Google Encoded Polyline (precision 1e5)
// ---------------------------------------------------------------------------

function encodeSigned(value: number): string {
  let s = value < 0 ? ~(value << 1) : value << 1;
  let out = '';
  while (s >= 0x20) {
    out += String.fromCharCode((0x20 | (s & 0x1f)) + 63);
    s >>= 5;
  }
  out += String.fromCharCode(s + 63);
  return out;
}

/** Encode lat/lng points as a Google Encoded Polyline (precision 1e5). */
export function encodePolyline(points: RouteDebugLatLng[]): string {
  let prevLat = 0;
  let prevLng = 0;
  let result = '';
  for (const p of points) {
    const lat = Math.round(p.lat * 1e5);
    const lng = Math.round(p.lng * 1e5);
    result += encodeSigned(lat - prevLat);
    result += encodeSigned(lng - prevLng);
    prevLat = lat;
    prevLng = lng;
  }
  return result;
}

/** Decode a Google Encoded Polyline (precision 1e5) to lat/lng points. */
export function decodePolyline(encoded: string): RouteDebugLatLng[] {
  if (!encoded) return [];
  const points: RouteDebugLatLng[] = [];
  let index = 0;
  let lat = 0;
  let lng = 0;

  while (index < encoded.length) {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlat = result & 1 ? ~(result >> 1) : result >> 1;
    lat += dlat;

    result = 0;
    shift = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20 && index < encoded.length);
    const dlng = result & 1 ? ~(result >> 1) : result >> 1;
    lng += dlng;

    points.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return points;
}

// ---------------------------------------------------------------------------
// Douglas-Peucker simplification (meters, haversine-ish via equirectangular)
// ---------------------------------------------------------------------------

function perpendicularDistanceMeters(
  point: RouteDebugLatLng,
  start: RouteDebugLatLng,
  end: RouteDebugLatLng
): number {
  const meanLat = ((start.lat + end.lat) / 2) * (Math.PI / 180);
  const toXY = (p: RouteDebugLatLng) => ({
    x: p.lng * Math.cos(meanLat) * 111320,
    y: p.lat * 110540,
  });
  const p = toXY(point);
  const a = toXY(start);
  const b = toXY(end);
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  if (dx === 0 && dy === 0) {
    return Math.hypot(p.x - a.x, p.y - a.y);
  }
  const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / (dx * dx + dy * dy);
  const projX = a.x + t * dx;
  const projY = a.y + t * dy;
  return Math.hypot(p.x - projX, p.y - projY);
}

/**
 * Douglas-Peucker polyline simplification.
 * @param toleranceMeters keep vertices farther than this from the segment (default ~20 m).
 */
export function simplifyPolyline(
  points: RouteDebugLatLng[],
  toleranceMeters: number = DEFAULT_SIMPLIFY_TOLERANCE_M
): RouteDebugLatLng[] {
  if (points.length <= 2) return points.slice();

  const keep = new Uint8Array(points.length);
  keep[0] = 1;
  keep[points.length - 1] = 1;

  const stack: Array<[number, number]> = [[0, points.length - 1]];
  while (stack.length > 0) {
    const [start, end] = stack.pop()!;
    let maxDist = 0;
    let maxIdx = -1;
    for (let i = start + 1; i < end; i++) {
      const d = perpendicularDistanceMeters(points[i], points[start], points[end]);
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }
    if (maxIdx >= 0 && maxDist > toleranceMeters) {
      keep[maxIdx] = 1;
      stack.push([start, maxIdx], [maxIdx, end]);
    }
  }

  const out: RouteDebugLatLng[] = [];
  for (let i = 0; i < points.length; i++) {
    if (keep[i]) out.push(points[i]);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Base64url helpers (browser + Node/Vitest)
// ---------------------------------------------------------------------------

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  const b64 =
    typeof btoa === 'function'
      ? btoa(binary)
      : Buffer.from(bytes).toString('base64');
  return b64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToBytes(token: string): Uint8Array | null {
  try {
    const padded = token + '='.repeat((4 - (token.length % 4)) % 4);
    const b64 = padded.replace(/-/g, '+').replace(/_/g, '/');
    if (typeof atob === 'function') {
      const binary = atob(b64);
      const out = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
      return out;
    }
    return new Uint8Array(Buffer.from(b64, 'base64'));
  } catch {
    return null;
  }
}

function utf8Encode(text: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(text);
  }
  return new Uint8Array(Buffer.from(text, 'utf8'));
}

function utf8Decode(bytes: Uint8Array): string {
  if (typeof TextDecoder !== 'undefined') {
    return new TextDecoder().decode(bytes);
  }
  return Buffer.from(bytes).toString('utf8');
}

// ---------------------------------------------------------------------------
// Payload encode / decode
// ---------------------------------------------------------------------------

function isFiniteNumber(n: unknown): n is number {
  return typeof n === 'number' && Number.isFinite(n);
}

function isPlace(value: unknown): value is RouteDebugPlace {
  if (!value || typeof value !== 'object') return false;
  const p = value as RouteDebugPlace;
  return typeof p.n === 'string' && isFiniteNumber(p.lat) && isFiniteNumber(p.lng);
}

function isValidPinReason(r: unknown): r is PinPlacementReason {
  return (
    r === 'divergence' ||
    r === 'canyon-lock' ||
    r === 'far-entrance' ||
    r === 'unique-corridor' ||
    r === 'densify' ||
    r === 'force-via' ||
    r === 'fallback'
  );
}

function validatePayload(raw: unknown): RouteDebugPayloadV1 | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as Partial<RouteDebugPayloadV1>;
  if (p.v !== 1) return null;
  if (typeof p.sha !== 'string' || p.sha.length === 0) return null;
  if (!isPlace(p.o) || !isPlace(p.d)) return null;
  if (!p.opt || typeof p.opt !== 'object') return null;
  if (!isFiniteNumber(p.opt.i) || typeof p.opt.t !== 'string') return null;
  if (typeof p.poly !== 'string') return null;
  if (!Array.isArray(p.pins)) return null;

  const pins: RouteDebugPin[] = [];
  for (const pin of p.pins) {
    if (!pin || typeof pin !== 'object') return null;
    if (!isFiniteNumber(pin.lat) || !isFiniteNumber(pin.lng)) return null;
    if (pin.r !== undefined && !isValidPinReason(pin.r)) return null;
    if (pin.rd !== undefined && typeof pin.rd !== 'string') return null;
    pins.push({
      lat: pin.lat,
      lng: pin.lng,
      ...(pin.r ? { r: pin.r } : {}),
      ...(pin.rd ? { rd: pin.rd } : {}),
    });
  }

  const opt: RouteDebugOptionSummary = {
    i: p.opt.i,
    t: p.opt.t,
  };
  if (isFiniteNumber(p.opt.km)) opt.km = p.opt.km;
  if (isFiniteNumber(p.opt.mi)) opt.mi = p.opt.mi;
  if (isFiniteNumber(p.opt.tw)) opt.tw = p.opt.tw;
  if (isFiniteNumber(p.opt.fw)) opt.fw = p.opt.fw;
  if (typeof p.opt.ah === 'boolean') opt.ah = p.opt.ah;

  const out: RouteDebugPayloadV1 = {
    v: 1,
    sha: p.sha,
    o: { n: p.o.n, lat: p.o.lat, lng: p.o.lng },
    d: { n: p.d.n, lat: p.d.lat, lng: p.d.lng },
    opt,
    poly: p.poly,
    pins,
  };

  if (Array.isArray(p.rds) && p.rds.every(r => typeof r === 'string')) {
    out.rds = p.rds;
  }
  if (Array.isArray(p.av) && p.av.every(r => typeof r === 'string')) {
    out.av = p.av;
  }
  if (Array.isArray(p.via)) {
    const vias: RouteDebugPlace[] = [];
    for (const v of p.via) {
      if (!isPlace(v)) return null;
      vias.push({ n: v.n, lat: v.lat, lng: v.lng });
    }
    out.via = vias;
  }
  if (p.gm && typeof p.gm === 'object') {
    out.gm = {};
    if (typeof p.gm.ah === 'boolean') out.gm.ah = p.gm.ah;
    if (typeof p.gm.at === 'boolean') out.gm.at = p.gm.at;
  }

  return out;
}

/** Encode a v1 payload as `CT1.<base64url>`. */
export function encodeRouteDebugPayload(payload: RouteDebugPayloadV1): string {
  const json = JSON.stringify(payload);
  return TOKEN_PREFIX + bytesToBase64Url(utf8Encode(json));
}

/** Decode a `CT1....` token; returns null on corrupt / unsupported input. */
export function decodeRouteDebugPayload(token: string): RouteDebugPayloadV1 | null {
  const trimmed = token.trim();
  if (!trimmed.startsWith(TOKEN_PREFIX)) return null;
  const body = trimmed.slice(TOKEN_PREFIX.length);
  if (!body) return null;
  const bytes = base64UrlToBytes(body);
  if (!bytes) return null;
  try {
    const json = utf8Decode(bytes);
    return validatePayload(JSON.parse(json));
  } catch {
    return null;
  }
}

/**
 * Build a shareable app URL: `<origin><pathname>#route=CT1....`
 * `baseUrl` may be a full origin+path or omitted (uses `window.location`).
 */
export function buildDebugShareUrl(
  payload: RouteDebugPayloadV1,
  baseUrl?: string
): string {
  const token = encodeRouteDebugPayload(payload);
  let base = baseUrl;
  if (!base) {
    if (typeof window !== 'undefined' && window.location) {
      base = `${window.location.origin}${window.location.pathname}`;
    } else {
      base = '/';
    }
  }
  const normalized = base.replace(/#.*$/, '').replace(/\?.*$/, '');
  const joiner = normalized.endsWith('/') || normalized === '' ? '' : '';
  return `${normalized}${joiner}#route=${token}`;
}

/**
 * Parse `#route=CT1....` from a location hash, or a raw pasted `CT1....` token.
 */
export function parseDebugFromUrlHash(hashOrToken: string): RouteDebugPayloadV1 | null {
  const raw = hashOrToken.trim();
  if (!raw) return null;

  if (raw.startsWith(TOKEN_PREFIX)) {
    return decodeRouteDebugPayload(raw);
  }

  const hash = raw.startsWith('#') ? raw.slice(1) : raw;
  // Support `#route=CT1....` and incidental query-style `route=CT1....&…`
  const params = new URLSearchParams(hash.includes('=') ? hash : `route=${hash}`);
  const route = params.get('route');
  if (route) return decodeRouteDebugPayload(route);

  // Fallback: strip leading `route=`
  if (hash.startsWith('route=')) {
    return decodeRouteDebugPayload(decodeURIComponent(hash.slice('route='.length)));
  }
  return null;
}

// ---------------------------------------------------------------------------
// Build payload from a live RouteOption
// ---------------------------------------------------------------------------

export interface BuildRouteDebugPayloadInput {
  option: RouteOption;
  optionIndex: number;
  originName: string;
  origin: Coordinates;
  destinationName: string;
  destination: Coordinates;
  avoidRoads?: string[];
  viaStops?: Array<{ label: string; coordinates: Coordinates }>;
  sha?: string;
  /** Douglas-Peucker tolerance in meters (default 20). */
  simplifyToleranceMeters?: number;
  avoidTolls?: boolean;
}

function toLng(coords: Coordinates): RouteDebugLatLng {
  return { lat: coords.lat, lng: coords.lon };
}

function pinFromWaypoint(wp: SuggestedWaypoint): RouteDebugPin | null {
  if (!wp.coordinates) return null;
  const pin: RouteDebugPin = {
    lat: wp.coordinates.lat,
    lng: wp.coordinates.lon,
  };
  if (wp.pinReason) pin.r = wp.pinReason;
  if (wp.location) pin.rd = wp.location;
  return pin;
}

/** Assemble a compact v1 debug payload from a generated (or replayed) option. */
export function buildRouteDebugPayload(
  input: BuildRouteDebugPayloadInput
): RouteDebugPayloadV1 {
  const {
    option,
    optionIndex,
    originName,
    origin,
    destinationName,
    destination,
    avoidRoads = [],
    viaStops = [],
    sha = getAppGitSha(),
    simplifyToleranceMeters = DEFAULT_SIMPLIFY_TOLERANCE_M,
    avoidTolls = true,
  } = input;

  const geometry = (option.pathGeometry || []).map(toLng);
  const simplified =
    geometry.length > 2
      ? simplifyPolyline(geometry, simplifyToleranceMeters)
      : geometry;
  // Always keep endpoints if geometry was empty but we have o/d.
  const polyPoints =
    simplified.length >= 2
      ? simplified
      : [toLng(origin), toLng(destination)];

  const km = option.distance;
  const mi = km != null && Number.isFinite(km) ? Math.round(kmToMiles(km) * 10) / 10 : undefined;

  const pins = option.waypoints
    .filter(wp => wp.checked !== false)
    .map(pinFromWaypoint)
    .filter((p): p is RouteDebugPin => p != null);

  const avoidHighways = option.avoidHighways !== false;

  const payload: RouteDebugPayloadV1 = {
    v: 1,
    sha,
    o: { n: originName, lat: origin.lat, lng: origin.lon },
    d: { n: destinationName, lat: destination.lat, lng: destination.lon },
    opt: {
      i: optionIndex,
      t: option.name,
      ...(km != null && Number.isFinite(km) ? { km: Math.round(km * 10) / 10 } : {}),
      ...(mi != null ? { mi } : {}),
      ...(option.totalTwistiness != null
        ? { tw: Math.round(option.totalTwistiness * 10) / 10 }
        : {}),
      ...(option.freewayPct != null
        ? { fw: Math.round(option.freewayPct * 10) / 10 }
        : {}),
      ah: avoidHighways,
    },
    poly: encodePolyline(polyPoints),
    pins,
    gm: { ah: avoidHighways, at: avoidTolls },
  };

  if (option.prominentRoads && option.prominentRoads.length > 0) {
    payload.rds = option.prominentRoads.slice();
  }
  if (avoidRoads.length > 0) {
    payload.av = avoidRoads.slice();
  }
  if (viaStops.length > 0) {
    payload.via = viaStops.map(v => ({
      n: v.label,
      lat: v.coordinates.lat,
      lng: v.coordinates.lon,
    }));
  }

  return payload;
}

/** Convert a decoded debug payload into a RouteOption for map + card replay. */
export function routeOptionFromDebugPayload(
  payload: RouteDebugPayloadV1
): RouteOption {
  const geometry = decodePolyline(payload.poly).map(p => ({
    lat: p.lat,
    lon: p.lng,
  }));

  const waypoints: SuggestedWaypoint[] = payload.pins.map((pin, i) => ({
    id: `debug-pin-${i + 1}`,
    location: pin.rd || `Pin ${i + 1}`,
    description: pin.r
      ? `#${i + 1} · ${pin.r}${pin.rd ? ` · ${pin.rd}` : ''}`
      : `#${i + 1}`,
    checked: true,
    type: pin.r === 'force-via' ? 'via_stop' : 'strategic_routing',
    coordinates: { lat: pin.lat, lon: pin.lng },
    pinReason: pin.r,
  }));

  return {
    name: payload.opt.t,
    description: `Shared debug route (build ${payload.sha})`,
    waypoints,
    distance: payload.opt.km,
    totalTwistiness: payload.opt.tw,
    freewayPct: payload.opt.fw,
    avoidHighways: payload.opt.ah ?? payload.gm?.ah ?? true,
    pathGeometry: geometry,
    prominentRoads: payload.rds?.slice(),
    strategy: 'debug-replay',
  };
}

