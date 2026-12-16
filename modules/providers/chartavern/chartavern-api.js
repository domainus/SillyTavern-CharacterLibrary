// Shared CharacterTavern API utilities - used by both chartavern-provider.js and chartavern-browse.js
//
// Contains constants, fetch helpers, and text utilities for the
// character-tavern.com API.

// ========================================
// CONSTANTS
// ========================================

import { CL_HELPER_PLUGIN_BASE as CL_HELPER_CT_BASE } from '../provider-utils.js';
export { CL_HELPER_CT_BASE };

let _getSetting = null;

/**
 * Must be called once before any other export is used.
 * @param {{ getSetting: Function }} deps
 */
export function initChartavernApi(deps) {
    _getSetting = deps.getSetting;
}

// Default upstream hosts. CharacterTavern has three: the REST API, the
// public site (favicons, og:images), and the cards CDN.
const CT_DEFAULT_API   = 'https://character-tavern.com/api';
const CT_DEFAULT_SITE  = 'https://character-tavern.com';
const CT_DEFAULT_CDN   = 'https://ct-cards.storage.character-tavern.com';

// Backwards-compatible default exports (e.g. chartavern-browse.js)
export const CT_API_BASE = CT_DEFAULT_API;
export const CT_SITE_BASE = CT_DEFAULT_SITE;
export const CT_CARDS_CDN = CT_DEFAULT_CDN;

// When proxying through a self-hosted gateway, the convention below
// mirrors the gateway used by this extension upstream. A reverse proxy
// that exposes these paths gets the simple single-field setup; per-host
// overrides remain available for non-standard topologies.
const CT_GATEWAY_PATHS = {
    api:  '/v1/ct',
    site: '/v1/ct-site',
    cdn:  '/v1/ct-cdn',
};

function _trimSlash(s) {
    return s.replace(/\/+$/, '');
}

function _resolveCtBase(overrideKey, defaultBase, gatewayPath) {
    const override = _trimSlash((_getSetting?.(overrideKey) || '').trim());
    if (override) return override;
    const base = _trimSlash((_getSetting?.('chartavernGatewayBaseUrl') || '').trim());
    if (base) return base + gatewayPath;
    return defaultBase;
}

export function getCtApiBase() {
    return _resolveCtBase('chartavernGatewayApiUrl', CT_DEFAULT_API, CT_GATEWAY_PATHS.api);
}

export function getCtSiteBase() {
    return _resolveCtBase('chartavernGatewaySiteUrl', CT_DEFAULT_SITE, CT_GATEWAY_PATHS.site);
}

export function getCtCardsCdn() {
    return _resolveCtBase('chartavernGatewayCdnUrl', CT_DEFAULT_CDN, CT_GATEWAY_PATHS.cdn);
}

export function getCtGatewayKey() {
    return _getSetting?.('chartavernGatewayKey') || '';
}

// Sort options accepted by /api/search/cards
export const CT_SORT_OPTIONS = {
    most_popular: 'Most Popular',
    trending: 'Trending',
    newest: 'Newest',
    oldest: 'Oldest',
    most_likes: 'Most Liked'
};

// ========================================
// NETWORK (shared)
// ========================================

import { fetchWithProxy, readJsonClassified } from '../provider-utils.js';
export { fetchWithProxy };

/**
 * Build outgoing headers for a CharacterTavern request. When the user
 * configures a gateway URL + key, the key is sent as Authorization so
 * the gateway can authenticate the call. Direct (default) requests to
 * character-tavern.com need no auth header.
 * @returns {Object}
 */
export function getCtHeaders() {
    const headers = { 'Accept': 'application/json' };
    const gwKey = _getSetting?.('chartavernGatewayKey');
    if (gwKey) headers['Authorization'] = `Bearer ${gwKey}`;
    return headers;
}

// ========================================
// AUTH - cl-helper cookie session
// ========================================

let ctSessionActive = false;

/**
 * Check if the cl-helper plugin is reachable.
 * @param {Function} apiRequest - CoreAPI.apiRequest
 * @returns {Promise<boolean>}
 */
export async function checkCtPluginAvailable(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/health`);
        if (!resp.ok) return false;
        const data = await resp.json();
        return data?.ok === true;
    } catch {
        return false;
    }
}

/**
 * Check if a CT session is active in cl-helper.
 * @param {Function} apiRequest - CoreAPI.apiRequest
 * @returns {Promise<boolean>}
 */
export async function checkCtSession(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-session`);
        if (!resp.ok) return false;
        const data = await resp.json();
        ctSessionActive = data?.active === true;
        return ctSessionActive;
    } catch {
        ctSessionActive = false;
        return false;
    }
}

