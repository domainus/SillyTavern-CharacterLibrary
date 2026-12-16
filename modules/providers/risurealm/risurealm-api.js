// RisuRealm API Client - SvelteKit data decoding, search, detail & PNG card download
//
// Pure helpers (`decodeRisuSvelteKit`, `normalizeRisuHit`, `getRisuAvatarUrl`,
// `getRisuCharacterUrl`, `parseRisuDownloadCount`) avoid DOM/window access at top level
// so they can be imported and unit-tested directly under Node.

import { fetchWithProxy, readJsonClassified } from '../provider-utils.js';

export const RISU_SITE_BASE = 'https://realm.risuai.net';
export const RISU_CDN_BASE = 'https://sv.risuai.xyz/resource';

const VALID_SORTS = new Set(['recommend', 'download', 'latest', 'views']);
const SAFE_ID_RE = /^[a-z0-9_-]{4,128}$/i;
const MAX_DECODE_DEPTH = 64;

// ========================================
// PURE HELPERS
// ========================================

/**
 * Validate a RisuRealm character identifier (UUID or safe slug).
 * @param {string} id
 * @returns {boolean}
 */
export function isValidRisuId(id) {
    return SAFE_ID_RE.test(String(id ?? '').trim());
}

/**
 * Build the public character page URL on RisuRealm.
 * @param {string} id
 * @returns {string}
 */
export function getRisuCharacterUrl(id) {
    const clean = String(id ?? '').trim();
    return clean ? `${RISU_SITE_BASE}/character/${encodeURIComponent(clean)}` : '';
}

/**
 * Build the CDN avatar URL for a RisuRealm resource hash/path.
 * @param {string} img
 * @returns {string}
 */
