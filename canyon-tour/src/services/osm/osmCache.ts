import { Coordinates } from '../../types';
import { corridorCacheKey } from './corridorPolygon';

export interface OsmCacheData {
  elements: unknown[];
}

export const OSM_IDB_NAME = 'canyon-tour-osm';
/**
 * v2 added reusable geographic `tiles` (+ `locals`) stores alongside corridors.
 * v3 arterial-only tile keys (`tile:a:…`) so slim regional tiles never collide
 * with older payloads that may have mixed residential into the same cell.
 */
export const OSM_IDB_VERSION = 3;
export const OSM_IDB_STORE = 'corridors';
export const OSM_IDB_TILE_STORE = 'tiles';
export const OSM_IDB_LOCAL_STORE = 'locals';
/** Persist fetched corridors / tiles for a week. */
export const OSM_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Cap persisted exact-corridor entries; oldest (by fetchedAt) are evicted first. */
export const OSM_CACHE_MAX_ENTRIES = 10;
/**
 * Cap persisted 0.5° tiles (regional reuse across nearby Start→End searches).
 * A single 3+ hr discovery search uses ~24–26 tiles; 48 thrashed after two
 * regions (e.g. San Diego + Denver). 240 holds several metro discovery sets.
 */
export const OSM_TILE_CACHE_MAX_ENTRIES = 240;
/** Cap persisted endpoint local buffers (residential + unclassified near pins). */
export const OSM_LOCAL_CACHE_MAX_ENTRIES = 24;
/** Coarse geographic tile size in degrees (~55 km at mid-latitudes). */
export const OSM_TILE_SIZE_DEG = 0.5;
/**
 * Road-filter tier embedded in tile keys. `a` = arterials + links only
 * (no residential / unclassified). Bumping this invalidates the tile namespace.
 */
export const OSM_TILE_ROAD_FILTER = 'a';
/** Round endpoint locals so nearby destinations share a buffer. */
export const OSM_LOCAL_KEY_DECIMALS = 2;

interface StoredEntry {
  key: string;
  data: OsmCacheData;
  fetchedAt: number;
  /**
   * Geographic tiles filled from a rotated-corridor polygon are incomplete
   * (only roads inside the strip). Only `complete: true` tiles (bbox fetches)
   * count as reusable regional hits.
   */
  complete?: boolean;
  /** Optional AABB for region-coverage entries stored in the corridors store. */
  south?: number;
  west?: number;
  north?: number;
  east?: number;
}

export interface OsmTileCoverage {
  /** Tile keys covering the requested corridor bbox. */
  tileKeys: string[];
  /** South, west, north, east of the corridor ring. */
  bbox: { south: number; west: number; north: number; east: number };
}

function hasIndexedDb(): boolean {
  try {
    return typeof indexedDB !== 'undefined' && indexedDB !== null;
  } catch {
    return false;
  }
}

function openDb(): Promise<IDBDatabase | null> {
  if (!hasIndexedDb()) return Promise.resolve(null);

  return new Promise(resolve => {
    let request: IDBOpenDBRequest;
    try {
      request = indexedDB.open(OSM_IDB_NAME, OSM_IDB_VERSION);
    } catch {
      resolve(null);
      return;
    }

    request.onerror = () => resolve(null);
    request.onblocked = () => resolve(null);
    request.onupgradeneeded = event => {
      const db = request.result;
      const oldVersion = event.oldVersion ?? 0;
      if (!db.objectStoreNames.contains(OSM_IDB_STORE)) {
        const store = db.createObjectStore(OSM_IDB_STORE, { keyPath: 'key' });
        store.createIndex('fetchedAt', 'fetchedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(OSM_IDB_TILE_STORE)) {
        const tiles = db.createObjectStore(OSM_IDB_TILE_STORE, { keyPath: 'key' });
        tiles.createIndex('fetchedAt', 'fetchedAt', { unique: false });
      } else if (oldVersion > 0 && oldVersion < 3) {
        // Drop legacy `tile:lat,lon` entries so arterial-only `tile:a:…` keys
        // never mix with older mixed-highway tile payloads.
        const tx = (event.target as IDBOpenDBRequest).transaction;
        try {
          tx?.objectStore(OSM_IDB_TILE_STORE).clear();
        } catch {
          /* ignore */
        }
      }
      if (!db.objectStoreNames.contains(OSM_IDB_LOCAL_STORE)) {
        const locals = db.createObjectStore(OSM_IDB_LOCAL_STORE, { keyPath: 'key' });
        locals.createIndex('fetchedAt', 'fetchedAt', { unique: false });
      }
    };
    request.onsuccess = () => resolve(request.result);
  });
}

function idbReq<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error('IndexedDB request failed'));
  });
}