/**
 * Store cookies in cl-helper for proxied CT requests.
 * @param {Function} apiRequest
 * @param {string} cookieString - Raw cookie header value (e.g. "session=abc123")
 * @returns {Promise<{ok: boolean, error?: string}>}
 */
export async function ctSetCookie(apiRequest, cookieString) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-set-cookie`, 'POST', {
            cookie: cookieString,
        });
        if (!resp.ok) {
            const text = await resp.text().catch(() => '');
            return { ok: false, error: `Server returned ${resp.status}: ${text.substring(0, 100)}` };
        }
        const data = await resp.json();
        if (data?.ok) {
            ctSessionActive = true;
            return { ok: true };
        }
        return { ok: false, error: data?.error || 'Failed to store cookies' };
    } catch (err) {
        return { ok: false, error: err.message || 'Network error' };
    }
}

/**
 * Validate stored CT cookies by making a test request through cl-helper.
 * Clears session state if cookies are expired/invalid.
 * @param {Function} apiRequest
 * @returns {Promise<{valid: boolean, reason?: string}>}
 */
export async function ctValidateSession(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-validate`);
        // Client-side failures never judged the cookie, so they are transient by construction
        if (!resp.ok) return { valid: false, transient: true, reason: 'validation request failed' };
        const data = await resp.json();
        if (!data?.valid && !data?.transient) {
            ctSessionActive = false;
        }
        return data;
    } catch {
        return { valid: false, transient: true, reason: 'network error' };
    }
}

/**
 * Log out from CharacterTavern via cl-helper.
 * @param {Function} apiRequest
 */
export async function ctLogout(apiRequest) {
    try {
        await apiRequest(`${CL_HELPER_CT_BASE}/ct-logout`, 'POST');
    } catch { /* ignore */ }
    ctSessionActive = false;
}

/** @returns {boolean} */
export function isCtSessionActive() {
    return ctSessionActive;
}

/**
 * Richer session read: the last-known rolling expiry cl-helper snapshotted from CT's
 * Set-Cookie. Purely a stored-state read (no CT request), so it never slides the window.
 * @param {Function} apiRequest
 * @returns {Promise<{active: boolean, expires: number|null}>} expires in ms epoch
 */
export async function fetchCtSessionInfo(apiRequest) {
    try {
        const resp = await apiRequest(`${CL_HELPER_CT_BASE}/ct-session`);
        if (!resp.ok) return { active: false, expires: null };
        const data = await resp.json();
        ctSessionActive = data?.active === true;
        return { active: ctSessionActive, expires: data?.expires ?? null };
    } catch {
        return { active: false, expires: null };
    }
}

// Cached /health probe backing ctFetch's transport choice; concurrent callers share it.
// Only cache positive results so transient startup/network failures recover on the next call.
let _ctHelperProbe = null;

function ctHelperAvailable(apiRequest) {
    if (!apiRequest) return Promise.resolve(false);
    if (!_ctHelperProbe) {
        _ctHelperProbe = checkCtPluginAvailable(apiRequest).then((ok) => {
            if (!ok) _ctHelperProbe = null;
            return ok;
        }, () => {
            _ctHelperProbe = null;
            return false;
        });
    }
    return _ctHelperProbe;
}

/**
 * Fetch a CT API URL, routing through cl-helper's /ct-proxy whenever cl-helper is available.
 * @param {string} url - Full CT API URL (e.g. https://character-tavern.com/api/search/cards?...)
 * @param {Function} [apiRequest] - CoreAPI.apiRequest (required for proxied requests)
 * @returns {Promise<Response>}
 */
async function ctFetch(url, apiRequest) {
    // When a custom gateway is configured, route directly to it with gateway headers
    // instead of hijacking to cl-helper's hardcoded character-tavern.com /ct-proxy.
    const hasCustomGateway = getCtApiBase() !== CT_DEFAULT_API;
    // /ct-proxy is preferred even with NO session, not just for the cookie: ST's /proxy/ forwards
    // the browser's Accept-Encoding (modern Chrome/Firefox advertise zstd), CT's edge then answers
    // zstd, and STs node-fetch pipe can neither decompress it nor forward the Content-Encoding
    // header, so the browser receives undecodable bytes. /ct-proxy negotiates only encodings its
    // runtime can decode, so its responses always arrive readable.
    if (!hasCustomGateway && apiRequest && (ctSessionActive || await ctHelperAvailable(apiRequest))) {
        const path = url.replace(CT_DEFAULT_SITE, '');
        return apiRequest(`${CL_HELPER_CT_BASE}/ct-proxy${path}`);
    }
    return fetchWithProxy(url, { headers: getCtHeaders() });
}