export function getRisuAvatarUrl(img) {
    const raw = String(img ?? '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    const clean = raw.replace(/^\/+/, '');
    if (!clean || clean.includes('..')) return '';
    return `${RISU_CDN_BASE}/${encodeURIComponent(clean)}`;
}

/**
 * Parse RisuRealm download count values (may be numbers or strings like "900", "4.7k", "1.2m").
 * @param {number|string|null|undefined} raw
 * @returns {number}
 */
export function parseRisuDownloadCount(raw) {
    if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(0, Math.round(raw)) : 0;
    const s = String(raw ?? '').trim().toLowerCase().replace(/,/g, '');
    if (!s) return 0;
    const match = s.match(/^(\d+(?:\.\d+)?)\s*([km])?$/);
    if (!match) {
        const parsed = parseFloat(s);
        return Number.isFinite(parsed) ? Math.max(0, Math.round(parsed)) : 0;
    }
    const base = parseFloat(match[1]);
    const suffix = match[2];
    if (suffix === 'k') return Math.round(base * 1000);
    if (suffix === 'm') return Math.round(base * 1000000);
    return Math.round(base);
}

/**
 * Decode a SvelteKit `__data.json` devalue payload (`data.nodes[1].data` table).
 * Resolves integer pool indices recursively with cycle and depth protection.
 *
 * @param {Object} json - Parsed JSON response from a RisuRealm `__data.json` endpoint
 * @returns {Object|null} Decoded root object (e.g. `{ cards, page, sort, nsfw, search }` or `{ card, descHTML }`), or null
 */
export function decodeRisuSvelteKit(json) {
    if (!json || typeof json !== 'object') return null;

    let pool = null;
    if (Array.isArray(json.nodes)) {
        const preferred = json.nodes[1];
        if (preferred && Array.isArray(preferred.data)) {
            pool = preferred.data;
        } else {
            // Fall back to the last node carrying a devalue data array
            for (let i = json.nodes.length - 1; i >= 0; i--) {
                if (json.nodes[i] && Array.isArray(json.nodes[i].data)) {
                    pool = json.nodes[i].data;
                    break;
                }
            }
        }
    } else if (Array.isArray(json.data)) {
        pool = json.data;
    }

    if (!Array.isArray(pool) || pool.length === 0) return null;

    function resolveIndex(idx, ancestors, depth) {
        if (typeof idx !== 'number') return idx;
        if (!Number.isInteger(idx)) return idx;
        if (idx < 0) {
            // SvelteKit devalue special negative indices
            if (idx === -1) return undefined;
            if (idx === -2) return null;
            if (idx === -3) return NaN;
            if (idx === -4) return Infinity;
            if (idx === -5) return -Infinity;
            if (idx === -6) return -0;
            return null;
        }
        if (idx >= pool.length) return undefined;
        if (depth > MAX_DECODE_DEPTH || ancestors.has(idx)) return undefined;

        const entry = pool[idx];
        if (entry === null || typeof entry !== 'object') return entry;

        ancestors.add(idx);
        let result;
        try {
            if (Array.isArray(entry)) {
                result = entry.map(item =>
                    typeof item === 'number' ? resolveIndex(item, ancestors, depth + 1) : item
                );
            } else {
                const obj = {};
                for (const [k, v] of Object.entries(entry)) {
                    obj[k] = typeof v === 'number' ? resolveIndex(v, ancestors, depth + 1) : v;
                }
                result = obj;
            }
        } finally {
            ancestors.delete(idx);
        }
        return result;
    }

    const decoded = resolveIndex(0, new Set(), 0);
    return (decoded && typeof decoded === 'object') ? decoded : null;
}

/**
 * Normalize a decoded RisuRealm card entry into a consistent browse/preview object.
 * @param {Object} card
 * @returns {Object|null}
 */
export function normalizeRisuHit(card) {
    if (!card || typeof card !== 'object') return null;
    const id = String(card.id ?? '').trim();
    if (!isValidRisuId(id)) return null;

    const tags = Array.isArray(card.tags)
        ? card.tags
            .filter(t => typeof t === 'string')
            .map(t => t.trim())
            .filter(Boolean)
            .slice(0, 32)
        : [];

    const name = String(card.name || 'Unnamed').trim().slice(0, 150) || 'Unnamed';
    const author = String(card.authorname || card.author || '').trim().slice(0, 120);
    const downloads = parseRisuDownloadCount(card.download);
    const downloadLabel = (typeof card.download === 'string' && card.download.trim())
        ? card.download.trim()
        : String(downloads);
    const img = String(card.img ?? '').trim();
    const avatar = getRisuAvatarUrl(img);
    const hasLore = Boolean(card.haslore);
    const hasEmotion = Boolean(card.hasEmotion);
    const hasAsset = Boolean(card.hasAsset);
    const type = String(card.type || 'normal').toLowerCase();
    const isNsfw = type === 'nsfw'
        || card.nsfw === true
        || tags.some(t => t.toLowerCase() === 'nsfw');

    const rawDate = Number(card.date);
    let createdAt = null;
    if (Number.isFinite(rawDate) && rawDate > 0) {
        // RisuRealm stores date as Unix minutes (~29_955_754 ≈ 2026)
        const ms = rawDate < 1e8
            ? rawDate * 60 * 1000
            : rawDate < 1e12
                ? rawDate * 1000
                : rawDate;
        const d = new Date(ms);
        if (!Number.isNaN(d.getTime())) createdAt = d.toISOString();
    }

    return {
        id,
        name,
        desc: String(card.desc ?? ''),
        description: String(card.desc ?? ''),
        author,
        authorname: author,
        creator: author,
        creatorId: String(card.creator ?? '').trim(),
        img,
        avatar,
        avatarUrl: avatar,
        tags,
        downloads,
        download: downloadLabel,
        haslore: hasLore,
        hasLore,
        hasEmotion,
        hasAsset,
        isNsfw,
        license: String(card.license ?? '').trim(),
        type,
        date: Number.isFinite(rawDate) ? rawDate : 0,
        createdAt,
        url: getRisuCharacterUrl(id),
    };
}

// ========================================
// NETWORK API
// ========================================

const detailCache = new Map();
const DETAIL_CACHE_CAP = 32;

function hasPngMagic(buffer) {
    if (!buffer || buffer.byteLength < 8) return false;
    const b = new Uint8Array(buffer, 0, 8);
    return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E && b[3] === 0x47
        && b[4] === 0x0D && b[5] === 0x0A && b[6] === 0x1A && b[7] === 0x0A;
}

/**
 * Search/browse characters on RisuRealm.
 *
 * @param {Object} [opts]
 * @param {number} [opts.page=1]
 * @param {string} [opts.sort='recommend'] - 'recommend' | 'download' | 'latest' | 'views'
 * @param {string} [opts.query='']
 * @param {boolean} [opts.nsfw=false]
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.transport=fetchWithProxy]
 * @returns {Promise<{ cards: Object[], page: number, sort: string, nsfw: boolean, search: string, hasMore: boolean }>}
 */
export async function searchRisuCharacters({
    page = 1,
    sort = 'recommend',
    query = '',
    nsfw = false,
    signal,
    transport = fetchWithProxy,
} = {}) {
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeSort = VALID_SORTS.has(sort) ? sort : 'recommend';
    const safeQuery = String(query ?? '').trim().slice(0, 140);
    const safeNsfw = Boolean(nsfw);

    const params = new URLSearchParams({
        page: String(safePage),
        sort: safeSort,
        q: safeQuery,
        nsfw: safeNsfw ? 'true' : 'false',
    });

    const url = `${RISU_SITE_BASE}/__data.json?${params.toString()}`;
    const resp = await transport(url, {
        signal,
        headers: { Accept: 'application/json' },
    });
    const json = await readJsonClassified(resp);
    const root = decodeRisuSvelteKit(json);
    if (!root || !Array.isArray(root.cards)) {
        throw new Error('RisuRealm returned an unexpected catalog response');
    }

    const cards = root.cards.map(normalizeRisuHit).filter(Boolean);
    return {
        cards,
        page: Number(root.page) || safePage,
        sort: String(root.sort || safeSort),
        nsfw: safeNsfw,
        search: String(root.search ?? safeQuery),
        // RisuRealm returns 30 cards per full page
        hasMore: cards.length >= 20,
    };
}

/**
 * Fetch character detail page data from RisuRealm.
 *
 * @param {string} id
 * @param {Object} [opts]
 * @param {boolean} [opts.refresh=false]
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.transport=fetchWithProxy]
 * @returns {Promise<{ card: Object, descHTML: string, raw: Object }>}
 */
export async function fetchRisuDetail(id, { refresh = false, signal, transport = fetchWithProxy } = {}) {
    const safeId = String(id ?? '').trim();
    if (!isValidRisuId(safeId)) {
        throw new Error('Invalid RisuRealm character ID');
    }
    signal?.throwIfAborted?.();

    if (!refresh && !signal && detailCache.has(safeId)) {
        return detailCache.get(safeId);
    }

    const promise = (async () => {
        const url = `${RISU_SITE_BASE}/character/${encodeURIComponent(safeId)}/__data.json`;
        const resp = await transport(url, {
            signal,
            headers: { Accept: 'application/json' },
        });
        const json = await readJsonClassified(resp);
        const root = decodeRisuSvelteKit(json);
        if (!root || !root.card || typeof root.card !== 'object') {
            throw new Error('RisuRealm character details were not found');
        }
        const card = normalizeRisuHit(root.card);
        if (!card) {
            throw new Error('RisuRealm character data is invalid');
        }
        return {
            card,
            descHTML: typeof root.descHTML === 'string' ? root.descHTML : '',
            raw: root,
        };
    })().catch(err => {
        if (detailCache.get(safeId) === promise) detailCache.delete(safeId);
        throw err;
    });

    if (!signal) {
        if (detailCache.size >= DETAIL_CACHE_CAP) {
            detailCache.delete(detailCache.keys().next().value);
        }
        detailCache.set(safeId, promise);
    }
    return promise;
}

/**
 * Download the embedded-metadata PNG card from RisuRealm.
 * Tries `png-v3` first, falling back to `png-v2` if v3 fails or returns non-PNG content.
 *
 * @param {string} id
 * @param {Object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.transport=fetchWithProxy]
 * @returns {Promise<{ buffer: ArrayBuffer, format: 'png-v3'|'png-v2' }>}
 */
export async function downloadRisuPng(id, { signal, transport = fetchWithProxy } = {}) {
    const safeId = String(id ?? '').trim();
    if (!isValidRisuId(safeId)) {
        throw new Error('Invalid RisuRealm character ID');
    }
    signal?.throwIfAborted?.();

    const encodedId = encodeURIComponent(safeId);
    const attempts = [
        { format: 'png-v3', url: `${RISU_SITE_BASE}/api/v1/download/png-v3/${encodedId}?non_commercial=true` },
        { format: 'png-v2', url: `${RISU_SITE_BASE}/api/v1/download/png-v2/${encodedId}?non_commercial=true` },
    ];

    let lastError = null;
    for (const attempt of attempts) {
        signal?.throwIfAborted?.();
        try {
            const resp = await transport(attempt.url, { signal });
            if (!resp.ok) {
                throw new Error(`HTTP ${resp.status}`);
            }
            const buffer = await resp.arrayBuffer();
            if (!hasPngMagic(buffer)) {
                throw new Error(`RisuRealm ${attempt.format} download did not return a valid PNG`);
            }
            return { buffer, format: attempt.format };
        } catch (err) {
            if (err?.name === 'AbortError') throw err;
            lastError = err;
        }
    }

    throw lastError || new Error('Failed to download RisuRealm character PNG');
}

export function clearRisuDetailCache(id) {
    if (id) detailCache.delete(String(id).trim());
    else detailCache.clear();
}
