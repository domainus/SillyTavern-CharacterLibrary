// AICharacterCards (AICC) API Client - search, detail & PNG card download
//
// Pure helpers (`normalizeAiccCard`, `getAiccAvatarUrl`, `getAiccCharacterUrl`,
// `isValidAiccId`) avoid DOM/window access at top level so they can be imported
// and unit-tested directly under Node.

import { fetchWithProxy, readJsonClassified } from '../provider-utils.js';

export const AICC_API_BASE = 'https://api.aicharactercards.com';
export const AICC_SITE_BASE = 'https://aicharactercards.com';

const SAFE_ID_RE = /^[a-z0-9_-]{1,128}$/i;

// ========================================
// PURE HELPERS
// ========================================

/**
 * Validate an AICharacterCards card identifier (numeric ID or UUID/slug).
 * @param {string|number} id
 * @returns {boolean}
 */
export function isValidAiccId(id) {
    return SAFE_ID_RE.test(String(id ?? '').trim());
}

/**
 * Build the public character page URL on aicharactercards.com.
 * @param {string|number} id
 * @returns {string}
 */
export function getAiccCharacterUrl(id) {
    const clean = String(id ?? '').trim();
    return clean ? `${AICC_SITE_BASE}/cards/${encodeURIComponent(clean)}` : '';
}

/**
 * Resolve an AICC `imageUrl` (relative `/uploads/...` or absolute HTTPS URL) to a full URL.
 * @param {string} imageUrl
 * @returns {string}
 */
