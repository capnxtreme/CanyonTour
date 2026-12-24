import { Coordinates } from '../../types';
import { corridorCacheKey } from './corridorPolygon';

export interface OsmCacheData {
  elements: unknown[];
}

export const OSM_IDB_NAME = 'canyon-tour-osm';
export const OSM_IDB_VERSION = 1;
export const OSM_IDB_STORE = 'corridors';
/** Persist fetched corridors for a week. */
export const OSM_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Cap persisted corridors; oldest (by fetchedAt) are evicted first. */
export const OSM_CACHE_MAX_ENTRIES = 10;

interface StoredEntry {
  key: string;
  data: OsmCacheData;
  fetchedAt: number;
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
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OSM_IDB_STORE)) {
        const store = db.createObjectStore(OSM_IDB_STORE, { keyPath: 'key' });
        store.createIndex('fetchedAt', 'fetchedAt', { unique: false });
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

/**
 * Reads a corridor from IndexedDB when available. Returns null on miss,
 * expiry, or when IndexedDB is unavailable (Node, private mode, tests).
 */
export async function readOsmCorridorCache(
  start: Coordinates,
  end: Coordinates,
  now = Date.now()
): Promise<OsmCacheData | null> {
  const db = await openDb();
  if (!db) return null;

  const key = corridorCacheKey(start, end);
  try {
    const tx = db.transaction(OSM_IDB_STORE, 'readonly');
    const store = tx.objectStore(OSM_IDB_STORE);
    const entry = (await idbReq(store.get(key))) as StoredEntry | undefined;
    db.close();

    if (!entry?.data) return null;
    if (now - entry.fetchedAt > OSM_CACHE_TTL_MS) {
      // Expired — best-effort delete, ignore failures.
      void deleteOsmCorridorCacheKey(key);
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
  const db = await openDb();
  if (!db) return;

  const key = corridorCacheKey(start, end);
  const entry: StoredEntry = { key, data, fetchedAt: now };

  try {
    const tx = db.transaction(OSM_IDB_STORE, 'readwrite');
    const store = tx.objectStore(OSM_IDB_STORE);
    await idbReq(store.put(entry));
    await evictOldestIfNeeded(store);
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

async function evictOldestIfNeeded(store: IDBObjectStore): Promise<void> {
  const all = (await idbReq(store.getAll())) as StoredEntry[];
  if (all.length <= OSM_CACHE_MAX_ENTRIES) return;

  all.sort((a, b) => a.fetchedAt - b.fetchedAt);
  const toRemove = all.length - OSM_CACHE_MAX_ENTRIES;
  for (let i = 0; i < toRemove; i++) {
    await idbReq(store.delete(all[i].key));
  }
}

async function deleteOsmCorridorCacheKey(key: string): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(OSM_IDB_STORE, 'readwrite');
    await idbReq(tx.objectStore(OSM_IDB_STORE).delete(key));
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

/** Clears every persisted corridor (tests + live benchmarks). */
export async function clearOsmCorridorIdbCache(): Promise<void> {
  const db = await openDb();
  if (!db) return;
  try {
    const tx = db.transaction(OSM_IDB_STORE, 'readwrite');
    await idbReq(tx.objectStore(OSM_IDB_STORE).clear());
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