// ========================================
// API FUNCTIONS
// ========================================

/**
 * Decode SvelteKit's flattened devalue data table returned by /search/cards/__data.json.
 * Also passes through plain { hits: [...] } responses from custom gateways unchanged.
 * @param {Object} documentData
 * @returns {{ hits: Array, totalHits?: number, hitsPerPage?: number, page?: number, totalPages?: number, query?: string }}
 */
export function decodeCtSvelteKitSearch(documentData) {
    if (Array.isArray(documentData?.hits)) return documentData;
    if (Array.isArray(documentData?.searchResults?.hits)) return documentData.searchResults;
    if (!Array.isArray(documentData?.nodes)) {
        throw Object.assign(new Error('CharacterTavern returned an invalid search envelope'), { code: 'invalid-response' });
    }
    const errorNode = documentData.nodes.find(node => node?.type === 'error');
    if (errorNode) {
        const status = Number.isInteger(errorNode.status) && errorNode.status >= 400 && errorNode.status <= 599 ? errorNode.status : 502;
        throw Object.assign(new Error(`CharacterTavern page failed (HTTP ${status})`), { status });
    }
    for (const node of documentData.nodes) {
        const table = node?.data;
        if (!Array.isArray(table) || !table.length) continue;
        const memo = new Map();
        const deref = (index, depth = 0) => {
            if (depth > 64) throw Object.assign(new Error('CharacterTavern search data is too deeply nested'), { code: 'invalid-response' });
            if (index === -1) return undefined;
            if (index === -2) return NaN;
            if (index === -3) return Infinity;
            if (index === -4) return -Infinity;
            if (index === -5) return -0;
            if (!Number.isInteger(index) || index < 0 || index >= table.length) return undefined;
            if (memo.has(index)) return memo.get(index);
            const item = table[index];
            if (Array.isArray(item)) {
                if (item[0] === 'Date') return typeof item[1] === 'string' ? item[1] : undefined;
                const arr = [];
                memo.set(index, arr);
                for (const ref of item) arr.push(deref(ref, depth + 1));
                return arr;
            }
            if (item !== null && typeof item === 'object') {
                const obj = Object.create(null);
                memo.set(index, obj);
                for (const [key, ref] of Object.entries(item)) obj[key] = deref(ref, depth + 1);
                return obj;
            }
            return item;
        };
        const root = deref(0);
        if (Array.isArray(root?.searchResults?.hits)) return root.searchResults;
    }
    throw Object.assign(new Error('CharacterTavern search results are unavailable in this response'), { code: 'invalid-response' });
}

/**
 * Search characters via CharacterTavern's SvelteKit /search/cards/__data.json endpoint
 * (also accepts legacy/gateway { hits } JSON responses).
 * @param {Object} opts
 * @param {Function} [apiRequest] - CoreAPI.apiRequest for authenticated proxy
 * @returns {Promise<{hits: Array, totalHits: number, totalPages: number, page: number}>}
 */
export async function searchCards(opts = {}, apiRequest) {
    const {
        query = '',
        sort = 'most_popular',
        page = 1,
        limit = 30,
        tags = '',
        excludeTags = '',
        minimumTokens,
        maximumTokens,
        hasLorebook,
        isOC,
        nsfw = true
    } = opts;

    const params = new URLSearchParams();
    params.set('query', query);
    params.set('sort', sort);
    params.set('page', String(page));
    params.set('limit', String(limit));
    if (tags) params.set('tags', tags);
    if (excludeTags) params.set('exclude_tags', excludeTags);
    if (minimumTokens != null) params.set('minimum_tokens', String(minimumTokens));
    if (maximumTokens != null) params.set('maximum_tokens', String(maximumTokens));
    if (hasLorebook != null) params.set('hasLorebook', String(hasLorebook));
    if (isOC != null) params.set('isOC', String(isOC));

    // CT API has no explicit NSFW toggle - exclude_tags is used instead
    if (!nsfw) {
        const existing = excludeTags ? excludeTags.split(',').map(t => t.trim()) : [];
        if (!existing.includes('nsfw')) existing.push('nsfw');
        params.set('exclude_tags', existing.join(','));
    }
    params.set('x-sveltekit-invalidated', '001');

    const url = `${getCtSiteBase()}/search/cards/__data.json?${params}`;
    const resp = await ctFetch(url, apiRequest);
    const raw = await readJsonClassified(resp);
    const result = decodeCtSvelteKitSearch(raw);
    const hits = (result.hits || []).filter(hit => typeof hit?.path === 'string' && hit.path).map(hit => ({
        ...hit,
        totalTokens: hit.totalTokens ?? hit.permanentTokens ?? 0,
        pageDescription: hit.pageDescription ?? hit.tagline ?? '',
        isNSFW: hit.isNSFW === true || (Array.isArray(hit.contentWarnings) && hit.contentWarnings.length > 0),
    }));
    return {
        hits,
        totalHits: result.totalHits ?? hits.length,
        hitsPerPage: result.hitsPerPage ?? hits.length,
        page: result.page ?? page,
        totalPages: result.totalPages ?? 1,
        query: result.query ?? query,
    };
}