export function getAiccAvatarUrl(imageUrl) {
    const raw = String(imageUrl ?? '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    if (raw.includes('..')) return '';
    const path = raw.startsWith('/') ? raw : `/${raw}`;
    return `${AICC_API_BASE}${path}`;
}

/**
 * Normalize a raw AICharacterCards API card object (from search or detail endpoints).
 * @param {Object} card
 * @returns {Object|null}
 */
export function normalizeAiccCard(card) {
    if (!card || typeof card !== 'object') return null;
    const id = String(card.id ?? '').trim();
    if (!isValidAiccId(id)) return null;

    const tags = Array.isArray(card.tags)
        ? card.tags
            .map(t => (typeof t === 'string' ? t : t?.name))
            .filter(t => typeof t === 'string')
            .map(t => t.trim())
            .filter(Boolean)
            .slice(0, 40)
        : [];

    const title = String(card.title || card.name || 'Unnamed').trim().slice(0, 150) || 'Unnamed';
    const author = String(card.author || card.creator || '').trim().slice(0, 120);
    const avatar = getAiccAvatarUrl(card.imageUrl);
    const downloadCount = Number.isFinite(Number(card.downloadCount)) ? Math.max(0, Number(card.downloadCount)) : 0;
    const ratingAvg = (card.ratingAvg !== null && card.ratingAvg !== undefined && Number.isFinite(Number(card.ratingAvg)))
        ? Number(card.ratingAvg)
        : null;
    const ratingCount = Number.isFinite(Number(card.ratingCount)) ? Math.max(0, Number(card.ratingCount)) : 0;
    const tokenCount = Number.isFinite(Number(card.tokenCount)) ? Math.max(0, Number(card.tokenCount)) : 0;
    const attachedLorebookId = card.attachedLorebookId ?? card.attachedLorebook?.id ?? null;
    const attachedLorebook = (card.attachedLorebook && typeof card.attachedLorebook === 'object')
        ? card.attachedLorebook
        : null;
    const versions = Array.isArray(card.versions) ? card.versions : [];

    return {
        id,
        aiccId: String(card.aiccId ?? '').trim(),
        name: title,
        title,
        titleEn: String(card.titleEn ?? '').trim(),
        description: String(card.description ?? ''),
        excerpt: String(card.excerpt || card.excerptEn || '').trim(),
        author,
        creator: author,
        imageUrl: String(card.imageUrl ?? '').trim(),
        avatar,
        avatarUrl: avatar,
        isNsfw: Boolean(card.isNsfw),
        isAnimated: Boolean(card.isAnimated),
        downloadCount,
        downloads: downloadCount,
        ratingAvg,
        ratingCount,
        tokenCount,
        tokens: tokenCount,
        tags,
        attachedLorebookId,
        attachedLorebook,
        hasLorebook: Boolean(attachedLorebookId || attachedLorebook),
        versions,
        language: String(card.language ?? '').trim(),
        createdAt: card.createdAt || null,
        updatedAt: card.updatedAt || null,
        url: getAiccCharacterUrl(id),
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
 * Search/browse character cards on AICharacterCards.
 *
 * @param {Object} [opts]
 * @param {number} [opts.page=1]
 * @param {number} [opts.limit=36]
 * @param {string} [opts.query='']
 * @param {string} [opts.sort='popular']
 * @param {boolean} [opts.nsfw=false]
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.transport=fetchWithProxy]
 * @returns {Promise<{ cards: Object[], pagination: { skip: number, limit: number, total: number }, page: number, hasMore: boolean }>}
 */
export async function searchAiccCards({
    page = 1,
    limit = 36,
    query = '',
    sort = 'popular',
    nsfw = false,
    signal,
    transport = fetchWithProxy,
} = {}) {
    const safePage = Math.max(1, Math.floor(Number(page) || 1));
    const safeLimit = Math.min(60, Math.max(1, Math.floor(Number(limit) || 36)));
    const safeQuery = String(query ?? '').trim().slice(0, 140);
    const safeSort = String(sort || 'popular').trim();
    const safeNsfw = Boolean(nsfw);

    const params = new URLSearchParams({
        page: String(safePage),
        limit: String(safeLimit),
        search: safeQuery,
        sort: safeSort,
        nsfw: safeNsfw ? 'true' : 'false',
    });

    const url = `${AICC_API_BASE}/api/cards?${params.toString()}`;
    const resp = await transport(url, {
        signal,
        headers: { Accept: 'application/json' },
    });
    const json = await readJsonClassified(resp);
    if (!json || !Array.isArray(json.data)) {
        throw new Error('AICharacterCards returned an unexpected catalog response');
    }

    const cards = json.data.map(normalizeAiccCard).filter(Boolean);
    const pag = json.pagination || {};
    const skip = Number.isFinite(Number(pag.skip)) ? Number(pag.skip) : (safePage - 1) * safeLimit;
    const pagLimit = Number.isFinite(Number(pag.limit)) ? Number(pag.limit) : safeLimit;
    const total = Number.isFinite(Number(pag.total)) ? Number(pag.total) : cards.length;
    const hasMore = cards.length > 0 && (skip + cards.length < total);

    return {
        cards,
        pagination: { skip, limit: pagLimit, total },
        page: safePage,
        hasMore,
    };
}

/**
 * Fetch full detail for an AICharacterCards entry.
 *
 * @param {string|number} id
 * @param {Object} [opts]
 * @param {boolean} [opts.refresh=false]
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.transport=fetchWithProxy]
 * @returns {Promise<{ card: Object, raw: Object }>}
 */
export async function fetchAiccDetail(id, { refresh = false, signal, transport = fetchWithProxy } = {}) {
    const safeId = String(id ?? '').trim();
    if (!isValidAiccId(safeId)) {
        throw new Error('Invalid AICharacterCards character ID');
    }
    signal?.throwIfAborted?.();

    if (!refresh && !signal && detailCache.has(safeId)) {
        return detailCache.get(safeId);
    }

    const promise = (async () => {
        const url = `${AICC_API_BASE}/api/cards/${encodeURIComponent(safeId)}`;
        const resp = await transport(url, {
            signal,
            headers: { Accept: 'application/json' },
        });
        const json = await readJsonClassified(resp);
        const raw = (json?.data && typeof json.data === 'object' && !Array.isArray(json.data)) ? json.data : json;
        const card = normalizeAiccCard(raw);
        if (!card) {
            throw new Error('AICharacterCards character details were invalid');
        }
        return { card, raw };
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
 * Download the embedded-metadata PNG card from AICharacterCards.
 *
 * @param {string|number} id
 * @param {Object} [opts]
 * @param {AbortSignal} [opts.signal]
 * @param {Function} [opts.transport=fetchWithProxy]
 * @returns {Promise<ArrayBuffer>}
 */
export async function downloadAiccPng(id, { signal, transport = fetchWithProxy } = {}) {
    const safeId = String(id ?? '').trim();
    if (!isValidAiccId(safeId)) {
        throw new Error('Invalid AICharacterCards character ID');
    }
    signal?.throwIfAborted?.();

    const url = `${AICC_API_BASE}/api/cards/${encodeURIComponent(safeId)}/download`;
    const resp = await transport(url, { signal });
    if (!resp.ok) {
        throw new Error(`AICharacterCards download failed (HTTP ${resp.status})`);
    }
    const buffer = await resp.arrayBuffer();
    if (!hasPngMagic(buffer)) {
        throw new Error('AICharacterCards download did not return a valid PNG card');
    }
    return buffer;
}

export function clearAiccDetailCache(id) {
    if (id != null) detailCache.delete(String(id).trim());
    else detailCache.clear();
}