function roundCoord(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** Floors lat/lon onto the 0.5° grid and returns a stable arterial-tier tile key. */
export function osmTileKey(lat: number, lon: number, sizeDeg = OSM_TILE_SIZE_DEG): string {
  const tileLat = Math.floor(lat / sizeDeg) * sizeDeg;
  const tileLon = Math.floor(lon / sizeDeg) * sizeDeg;
  // One decimal is enough for 0.5° steps and keeps keys stable.
  return `tile:${OSM_TILE_ROAD_FILTER}:${tileLat.toFixed(1)},${tileLon.toFixed(1)}`;
}

/**
 * Parses `tile:a:lat,lon` (v3+) or legacy `tile:lat,lon` back to the tile's
 * south-west corner. Legacy keys are accepted for bbox math only — they are
 * never written after the v3 arterial-tier bump.
 */
export function parseOsmTileKey(key: string): { south: number; west: number } | null {
  const match =
    /^tile:(?:[a-z]+:)?(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(key);
  if (!match) return null;
  return { south: Number(match[1]), west: Number(match[2]) };
}

/** Axis-aligned bbox for a tile key (half-open on the north/east edges). */
export function osmTileBBox(
  key: string,
  sizeDeg = OSM_TILE_SIZE_DEG
): { south: number; west: number; north: number; east: number } | null {
  const corner = parseOsmTileKey(key);
  if (!corner) return null;
  return {
    south: corner.south,
    west: corner.west,
    north: corner.south + sizeDeg,
    east: corner.west + sizeDeg,
  };
}

/** All 0.5° tile keys that intersect an axis-aligned bbox. */
export function tilesCoveringBBox(
  south: number,
  west: number,
  north: number,
  east: number,
  sizeDeg = OSM_TILE_SIZE_DEG
): string[] {
  const latStart = Math.floor(south / sizeDeg) * sizeDeg;
  const lonStart = Math.floor(west / sizeDeg) * sizeDeg;
  const latEnd = Math.floor(north / sizeDeg) * sizeDeg;
  const lonEnd = Math.floor(east / sizeDeg) * sizeDeg;
  // Integer step counts avoid float drift on repeated `+= sizeDeg`.
  const latSteps = Math.max(0, Math.round((latEnd - latStart) / sizeDeg));
  const lonSteps = Math.max(0, Math.round((lonEnd - lonStart) / sizeDeg));

  const keys: string[] = [];
  for (let i = 0; i <= latSteps; i++) {
    for (let j = 0; j <= lonSteps; j++) {
      keys.push(osmTileKey(latStart + i * sizeDeg, lonStart + j * sizeDeg, sizeDeg));
    }
  }
  return keys;
}

/** Great-circle distance in km between two lat/lon points (WGS84 sphere). */
export function haversineKm(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number }
): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLon = toRad(b.lon - a.lon);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * True when the tile rectangle intersects a disk of `radiusKm` around `center`
 * (closest-point-on-rect distance ≤ radius).
 */
export function tileIntersectsDisk(
  tileKey: string,
  center: Coordinates,
  radiusKm: number,
  sizeDeg = OSM_TILE_SIZE_DEG
): boolean {
  const bbox = osmTileBBox(tileKey, sizeDeg);
  if (!bbox || !(radiusKm > 0)) return false;
  const clampedLat = Math.min(Math.max(center.lat, bbox.south), bbox.north);
  const clampedLon = Math.min(Math.max(center.lon, bbox.west), bbox.east);
  return haversineKm(center, { lat: clampedLat, lon: clampedLon }) <= radiusKm;
}

/** Distance from `center` to the tile's geographic midpoint (km). */
export function tileCenterDistanceKm(
  tileKey: string,
  center: Coordinates,
  sizeDeg = OSM_TILE_SIZE_DEG
): number {
  const bbox = osmTileBBox(tileKey, sizeDeg);
  if (!bbox) return Infinity;
  return haversineKm(center, {
    lat: (bbox.south + bbox.north) / 2,
    lon: (bbox.west + bbox.east) / 2,
  });
}

/**
 * 0.5° tiles that intersect a search disk — drops AABB corner tiles that
 * never touch the discovery radius (keeps 3+ hrs metro dumps sane).
 */
export function tilesCoveringDisk(
  center: Coordinates,
  radiusKm: number,
  sizeDeg = OSM_TILE_SIZE_DEG
): string[] {
  if (!(radiusKm > 0) || !Number.isFinite(radiusKm)) return [];
  const latDelta = radiusKm / 111.32;
  const lonDelta =
    radiusKm / (111.32 * Math.max(0.2, Math.cos((center.lat * Math.PI) / 180)));
  const aabb = tilesCoveringBBox(
    center.lat - latDelta,
    center.lon - lonDelta,
    center.lat + latDelta,
    center.lon + lonDelta,
    sizeDeg
  );
  return aabb.filter(key => tileIntersectsDisk(key, center, radiusKm, sizeDeg));
}

/** Tile coverage for a corridor ring (rotated polygon → AABB → 0.5° tiles). */
export function tilesCoveringRing(
  ring: Coordinates[],
  sizeDeg = OSM_TILE_SIZE_DEG
): OsmTileCoverage {
  let south = Infinity;
  let west = Infinity;
  let north = -Infinity;
  let east = -Infinity;
  for (const p of ring) {
    if (p.lat < south) south = p.lat;
    if (p.lat > north) north = p.lat;
    if (p.lon < west) west = p.lon;
    if (p.lon > east) east = p.lon;
  }
  return {
    tileKeys: tilesCoveringBBox(south, west, north, east, sizeDeg),
    bbox: { south, west, north, east },
  };
}

/** Cache key for residential/unclassified buffers near an endpoint. */
export function osmLocalCacheKey(
  coords: Coordinates,
  decimals = OSM_LOCAL_KEY_DECIMALS
): string {
  return `local:${roundCoord(coords.lat, decimals)},${roundCoord(coords.lon, decimals)}`;
}

type OsmElement = {
  type?: string;
  id?: number | string;
  lat?: number;
  lon?: number;
  nodes?: Array<number | string>;
  tags?: Record<string, unknown>;
};

function elementIdentity(el: OsmElement): string | null {
  if (el.type == null || el.id == null) return null;
  return `${el.type}/${el.id}`;
}

/** Merges Overpass element arrays, deduping by `type + id` (first wins). */
export function mergeOsmElements(
  ...groups: Array<Iterable<unknown> | null | undefined>
): unknown[] {
  const seen = new Set<string>();
  const out: unknown[] = [];
  for (const group of groups) {
    if (!group) continue;
    for (const raw of group) {
      const el = raw as OsmElement;
      const id = elementIdentity(el);
      if (id == null) {
        out.push(raw);
        continue;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(raw);
    }
  }
  return out;
}

const ARTERIAL_HIGHWAYS = new Set([
  'motorway',
  'trunk',
  'primary',
  'secondary',
  'tertiary',
  'motorway_link',
  'trunk_link',
  'primary_link',
  'secondary_link',
  'tertiary_link',
]);

const LOCAL_HIGHWAYS = new Set(['residential', 'unclassified']);

function isArterialWay(el: OsmElement): boolean {
  return el.type === 'way' && ARTERIAL_HIGHWAYS.has(String(el.tags?.highway ?? ''));
}

function isLocalWay(el: OsmElement): boolean {
  return el.type === 'way' && LOCAL_HIGHWAYS.has(String(el.tags?.highway ?? ''));
}

/**
 * Partitions Overpass elements into per-tile arterial buckets (ways that
 * touch a tile, plus every node those ways reference). Local-only ways
 * (residential / unclassified) are omitted from tiles.
 */
export function partitionArterialsIntoTiles(
  elements: unknown[],
  tileKeys: string[],
  sizeDeg = OSM_TILE_SIZE_DEG
): Map<string, OsmCacheData> {
  const wanted = new Set(tileKeys);
  const buckets = new Map<string, { elements: unknown[]; ids: Set<string> }>();
  for (const key of tileKeys) {
    buckets.set(key, { elements: [], ids: new Set() });
  }

  const nodesById = new Map<string | number, OsmElement>();
  for (const raw of elements) {
    const el = raw as OsmElement;
    if (el.type === 'node' && el.id != null) nodesById.set(el.id, el);
  }

  const addToBucket = (key: string, raw: unknown) => {
    const bucket = buckets.get(key);
    if (!bucket) return;
    const id = elementIdentity(raw as OsmElement);
    if (id != null) {
      if (bucket.ids.has(id)) return;
      bucket.ids.add(id);
    }
    bucket.elements.push(raw);
  };

  for (const raw of elements) {
    const el = raw as OsmElement;
    if (!isArterialWay(el) || !el.nodes?.length) continue;

    const touched = new Set<string>();
    for (const nodeId of el.nodes) {
      const node = nodesById.get(nodeId);
      if (node?.lat == null || node.lon == null) continue;
      const key = osmTileKey(node.lat, node.lon, sizeDeg);
      if (wanted.has(key)) touched.add(key);
    }
    if (touched.size === 0) continue;

    for (const key of touched) {
      addToBucket(key, raw);
      for (const nodeId of el.nodes) {
        const node = nodesById.get(nodeId);
        if (node) addToBucket(key, node);
      }
    }
  }

  const out = new Map<string, OsmCacheData>();
  for (const [key, bucket] of buckets) {
    out.set(key, { elements: bucket.elements });
  }
  return out;
}

/** Extracts residential + unclassified ways (and their nodes) for local caches. */
export function extractLocalElements(elements: unknown[]): OsmCacheData {
  const nodesById = new Map<string | number, OsmElement>();
  for (const raw of elements) {
    const el = raw as OsmElement;
    if (el.type === 'node' && el.id != null) nodesById.set(el.id, el);
  }

  const out: unknown[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    const id = elementIdentity(raw as OsmElement);
    if (id != null) {
      if (seen.has(id)) return;
      seen.add(id);
    }
    out.push(raw);
  };

  for (const raw of elements) {
    const el = raw as OsmElement;
    if (!isLocalWay(el) || !el.nodes?.length) continue;
    push(raw);
    for (const nodeId of el.nodes) {
      const node = nodesById.get(nodeId);
      if (node) push(node);
    }
  }
  return { elements: out };
}

async function readStoreEntry(
  storeName: string,
  key: string,
  now: number
): Promise<OsmCacheData | null> {
  const db = await openDb();
  if (!db) return null;
  if (!db.objectStoreNames.contains(storeName)) {
    db.close();
    return null;
  }

  try {
    const tx = db.transaction(storeName, 'readonly');
    const store = tx.objectStore(storeName);
    const entry = (await idbReq(store.get(key))) as StoredEntry | undefined;
    db.close();

    if (!entry?.data) return null;
    if (now - entry.fetchedAt > OSM_CACHE_TTL_MS) {
      void deleteStoreKey(storeName, key);
      return null;
    }
    return entry.data;
  } catch {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    return null;
  }
}

async function writeStoreEntry(
  storeName: string,
  key: string,
  data: OsmCacheData,
  now: number,
  maxEntries: number
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  if (!db.objectStoreNames.contains(storeName)) {
    db.close();
    return;
  }

  const entry: StoredEntry = { key, data, fetchedAt: now };
  try {
    const tx = db.transaction(storeName, 'readwrite');
    const store = tx.objectStore(storeName);
    await idbReq(store.put(entry));
    await evictOldestIfNeeded(store, maxEntries);
  } catch {
    /* graceful no-op */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

async function deleteStoreKey(storeName: string, key: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  if (!db.objectStoreNames.contains(storeName)) {
    db.close();
    return;
  }
  try {
    const tx = db.transaction(storeName, 'readwrite');
    await idbReq(tx.objectStore(storeName).delete(key));
  } catch {
    /* ignore */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

async function clearStore(storeName: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  if (!db.objectStoreNames.contains(storeName)) {
    db.close();
    return;
  }
  try {
    const tx = db.transaction(storeName, 'readwrite');
    await idbReq(tx.objectStore(storeName).clear());
  } catch {
    /* ignore */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

async function evictOldestIfNeeded(
  store: IDBObjectStore,
  maxEntries: number
): Promise<void> {
  const all = (await idbReq(store.getAll())) as StoredEntry[];
  if (all.length <= maxEntries) return;

  all.sort((a, b) => a.fetchedAt - b.fetchedAt);
  const toRemove = all.length - maxEntries;
  for (let i = 0; i < toRemove; i++) {
    await idbReq(store.delete(all[i].key));
  }
}

/**
 * Reads a corridor from IndexedDB when available. Returns null on miss,
 * expiry, or when IndexedDB is unavailable (Node, private mode, tests).
 */
export async function readOsmCorridorCache(
  start: Coordinates,
  end: Coordinates,
  now = Date.now()
): Promise<OsmCacheData | null> {
  return readStoreEntry(OSM_IDB_STORE, corridorCacheKey(start, end), now);
}

/**
 * Writes a corridor into IndexedDB and evicts oldest entries past the cap.
 * No-ops when IndexedDB is unavailable.
 */
export async function writeOsmCorridorCache(
  start: Coordinates,
  end: Coordinates,
  data: OsmCacheData,
  now = Date.now()
): Promise<void> {
  await writeStoreEntry(
    OSM_IDB_STORE,
    corridorCacheKey(start, end),
    data,
    now,
    OSM_CACHE_MAX_ENTRIES
  );
}

async function readTileEntry(
  tileKey: string,
  now: number
): Promise<StoredEntry | null> {
  const db = await openDb();
  if (!db) return null;
  if (!db.objectStoreNames.contains(OSM_IDB_TILE_STORE)) {
    db.close();
    return null;
  }
  try {
    const tx = db.transaction(OSM_IDB_TILE_STORE, 'readonly');
    const entry = (await idbReq(
      tx.objectStore(OSM_IDB_TILE_STORE).get(tileKey)
    )) as StoredEntry | undefined;
    db.close();
    if (!entry?.data) return null;
    if (now - entry.fetchedAt > OSM_CACHE_TTL_MS) {
      void deleteStoreKey(OSM_IDB_TILE_STORE, tileKey);
      return null;
    }
    return entry;
  } catch {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    return null;
  }
}

/**
 * Reads one geographic tile; null on miss / expiry / incomplete / no IndexedDB.
 * Incomplete (polygon-sourced) tiles are ignored so neighboring corridors
 * never reuse a half-filled 0.5° cell.
 */
export async function readOsmTileCache(
  tileKey: string,
  now = Date.now()
): Promise<OsmCacheData | null> {
  const entry = await readTileEntry(tileKey, now);
  if (!entry?.data) return null;
  if (entry.complete === false) return null;
  return entry.data;
}

/** Writes one geographic tile. Pass `complete: false` for polygon backfills. */
export async function writeOsmTileCache(
  tileKey: string,
  data: OsmCacheData,
  now = Date.now(),
  complete = true
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  if (!db.objectStoreNames.contains(OSM_IDB_TILE_STORE)) {
    db.close();
    return;
  }

  const entry: StoredEntry = { key: tileKey, data, fetchedAt: now, complete };
  try {
    const tx = db.transaction(OSM_IDB_TILE_STORE, 'readwrite');
    const store = tx.objectStore(OSM_IDB_TILE_STORE);
    // Never downgrade a complete tile to incomplete.
    const existing = (await idbReq(store.get(tileKey))) as StoredEntry | undefined;
    if (existing?.complete && !complete) {
      db.close();
      return;
    }
    await idbReq(store.put(entry));
    await evictOldestIfNeeded(store, OSM_TILE_CACHE_MAX_ENTRIES);
  } catch {
    /* graceful no-op */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Reads many tiles. Returns hits plus the keys that still need a network fetch.
 * Only complete tiles count as hits.
 */
export async function readOsmTiles(
  tileKeys: string[],
  now = Date.now()
): Promise<{ hits: Map<string, OsmCacheData>; missing: string[] }> {
  const hits = new Map<string, OsmCacheData>();
  const missing: string[] = [];
  for (const key of tileKeys) {
    const hit = await readOsmTileCache(key, now);
    // Complete empty tiles count as hits (ocean / desert cells).
    if (hit && Array.isArray(hit.elements)) {
      hits.set(key, hit);
    } else {
      missing.push(key);
    }
  }
  return { hits, missing };
}

/** Persists several tile payloads. */
export async function writeOsmTiles(
  tiles: Map<string, OsmCacheData> | Iterable<[string, OsmCacheData]>,
  now = Date.now(),
  complete = true
): Promise<void> {
  for (const [key, data] of tiles) {
    if (!data || !Array.isArray(data.elements)) continue;
    // Complete empty tiles (ocean / desert) are worth caching so coastal
    // discovery does not re-query them; incomplete empties are skipped.
    if (data.elements.length === 0 && !complete) continue;
    await writeOsmTileCache(key, data, now, complete);
  }
}

/**
 * Finds a previously cached corridor region whose AABB fully covers `bbox`.
 * Enables 0-network reuse when Hooleys→Barona sits inside a prior
 * Hooleys→Wynola download even before complete 0.5° tiles exist.
 */
export async function findCoveringOsmRegion(
  bbox: { south: number; west: number; north: number; east: number },
  now = Date.now()
): Promise<OsmCacheData | null> {
  const db = await openDb();
  if (!db) return null;
  if (!db.objectStoreNames.contains(OSM_IDB_STORE)) {
    db.close();
    return null;
  }

  try {
    const tx = db.transaction(OSM_IDB_STORE, 'readonly');
    const all = (await idbReq(tx.objectStore(OSM_IDB_STORE).getAll())) as StoredEntry[];
    db.close();

    let best: StoredEntry | null = null;
    for (const entry of all) {
      if (!entry?.data?.elements?.length) continue;
      if (now - entry.fetchedAt > OSM_CACHE_TTL_MS) continue;
      if (
        entry.south == null ||
        entry.west == null ||
        entry.north == null ||
        entry.east == null
      ) {
        continue;
      }
      const covers =
        entry.south <= bbox.south &&
        entry.west <= bbox.west &&
        entry.north >= bbox.north &&
        entry.east >= bbox.east;
      if (!covers) continue;
      if (!best || entry.fetchedAt > best.fetchedAt) best = entry;
    }
    return best?.data ?? null;
  } catch {
    try {
      db.close();
    } catch {
      /* ignore */
    }
    return null;
  }
}

/** Writes a corridor payload plus its AABB for later region-coverage reuse. */
export async function writeOsmCorridorCacheWithBBox(
  start: Coordinates,
  end: Coordinates,
  data: OsmCacheData,
  bbox: { south: number; west: number; north: number; east: number },
  now = Date.now()
): Promise<void> {
  const db = await openDb();
  if (!db) return;
  if (!db.objectStoreNames.contains(OSM_IDB_STORE)) {
    db.close();
    return;
  }

  const key = corridorCacheKey(start, end);
  const entry: StoredEntry = {
    key,
    data,
    fetchedAt: now,
    south: bbox.south,
    west: bbox.west,
    north: bbox.north,
    east: bbox.east,
  };

  try {
    const tx = db.transaction(OSM_IDB_STORE, 'readwrite');
    const store = tx.objectStore(OSM_IDB_STORE);
    await idbReq(store.put(entry));
    await evictOldestIfNeeded(store, OSM_CACHE_MAX_ENTRIES);
  } catch {
    /* graceful no-op */
  } finally {
    try {
      db.close();
    } catch {
      /* ignore */
    }
  }
}

/** Reads the residential/unclassified buffer for an endpoint. */
export async function readOsmLocalCache(
  coords: Coordinates,
  now = Date.now()
): Promise<OsmCacheData | null> {
  return readStoreEntry(OSM_IDB_LOCAL_STORE, osmLocalCacheKey(coords), now);
}

/** Writes the residential/unclassified buffer for an endpoint. */
export async function writeOsmLocalCache(
  coords: Coordinates,
  data: OsmCacheData,
  now = Date.now()
): Promise<void> {
  await writeStoreEntry(
    OSM_IDB_LOCAL_STORE,
    osmLocalCacheKey(coords),
    data,
    now,
    OSM_LOCAL_CACHE_MAX_ENTRIES
  );
}

/** Clears every persisted corridor / tile / local (tests + live benchmarks). */
export async function clearOsmCorridorIdbCache(): Promise<void> {
  await clearStore(OSM_IDB_STORE);
  await clearStore(OSM_IDB_TILE_STORE);
  await clearStore(OSM_IDB_LOCAL_STORE);
}