/**
 * Fetch full character details via /api/character/{author}/{slug}
 * @param {string} author
 * @param {string} slug
 * @param {Function} [apiRequest] - CoreAPI.apiRequest for authenticated proxy
 * @returns {Promise<Object>} { card: {...}, ownerCTId: ... }
 */
export async function fetchCharacterDetail(author, slug, apiRequest) {
    const url = `${getCtApiBase()}/character/${encodeURIComponent(author)}/${encodeURIComponent(slug)}`;
    const resp = await ctFetch(url, apiRequest);
    return readJsonClassified(resp);
}

/**
 * Fetch top tags from /api/catalog/top-tags
 * @param {Function} [apiRequest] - CoreAPI.apiRequest for the cl-helper transport
 * @returns {Promise<Array<{tag: string, count: number}>>}
 */
export async function fetchTopTags(apiRequest) {
    const url = `${getCtApiBase()}/catalog/top-tags`;
    const resp = await ctFetch(url, apiRequest);
    return readJsonClassified(resp);
}

// ========================================
// URL / PATH HELPERS
// ========================================

/**
 * Card image URL. CT moved cards to the storage host and dropped the /cdn-cgi/image resize (404s there now), so this serves the full image direct; browsers get webp via content negotiation.
 * @param {string} path - "author/slug" format
 * @returns {string}
 */
export function getAvatarUrl(path) {
    return `${getCtCardsCdn()}/${path}.png`;
}

/**
 * Build full-size card PNG URL (for download / import).
 * @param {string} path - "author/slug" format
 * @returns {string}
 */
export function getCardPngUrl(path) {
    return `${getCtCardsCdn()}/${path}.png`;
}

/**
 * Build the web page URL for a character.
 * @param {string} path - "author/slug" format
 * @returns {string}
 */
export function getCharacterPageUrl(path) {
    return `${getCtSiteBase()}/character/${path}`;
}

/**
 * Parse a character-tavern.com URL into author/slug path.
 * Accepts: https://character-tavern.com/character/author/slug
 * @param {string} url
 * @returns {string|null} "author/slug" or null
 */
export function parseCharacterUrl(url) {
    if (!url) return null;
    try {
        const u = new URL(url.startsWith('http') ? url : `https://${url}`);
        if (!/^(www\.)?character-tavern\.com$/i.test(u.hostname)) return null;
        const match = u.pathname.match(/^\/character\/([^/]+)\/([^/]+)/);
        if (match) return `${match[1]}/${match[2]}`;
    } catch { /* ignore */ }
    return null;
}

// ========================================
// TEXT UTILITIES (shared + local)
// ========================================

export { slugify, stripHtml, formatNumber } from '../provider-utils.js';

/**
 * The clean character name. CT's `name` is the listing title ("Shy Cousin") while `inChatName`
 * carries the plain name ("Elara"), the same split Wyvern and JanitorAI have. Nullable, and real
 * data carries trailing spaces, so trim. Both search hits and the detail card have both fields.
 * @param {Object} apiData - CT card object (detail card or search hit)
 * @returns {string}
 */
export function getCtCharName(apiData) {
    return (apiData?.inChatName || '').trim() || apiData?.name || 'Unknown';
}

/**
 * Normalize tags into an array of strings.
 * CT API returns tags as an array; handles legacy space-separated strings too.
 */
export function parseTags(tags) {
    if (!tags) return [];
    if (Array.isArray(tags)) return tags.filter(Boolean);
    if (typeof tags === 'string') return tags.split(/\s+/).filter(Boolean);
    return [];
}
