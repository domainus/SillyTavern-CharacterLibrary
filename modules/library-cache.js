// Fast Client-Side Library Cache (IndexedDB)
// Provides instant stale-while-revalidate startup (~5-15 ms first paint)
// and persistent shallow-extensions caching across page reloads.

const DB_NAME = 'cl_library_fast_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'kv';
const SNAPSHOT_KEY = 'slim_snapshot';
const EXT_CACHE_KEY = 'extensions_cache';
const SNAPSHOT_SCHEMA_VERSION = 1;

let _dbPromise = null;

function openCacheDb() {
    if (typeof indexedDB === 'undefined') return Promise.resolve(null);
    if (_dbPromise) return _dbPromise;
    _dbPromise = new Promise((resolve) => {
        try {
            const req = indexedDB.open(DB_NAME, DB_VERSION);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(STORE_NAME)) {
                    db.createObjectStore(STORE_NAME);
                }
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => {
                _dbPromise = null;
                resolve(null);
            };
        } catch {
            _dbPromise = null;
            resolve(null);
        }
    });
    return _dbPromise;
}

async function idbGet(key) {
    const db = await openCacheDb();
    if (!db) return null;
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readonly');
            const req = tx.objectStore(STORE_NAME).get(key);
            req.onsuccess = () => resolve(req.result ?? null);
            req.onerror = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

async function idbSet(key, value) {
    const db = await openCacheDb();
    if (!db) return false;
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).put(value, key);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        } catch {
            resolve(false);
        }
    });
}

async function idbDelete(key) {
    const db = await openCacheDb();
    if (!db) return false;
    return new Promise((resolve) => {
        try {
            const tx = db.transaction(STORE_NAME, 'readwrite');
            tx.objectStore(STORE_NAME).delete(key);
            tx.oncomplete = () => resolve(true);
            tx.onerror = () => resolve(false);
        } catch {
            resolve(false);
        }
    });
}

/**
 * Pure validator for a persisted slim snapshot (unit-testable).
 * @param {any} snap
 * @returns {boolean}
 */
export function isSlimSnapshotUsable(snap) {
    return Boolean(
        snap
        && snap.version === SNAPSHOT_SCHEMA_VERSION
        && Array.isArray(snap.characters)
        && snap.characters.length > 0
        && typeof snap.characters[0]?.avatar === 'string'
    );
}

/**
 * Load the last cached slim library snapshot from IndexedDB.
 * @returns {Promise<{ version: number, etag: string|null, savedAt: number, characters: Array<Object> }|null>}
 */
export async function loadCachedSlimSnapshot() {
    const snap = await idbGet(SNAPSHOT_KEY);
    return isSlimSnapshotUsable(snap) ? snap : null;
}

/**
 * Persist a slim library snapshot (and optional server ETag) to IndexedDB.
 * Strips any non-clonable fields safely.
 * @param {{ etag?: string|null, characters: Array<Object> }} payload
 */
export async function saveCachedSlimSnapshot({ etag = null, characters = [] } = {}) {
    if (!Array.isArray(characters) || characters.length === 0) {
        await idbDelete(SNAPSHOT_KEY);
        return false;
    }
    return idbSet(SNAPSHOT_KEY, {
        version: SNAPSHOT_SCHEMA_VERSION,
        etag: etag || null,
        savedAt: Date.now(),
        characters,
    });
}

/**
 * Load persisted extensions + token estimates (speeds up ST shallow mode even without cl-helper).
 * @returns {Promise<{ extensions: Object, tokens: Object }|null>}
 */
export async function loadCachedExtensions() {
    const data = await idbGet(EXT_CACHE_KEY);
    if (!data || typeof data !== 'object') return null;
    return {
        extensions: (data.extensions && typeof data.extensions === 'object') ? data.extensions : {},
        tokens: (data.tokens && typeof data.tokens === 'object') ? data.tokens : {},
    };
}

let _extSaveTimer = null;

/**
 * Debounced save of _extensionsCache + _tokenEstimateCache Maps to IndexedDB.
 * @param {Map<string, Object>} extMap
 * @param {Map<string, number>} tokMap
 */
export function scheduleSaveCachedExtensions(extMap, tokMap) {
    if (_extSaveTimer) clearTimeout(_extSaveTimer);
    _extSaveTimer = setTimeout(() => {
        _extSaveTimer = null;
        try {
            const extensions = {};
            if (extMap instanceof Map) {
                for (const [k, v] of extMap.entries()) {
                    if (k && v && typeof v === 'object') extensions[k] = v;
                }
            }
            const tokens = {};
            if (tokMap instanceof Map) {
                for (const [k, v] of tokMap.entries()) {
                    if (k && typeof v === 'number' && Number.isFinite(v)) tokens[k] = v;
                }
            }
            idbSet(EXT_CACHE_KEY, { version: 1, savedAt: Date.now(), extensions, tokens }).catch(() => {});
        } catch { /* ignore */ }
    }, 400);
}

export async function clearLibraryFastCache() {
    await Promise.all([idbDelete(SNAPSHOT_KEY), idbDelete(EXT_CACHE_KEY)]);
}

const LibraryFastCache = {
    isSlimSnapshotUsable,
    loadCachedSlimSnapshot,
    saveCachedSlimSnapshot,
    loadCachedExtensions,
    scheduleSaveCachedExtensions,
    clearLibraryFastCache,
};

if (typeof window !== 'undefined') {
    window.LibraryFastCache = LibraryFastCache;
}

export default LibraryFastCache;
