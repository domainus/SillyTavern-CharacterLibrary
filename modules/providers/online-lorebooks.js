// Online Lorebooks Browser & Importer
// Browse, search, inspect entries, download JSON, and import standalone lorebooks
// directly into SillyTavern World Info from providers that host a Lorebooks section:
// ChubAI, Wyvern, CharaVault, and Saucepan.

import CoreAPI from '../core-api.js';
import {
    fetchWithProxy,
    readJsonClassified,
    copyTextToClipboard,
    CL_HELPER_PLUGIN_BASE,
} from './provider-utils.js';

// ========================================
// PURE LOREBOOK NORMALIZERS (testable)
// ========================================

/**
 * Sanitize a lorebook title into a safe SillyTavern World Info name.
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeWorldBookName(raw) {
    const cleaned = String(raw || '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    return cleaned.slice(0, 120) || 'Imported Lorebook';
}

function toKeyArray(val) {
    if (Array.isArray(val)) {
        return val.map(k => String(k ?? '').trim()).filter(Boolean);
    }
    if (typeof val === 'string') {
        return val.split(',').map(k => k.trim()).filter(Boolean);
    }
    return [];
}

function normalizePosition(pos) {
    if (typeof pos === 'number' && Number.isFinite(pos)) return pos;
    const s = String(pos || '').toLowerCase();
    if (s === 'before_char' || s === 'before') return 0;
    if (s === 'after_char' || s === 'after') return 1;
    if (s === 'an_top') return 2;
    if (s === 'an_bottom') return 3;
    if (s === 'at_depth') return 4;
    return 0;
}

/**
 * Normalize a single entry from Chub/ST World Info, V2 character_book, Wyvern,
 * CharaVault, or Saucepan chapters into a standard SillyTavern World Info entry.
 * @param {Object} raw
 * @param {number} uid
 * @returns {Object}
 */
export function normalizeLorebookEntry(raw, uid) {
    const e = raw || {};
    const ext = e.extensions && typeof e.extensions === 'object' ? e.extensions : {};
    const keys = toKeyArray(e.key ?? e.keys ?? e.triggers ?? e.trigger_words ?? e.keywords);
    const secondaryKeys = toKeyArray(e.keysecondary ?? e.secondary_keys ?? e.secondaryKeys);
    const comment = String(e.comment ?? e.name ?? e.title ?? '').trim() || (keys[0] || `Entry ${uid + 1}`);
    const content = String(e.content ?? e.body ?? e.text ?? e.description ?? '');
    const disabled = typeof e.disable === 'boolean'
        ? e.disable
        : (typeof e.enabled === 'boolean' ? !e.enabled : false);
    const constant = Boolean(e.constant ?? e.always_active ?? (keys.length === 0 && e.is_constant));
    const selective = typeof e.selective === 'boolean' ? e.selective : secondaryKeys.length > 0;
    const order = Number.isFinite(Number(e.order ?? e.insertion_order))
        ? Number(e.order ?? e.insertion_order)
        : 100;
    const depth = Number.isFinite(Number(e.depth ?? ext.depth))
        ? Number(e.depth ?? ext.depth)
        : 4;
    const probability = Number.isFinite(Number(e.probability ?? ext.probability))
        ? Number(e.probability ?? ext.probability)
        : 100;

    return {
        uid,
        key: keys,
        keysecondary: secondaryKeys,
        comment,
        content,
        constant,
        vectorized: Boolean(e.vectorized ?? ext.vectorized),
        selective,
        selectiveLogic: Number.isFinite(Number(e.selectiveLogic ?? ext.selectiveLogic))
            ? Number(e.selectiveLogic ?? ext.selectiveLogic)
            : 0,
        addMemo: true,
        order,
        position: normalizePosition(e.position ?? ext.position),
        disable: disabled,
        excludeRecursion: Boolean(e.excludeRecursion ?? ext.exclude_recursion),
        preventRecursion: Boolean(e.preventRecursion ?? ext.prevent_recursion),
        delayUntilRecursion: Boolean(e.delayUntilRecursion ?? ext.delay_until_recursion),
        probability,
        useProbability: typeof (e.useProbability ?? ext.useProbability) === 'boolean'
            ? Boolean(e.useProbability ?? ext.useProbability)
            : true,
        depth,
        group: String(e.group ?? ext.group ?? ''),
        groupOverride: Boolean(e.groupOverride ?? ext.group_override),
        groupWeight: Number.isFinite(Number(e.groupWeight ?? ext.group_weight))
            ? Number(e.groupWeight ?? ext.group_weight)
            : 100,
        scanDepth: e.scanDepth ?? ext.scan_depth ?? null,
        caseSensitive: e.caseSensitive ?? e.case_sensitive ?? ext.case_sensitive ?? null,
        matchWholeWords: e.matchWholeWords ?? ext.match_whole_words ?? null,
        role: e.role ?? ext.role ?? null,
        sticky: Number(e.sticky ?? ext.sticky ?? 0) || 0,
        cooldown: Number(e.cooldown ?? ext.cooldown ?? 0) || 0,
        delay: Number(e.delay ?? ext.delay ?? 0) || 0,
        displayIndex: uid,
    };
}

/**
 * Convert any provider's raw lorebook payload into a valid SillyTavern World Info object.
 * @param {Object} rawBook
 * @param {Object} [meta]
 * @returns {{ name: string, description: string, scan_depth: number, token_budget: number, recursive_scanning: boolean, extensions: Object, entries: Record<string, Object>, _entryCount: number }}
 */
export function normalizeLorebookToSillyTavern(rawBook, meta = {}) {
    const book = rawBook?.content && typeof rawBook.content === 'object' && (rawBook.content.entries || Array.isArray(rawBook.content))
        ? rawBook.content
        : (rawBook?.data?.character_book || rawBook?.character_book || rawBook || {});

    let rawList = [];
    if (Array.isArray(book)) {
        rawList = book;
    } else if (Array.isArray(book.entries)) {
        rawList = book.entries;
    } else if (book.entries && typeof book.entries === 'object') {
        rawList = Object.values(book.entries);
    } else if (Array.isArray(book.chapters)) {
        rawList = book.chapters;
    } else if (Array.isArray(rawBook?.chapters)) {
        rawList = rawBook.chapters;
    } else if (Array.isArray(rawBook?.entries)) {
        rawList = rawBook.entries;
    }

    const entries = {};
    rawList.forEach((item, idx) => {
        entries[String(idx)] = normalizeLorebookEntry(item, idx);
    });

    const name = sanitizeWorldBookName(meta.name || book.name || rawBook?.name || 'Imported Lorebook');
    const description = String(meta.description ?? book.description ?? rawBook?.description ?? rawBook?.short_description ?? '');
    const scanDepth = Number.isFinite(Number(book.scan_depth ?? rawBook?.scan_depth))
        ? Number(book.scan_depth ?? rawBook?.scan_depth)
        : 4;
    const tokenBudget = Number.isFinite(Number(book.token_budget ?? rawBook?.token_budget))
        ? Number(book.token_budget ?? rawBook?.token_budget)
        : 2048;

    return {
        name,
        description,
        scan_depth: scanDepth,
        token_budget: tokenBudget,
        recursive_scanning: Boolean(book.recursive_scanning ?? rawBook?.recursive_scanning),
        extensions: {
            ...(book.extensions && typeof book.extensions === 'object' ? book.extensions : {}),
            ...(meta.sourceProvider ? {
                character_library_source: {
                    provider: meta.sourceProvider,
                    id: meta.sourceId ?? null,
                    url: meta.sourceUrl ?? null,
                    creator: meta.creator ?? null,
                    importedAt: new Date().toISOString(),
                },
            } : {}),
        },
        entries,
        _entryCount: rawList.length,
    };
}

// ========================================
// PROVIDER ADAPTERS (4 sites with Lorebooks sections)
// ========================================

function getChubGatewayUrls() {
    const base = String(CoreAPI.getSetting?.('chubGatewayBaseUrl') || '').replace(/\/+$/, '');
    const apiOverride = String(CoreAPI.getSetting?.('chubGatewayApiUrl') || '').replace(/\/+$/, '');
    const gwOverride = String(CoreAPI.getSetting?.('chubGatewayGatewayUrl') || '').replace(/\/+$/, '');
    const key = String(CoreAPI.getSetting?.('chubGatewayKey') || '').trim();
    const apiBase = apiOverride || (base ? `${base}/v1/chub` : 'https://api.chub.ai');
    const gwBase = gwOverride || (base ? `${base}/v1/chub-gw` : 'https://gateway.chub.ai');
    return { apiBase, gwBase, key };
}

function getCvConfig() {
    const gwUrl = String(CoreAPI.getSetting?.('charavaultGatewayUrl') || '').replace(/\/+$/, '');
    const gwKey = String(CoreAPI.getSetting?.('charavaultGatewayKey') || '').trim();
    const appPw = String(CoreAPI.getSetting?.('charavaultAppPassword') || '').trim();
    const apiBase = gwUrl ? `${gwUrl}/api` : 'https://charavault.net/api';
    const headers = { Accept: 'application/json' };
    if (gwUrl && gwKey) headers['Authorization'] = `Bearer ${gwKey}`;
    if (appPw) headers['X-App-Password'] = appPw;
    return { apiBase, headers };
}

export const LOREBOOK_ADAPTERS = {
    chub: {
        id: 'chub',
        name: 'ChubAI',
        icon: 'fa-solid fa-fire',
        sorts: [
            { value: 'star_count', label: 'Most Popular' },
            { value: 'download_count', label: 'Most Downloaded' },
            { value: 'trending', label: 'Trending' },
            { value: 'last_activity_at', label: 'Recently Updated' },
            { value: 'created_at', label: 'Newest' },
        ],
        async search({ query, sort, page, nsfw }) {
            const { apiBase, key } = getChubGatewayUrls();
            const params = new URLSearchParams({
                namespace: 'lorebooks',
                first: '36',
                page: String(page),
                sort: sort || 'star_count',
                nsfw: String(!!nsfw),
                nsfl: String(!!nsfw && CoreAPI.getSetting?.('chubAllowNsfl') === true),
                venus: 'false',
            });
            if (query) params.set('search', query);
            const headers = { Accept: 'application/json' };
            const token = CoreAPI.getSetting?.('chubToken');
            if (token) {
                headers['CH-API-KEY'] = token;
                headers['samwise'] = token;
            }
            if (key) headers['Authorization'] = `Bearer ${key}`;
            const resp = await fetchWithProxy(`${apiBase}/search?${params.toString()}`, { headers });
            const data = await readJsonClassified(resp);
            const nodes = data?.data?.nodes || data?.nodes || [];
            const total = data?.data?.count ?? data?.count ?? null;
            const items = nodes.map(n => {
                const fullPath = String(n.fullPath || n.full_path || '').replace(/^lorebooks\//i, '');
                const creator = fullPath.includes('/') ? fullPath.split('/')[0] : (n.creator || '');
                return {
                    id: n.id,
                    fullPath,
                    name: n.name || 'Untitled Lorebook',
                    creator,
                    description: n.tagline || n.description || '',
                    avatarUrl: n.avatar_url || n.max_res_url || '',
                    tags: Array.isArray(n.topics) ? n.topics : [],
                    entryCount: null,
                    tokenCount: n.nTokens ?? n.token_count ?? null,
                    stars: n.starCount ?? n.star_count ?? 0,
                    downloads: n.n_favorites ?? n.download_count ?? null,
                    nsfw: Boolean(n.nsfw_image || (Array.isArray(n.topics) && n.topics.some(t => /^nsfw$/i.test(t)))),
                    url: fullPath ? `https://chub.ai/lorebooks/${fullPath}` : 'https://chub.ai/lorebooks',
                    raw: n,
                };
            });
            const hasMore = (data?.data?.cursor ?? data?.cursor) != null ? nodes.length > 0 : nodes.length >= 36;
            return { items, hasMore, total };
        },
        async fetchDetail(item) {
            const { apiBase, gwBase, key } = getChubGatewayUrls();
            const headers = { Accept: 'application/json' };
            const token = CoreAPI.getSetting?.('chubToken');
            if (token) {
                headers['CH-API-KEY'] = token;
                headers['samwise'] = token;
            }
            if (key) headers['Authorization'] = `Bearer ${key}`;
            const urls = [
                `${apiBase}/api/v4/projects/${encodeURIComponent(item.id)}/repository/files/raw%252Fsillytavern_raw.json/raw?ref=main`,
                `${gwBase}/api/v4/projects/${encodeURIComponent(item.id)}/repository/files/raw%252Fsillytavern_raw.json/raw?ref=main`,
                `${apiBase}/api/v4/projects/${encodeURIComponent(item.id)}/repository/files/raw%252Fcard.json/raw?ref=main`,
            ];
            let lastErr = null;
            for (const url of urls) {
                try {
                    const resp = await fetchWithProxy(url, { headers });
                    const raw = await readJsonClassified(resp);
                    if (raw && (raw.entries || raw.data?.character_book || raw.character_book)) {
                        return normalizeLorebookToSillyTavern(raw, {
                            name: item.name,
                            description: item.description,
                            creator: item.creator,
                            sourceProvider: 'chub',
                            sourceId: item.id,
                            sourceUrl: item.url,
                        });
                    }
                } catch (err) {
                    lastErr = err;
                }
            }
            throw lastErr || new Error('Could not fetch lorebook entries from ChubAI');
        },
    },

    wyvern: {
        id: 'wyvern',
        name: 'Wyvern',
        icon: 'fa-solid fa-dragon',
        sorts: [
            { value: 'popular', label: 'Popular' },
            { value: 'created_at', label: 'Newest' },
            { value: 'votes', label: 'Most Likes' },
            { value: 'updated_at', label: 'Recently Updated' },
        ],
        async search({ query, sort, page, nsfw }) {
            const params = new URLSearchParams({
                limit: '36',
                page: String(page),
                sort: sort || 'popular',
                order: 'DESC',
            });
            if (query) params.set('q', query);
            if (!nsfw) params.set('rating', 'none');
            const headers = { Accept: 'application/json' };
            const token = CoreAPI.getSetting?.('wyvernToken');
            if (token) headers['Authorization'] = `Bearer ${token}`;
            const resp = await fetchWithProxy(`https://api.wyvern.chat/exploreSearch/lorebooks?${params.toString()}`, { headers });
            const data = await readJsonClassified(resp);
            const list = data?.results || data?.lorebooks || [];
            const items = list.map(lb => ({
                id: lb.id || lb._id,
                name: lb.name || 'Untitled Lorebook',
                creator: lb.creator?.displayName || lb.creator?.username || '',
                description: lb.description || lb.creator_notes || '',
                avatarUrl: lb.photoURL || '',
                tags: Array.isArray(lb.tags) ? lb.tags : [],
                entryCount: Array.isArray(lb.entries) ? lb.entries.length : (lb.entry_count ?? null),
                tokenCount: lb.token_budget ?? null,
                stars: lb.statistics_record?.likes ?? lb.votes ?? 0,
                downloads: lb.statistics_record?.views ?? null,
                nsfw: lb.rating && lb.rating !== 'none',
                url: `https://app.wyvern.chat/lorebooks/${encodeURIComponent(lb.id || lb._id)}`,
                raw: lb,
            }));
            const total = data?.total ?? null;
            const hasMore = list.length >= 36 && (total == null || page * 36 < total);
            return { items, hasMore, total };
        },
        async fetchDetail(item) {
            const headers = { Accept: 'application/json' };
            const token = CoreAPI.getSetting?.('wyvernToken');
            if (token) headers['Authorization'] = `Bearer ${token}`;
            const resp = await fetchWithProxy(`https://api.wyvern.chat/lorebooks/${encodeURIComponent(item.id)}`, { headers });
            const raw = await readJsonClassified(resp);
            return normalizeLorebookToSillyTavern(raw, {
                name: raw?.name || item.name,
                description: raw?.description || raw?.creator_notes || item.description,
                creator: raw?.creator?.displayName || item.creator,
                sourceProvider: 'wyvern',
                sourceId: item.id,
                sourceUrl: item.url,
            });
        },
    },

    charavault: {
        id: 'charavault',
        name: 'CharaVault',
        icon: 'fa-solid fa-vault',
        sorts: [
            { value: 'stars', label: 'Most Popular' },
            { value: 'entries', label: 'Most Entries' },
            { value: 'newest', label: 'Recently Indexed' },
            { value: 'name', label: 'Name A–Z' },
        ],
        async search({ query, sort, page, nsfw }) {
            const { apiBase, headers } = getCvConfig();
            const limit = 36;
            const offset = (page - 1) * limit;
            const params = new URLSearchParams({
                limit: String(limit),
                offset: String(offset),
            });
            if (query) params.set('q', query);
            if (!nsfw) params.set('nsfw', '0');
            if (sort) params.set('sort', sort);
            const resp = await fetchWithProxy(`${apiBase}/lorebooks?${params.toString()}`, { headers });
            const data = await readJsonClassified(resp);
            const list = Array.isArray(data?.lorebooks) ? data.lorebooks : [];
            const items = list.map(lb => ({
                id: lb.id,
                name: lb.name || lb.file || 'Untitled Lorebook',
                creator: lb.creator || '',
                description: lb.description || (lb.keywords ? `Keywords: ${String(lb.keywords).slice(0, 140)}` : ''),
                avatarUrl: '',
                tags: Array.isArray(lb.topics) ? lb.topics : [],
                entryCount: lb.entry_count ?? null,
                tokenCount: lb.token_count ?? null,
                stars: lb.star_count ?? 0,
                downloads: null,
                nsfw: Boolean(lb.nsfw),
                url: `https://charavault.net/lorebooks/${encodeURIComponent(lb.id)}`,
                raw: lb,
            }));
            const total = data?.total ?? null;
            const hasMore = total != null ? (offset + list.length < total) : list.length >= limit;
            return { items, hasMore, total };
        },
        async fetchDetail(item) {
            const { apiBase, headers } = getCvConfig();
            const resp = await fetchWithProxy(`${apiBase}/lorebooks/${encodeURIComponent(item.id)}`, { headers });
            const raw = await readJsonClassified(resp);
            return normalizeLorebookToSillyTavern(raw, {
                name: raw?.name || item.name,
                description: raw?.description || item.description,
                creator: raw?.creator || item.creator,
                sourceProvider: 'charavault',
                sourceId: item.id,
                sourceUrl: item.url,
            });
        },
    },

    saucepan: {
        id: 'saucepan',
        name: 'Saucepan',
        icon: 'fa-solid fa-utensils',
        sorts: [
            { value: 'favorite_count', label: 'Most Favorited' },
            { value: 'companion_count', label: 'Most Attached' },
            { value: 'posted_at', label: 'Newest' },
            { value: 'updated', label: 'Recently Updated' },
            { value: 'total_word_count', label: 'Largest' },
        ],
        async search({ query, sort, page, nsfw }) {
            const body = {
                order_by: sort || 'favorite_count',
                asc: false,
                page,
                limit: 36,
                sus: !!nsfw,
            };
            if (query) body.query = query;
            let resp;
            try {
                resp = await fetch(`${CL_HELPER_PLUGIN_BASE}/saucepan-proxy/api/v1/search/lorebooks`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(body),
                });
                if (resp.status === 404 || resp.status === 403) {
                    throw new Error('cl-helper route unavailable');
                }
            } catch {
                resp = await fetchWithProxy('https://saucepan.ai/api/v1/search/lorebooks', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                    body: JSON.stringify(body),
                });
            }
            const data = await readJsonClassified(resp);
            const list = Array.isArray(data?.lorebooks) ? data.lorebooks : [];
            const items = list.map(lb => ({
                id: lb.id,
                name: lb.name || 'Untitled Lorebook',
                creator: lb.owner_handle ? `@${lb.owner_handle}` : '',
                description: lb.short_description || '',
                avatarUrl: lb.image_id ? `${CL_HELPER_PLUGIN_BASE}/saucepan-proxy/cdn/images/${lb.image_id}` : '',
                tags: Array.isArray(lb.tags) ? lb.tags.map(t => typeof t === 'string' ? t : (t.name || t.slug || '')).filter(Boolean) : [],
                entryCount: lb.chapter_count ?? null,
                tokenCount: lb.total_word_count ? Math.round(lb.total_word_count * 1.33) : null,
                stars: lb.favorite_count ?? 0,
                downloads: lb.companion_count ?? null,
                nsfw: Boolean(lb.nsfw || lb.very_nsfw),
                locked: Boolean(lb.definition_protection),
                url: `https://saucepan.ai/lorebook/${encodeURIComponent(lb.id)}`,
                raw: lb,
            }));
            return { items, hasMore: list.length >= 36, total: data?.total ?? null };
        },
        async fetchDetail(item) {
            const fetchSp = async (path) => {
                try {
                    const r = await fetch(`${CL_HELPER_PLUGIN_BASE}/saucepan-proxy${path}`, { headers: { Accept: 'application/json' } });
                    if (r.ok) return await readJsonClassified(r);
                    if (r.status === 404) return null;
                } catch { /* fallback below */ }
                const r2 = await fetchWithProxy(`https://saucepan.ai${path}`, { headers: { Accept: 'application/json' } });
                return await readJsonClassified(r2);
            };

            const detail = await fetchSp(`/api/v2/lorebooks/${encodeURIComponent(item.id)}`).catch(() => item.raw || {});
            let chaptersData = null;
            try {
                chaptersData = await fetchSp(`/api/v2/lorebooks/${encodeURIComponent(item.id)}/chapters`);
            } catch {
                chaptersData = null;
            }
            const chapters = Array.isArray(chaptersData)
                ? chaptersData
                : (Array.isArray(chaptersData?.chapters) ? chaptersData.chapters : []);

            const book = normalizeLorebookToSillyTavern({
                ...detail,
                chapters,
            }, {
                name: detail?.name || item.name,
                description: detail?.short_description || item.description,
                creator: detail?.owner_handle ? `@${detail.owner_handle}` : item.creator,
                sourceProvider: 'saucepan',
                sourceId: item.id,
                sourceUrl: item.url,
            });
            if (chapters.length === 0) {
                book._lockedNotice = detail?.definition_protection
                    ? 'This Saucepan lorebook has definition protection enabled, so its chapters cannot be exported publicly.'
                    : 'Sign in to Saucepan (Settings → Saucepan via cl-helper) to fetch chapters for this lorebook, or open it on Saucepan.';
            }
            return book;
        },
    },
};

export function hasOnlineLorebooks(providerId) {
    return Object.prototype.hasOwnProperty.call(LOREBOOK_ADAPTERS, providerId);
}

// ========================================
// MODAL UI & IMPORT FLOW
// ========================================

const state = {
    providerId: 'chub',
    query: '',
    sort: 'star_count',
    nsfw: false,
    page: 1,
    hasMore: false,
    total: null,
    items: [],
    loading: false,
    gen: 0,
    selectedItem: null,
    selectedBook: null,
    entryFilter: '',
};

function esc(str) {
    return CoreAPI.escapeHtml ? CoreAPI.escapeHtml(String(str ?? '')) : String(str ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getDefaultNsfw(providerId) {
    if (providerId === 'chub') return CoreAPI.getSetting?.('chubNsfw') === true;
    if (providerId === 'wyvern') return CoreAPI.getSetting?.('wyvernNsfw') === true;
    if (providerId === 'charavault') return CoreAPI.getSetting?.('charavaultNsfw') === true;
    if (providerId === 'saucepan') return CoreAPI.getSetting?.('saucepanNsfw') === true;
    return false;
}

function triggerJsonDownload(filename, data) {
    const out = { ...data };
    delete out._entryCount;
    delete out._lockedNotice;
    const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${sanitizeWorldBookName(filename)}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function importToSillyTavern(worldName, normalizedBook) {
    const cleanName = sanitizeWorldBookName(worldName || normalizedBook.name);
    if (typeof window.saveWorldInfoData !== 'function') {
        throw new Error('SillyTavern World Info API is not available in this window');
    }

    let finalName = cleanName;
    if (typeof window.listWorldInfoFiles === 'function') {
        const existing = await window.listWorldInfoFiles().catch(() => []);
        const existingSet = new Set(existing.map(w => String(w.file_id || w.name || '').toLowerCase()));
        if (existingSet.has(finalName.toLowerCase())) {
            let n = 2;
            while (existingSet.has(`${cleanName} (${n})`.toLowerCase()) && n < 100) n++;
            finalName = `${cleanName} (${n})`;
        }
    }

    const payload = { ...normalizedBook, name: finalName };
    delete payload._entryCount;
    delete payload._lockedNotice;

    const ok = await window.saveWorldInfoData(finalName, payload);
    if (!ok) throw new Error('SillyTavern failed to save World Info file');

    // Refresh ST's live world info list if embedded
    try {
        const host = window.parent && window.parent !== window ? window.parent : window;
        await host.SillyTavern?.getContext?.()?.updateWorldInfoList?.();
    } catch { /* non-fatal */ }

    return finalName;
}

function ensureCssLoaded() {
    if (typeof document === 'undefined') return;
    if (document.querySelector('link[href*="online-lorebooks.css"]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('./online-lorebooks.css', import.meta.url).href;
    document.head.appendChild(link);
}

function ensureModal() {
    ensureCssLoaded();
    let modal = document.getElementById('onlineLorebooksModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'onlineLorebooksModal';
    modal.className = 'modal-overlay hidden';
    modal.innerHTML = `
        <div class="modal-glass olb-modal-shell">
            <div class="olb-header">
                <div class="olb-title-row">
                    <h3><i class="fa-solid fa-book-atlas"></i> Online Lorebooks</h3>
                    <div class="olb-provider-pills" id="olbProviderPills">
                        ${Object.values(LOREBOOK_ADAPTERS).map(a => `
                            <button type="button" class="olb-provider-pill" data-provider="${a.id}">
                                <i class="${a.icon}"></i> ${esc(a.name)}
                            </button>
                        `).join('')}
                    </div>
                </div>
                <button type="button" class="modal-close-btn" id="olbCloseBtn" title="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>

            <div class="olb-toolbar" id="olbToolbar">
                <div class="olb-search-wrap">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="search" id="olbSearchInput" class="cl-input" placeholder="Search lorebooks by name, keyword, or tag..." autocomplete="off">
                    <button type="button" class="glass-btn icon-only olb-search-go" id="olbSearchBtn" title="Search">
                        <i class="fa-solid fa-arrow-right"></i>
                    </button>
                </div>
                <select id="olbSortSelect" class="cl-select olb-sort-select"></select>
                <button type="button" class="glass-btn olb-nsfw-btn" id="olbNsfwBtn" title="Toggle NSFW lorebooks">
                    <i class="fa-solid fa-shield"></i> <span>SFW</span>
                </button>
                <button type="button" class="glass-btn icon-only" id="olbRefreshBtn" title="Refresh">
                    <i class="fa-solid fa-rotate-right"></i>
                </button>
            </div>

            <div class="olb-body" id="olbBody">
                <div class="olb-status-bar" id="olbStatusBar"></div>
                <div class="olb-grid" id="olbGrid"></div>
                <div class="olb-load-more-wrap hidden" id="olbLoadMoreWrap">
                    <button type="button" class="glass-btn" id="olbLoadMoreBtn">
                        <i class="fa-solid fa-plus"></i> Load More Lorebooks
                    </button>
                </div>
            </div>

            <div class="olb-detail hidden" id="olbDetail">
                <div class="olb-detail-topbar">
                    <button type="button" class="glass-btn" id="olbBackBtn">
                        <i class="fa-solid fa-arrow-left"></i> Back to Lorebooks
                    </button>
                    <div class="olb-detail-actions">
                        <button type="button" class="glass-btn" id="olbCopyUrlBtn" title="Copy lorebook URL">
                            <i class="fa-solid fa-link"></i> Copy Link
                        </button>
                        <a class="glass-btn" id="olbOpenSiteBtn" href="#" target="_blank" rel="noopener noreferrer">
                            <i class="fa-solid fa-arrow-up-right-from-square"></i> Open
                        </a>
                        <button type="button" class="glass-btn" id="olbDownloadJsonBtn">
                            <i class="fa-solid fa-file-arrow-down"></i> Download JSON
                        </button>
                        <button type="button" class="glass-btn primary" id="olbImportStBtn">
                            <i class="fa-solid fa-download"></i> Import to SillyTavern
                        </button>
                    </div>
                </div>
                <div class="olb-detail-content" id="olbDetailContent"></div>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    // Mousedown-origin backdrop close
    let downOnBackdrop = false;
    modal.addEventListener('mousedown', (e) => { downOnBackdrop = (e.target === modal); });
    modal.addEventListener('click', (e) => {
        if (downOnBackdrop && e.target === modal) closeOnlineLorebooksModal();
        downOnBackdrop = false;
    });

    document.getElementById('olbCloseBtn')?.addEventListener('click', closeOnlineLorebooksModal);

    // Provider switch pills
    document.getElementById('olbProviderPills')?.addEventListener('click', (e) => {
        const pill = e.target.closest('.olb-provider-pill');
        if (!pill) return;
        const pid = pill.dataset.provider;
        if (pid && LOREBOOK_ADAPTERS[pid] && pid !== state.providerId) {
            switchProvider(pid);
        }
    });

    // Search
    const searchInput = document.getElementById('olbSearchInput');
    const doSearch = () => {
        state.query = (searchInput?.value || '').trim();
        loadPage(1, false);
    };
    document.getElementById('olbSearchBtn')?.addEventListener('click', doSearch);
    searchInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') { e.preventDefault(); doSearch(); }
    });

    // Sort
    document.getElementById('olbSortSelect')?.addEventListener('change', (e) => {
        state.sort = e.target.value;
        loadPage(1, false);
    });

    // NSFW toggle
    document.getElementById('olbNsfwBtn')?.addEventListener('click', () => {
        state.nsfw = !state.nsfw;
        syncNsfwBtn();
        loadPage(1, false);
    });

    // Refresh
    document.getElementById('olbRefreshBtn')?.addEventListener('click', () => loadPage(1, false));

    // Load more
    document.getElementById('olbLoadMoreBtn')?.addEventListener('click', () => {
        if (!state.loading && state.hasMore) loadPage(state.page + 1, true);
    });

    // Grid click delegation
    document.getElementById('olbGrid')?.addEventListener('click', async (e) => {
        const tagEl = e.target.closest('.olb-tag-chip');
        if (tagEl) {
            e.stopPropagation();
            const tag = tagEl.dataset.tag || '';
            if (tag && searchInput) {
                searchInput.value = tag;
                state.query = tag;
                loadPage(1, false);
            }
            return;
        }
        const quickImport = e.target.closest('.olb-card-import-btn');
        if (quickImport) {
            e.stopPropagation();
            const idx = Number(quickImport.dataset.idx);
            const item = state.items[idx];
            if (item) await handleQuickImport(item, quickImport);
            return;
        }
        const card = e.target.closest('.olb-card');
        if (card) {
            const idx = Number(card.dataset.idx);
            const item = state.items[idx];
            if (item) openDetailView(item);
        }
    });

    // Detail actions
    document.getElementById('olbBackBtn')?.addEventListener('click', closeDetailView);
    document.getElementById('olbCopyUrlBtn')?.addEventListener('click', () => {
        if (state.selectedItem?.url) copyTextToClipboard(state.selectedItem.url, 'Lorebook link copied');
    });
    document.getElementById('olbDownloadJsonBtn')?.addEventListener('click', () => {
        if (!state.selectedBook) return;
        const nameInput = document.getElementById('olbImportNameInput');
        triggerJsonDownload(nameInput?.value || state.selectedBook.name, state.selectedBook);
        CoreAPI.showToast?.('Lorebook JSON downloaded', 'success');
    });
    document.getElementById('olbImportStBtn')?.addEventListener('click', async () => {
        if (!state.selectedBook) return;
        const btn = document.getElementById('olbImportStBtn');
        const nameInput = document.getElementById('olbImportNameInput');
        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importing...';
        }
        try {
            const savedName = await importToSillyTavern(nameInput?.value || state.selectedBook.name, state.selectedBook);
            CoreAPI.showToast?.(`Imported "${savedName}" (${state.selectedBook._entryCount} entries) into SillyTavern World Info`, 'success');
            if (btn) btn.innerHTML = '<i class="fa-solid fa-check"></i> Imported!';
        } catch (err) {
            CoreAPI.showToast?.(`Import failed: ${err.message}`, 'error');
            if (btn) btn.innerHTML = '<i class="fa-solid fa-download"></i> Import to SillyTavern';
        } finally {
            setTimeout(() => {
                if (btn) {
                    btn.disabled = false;
                    btn.innerHTML = '<i class="fa-solid fa-download"></i> Import to SillyTavern';
                }
            }, 1500);
        }
    });

    window.registerOverlay?.({
        id: 'onlineLorebooksModal',
        tier: 4,
        close: () => closeOnlineLorebooksModal(),
        visible: (el) => !el.classList.contains('hidden'),
    });

    return modal;
}

function syncNsfwBtn() {
    const btn = document.getElementById('olbNsfwBtn');
    if (!btn) return;
    btn.classList.toggle('active', state.nsfw);
    btn.innerHTML = state.nsfw
        ? '<i class="fa-solid fa-fire"></i> <span>NSFW On</span>'
        : '<i class="fa-solid fa-shield"></i> <span>SFW</span>';
}

function switchProvider(providerId) {
    const adapter = LOREBOOK_ADAPTERS[providerId] || LOREBOOK_ADAPTERS.chub;
    state.providerId = adapter.id;
    state.sort = adapter.sorts[0].value;
    state.nsfw = getDefaultNsfw(adapter.id);
    state.page = 1;
    state.items = [];

    for (const pill of document.querySelectorAll('#olbProviderPills .olb-provider-pill')) {
        pill.classList.toggle('active', pill.dataset.provider === adapter.id);
    }

    const sortSel = document.getElementById('olbSortSelect');
    if (sortSel) {
        sortSel.innerHTML = adapter.sorts.map(s => `<option value="${esc(s.value)}">${esc(s.label)}</option>`).join('');
        sortSel.value = state.sort;
    }

    syncNsfwBtn();
    closeDetailView();
    loadPage(1, false);
}

async function loadPage(page, append) {
    const adapter = LOREBOOK_ADAPTERS[state.providerId];
    if (!adapter) return;
    const gen = ++state.gen;
    state.loading = true;
    state.page = page;

    const grid = document.getElementById('olbGrid');
    const status = document.getElementById('olbStatusBar');
    const loadMoreWrap = document.getElementById('olbLoadMoreWrap');
    const loadMoreBtn = document.getElementById('olbLoadMoreBtn');

    if (!append && grid) {
        grid.innerHTML = `<div class="olb-loading"><i class="fa-solid fa-spinner fa-spin"></i> Loading ${esc(adapter.name)} lorebooks...</div>`;
    }
    if (loadMoreBtn) loadMoreBtn.disabled = true;

    try {
        const res = await adapter.search({
            query: state.query,
            sort: state.sort,
            page,
            nsfw: state.nsfw,
        });
        if (gen !== state.gen) return;

        state.hasMore = !!res.hasMore;
        state.total = res.total;
        state.items = append ? state.items.concat(res.items || []) : (res.items || []);

        if (status) {
            const countText = state.total != null
                ? `${state.items.length} of ${Number(state.total).toLocaleString()} lorebooks`
                : `${state.items.length} lorebook${state.items.length === 1 ? '' : 's'} loaded`;
            status.textContent = `${adapter.name} — ${countText}`;
        }

        renderGrid();
        loadMoreWrap?.classList.toggle('hidden', !state.hasMore);
    } catch (err) {
        if (gen !== state.gen) return;
        if (grid && !append) {
            grid.innerHTML = `
                <div class="olb-error">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                    <div>Could not load ${esc(adapter.name)} lorebooks: ${esc(err.message || String(err))}</div>
                    <button type="button" class="glass-btn" id="olbRetryBtn"><i class="fa-solid fa-rotate-right"></i> Retry</button>
                </div>`;
            document.getElementById('olbRetryBtn')?.addEventListener('click', () => loadPage(1, false));
        } else {
            CoreAPI.showToast?.(`Failed to load more lorebooks: ${err.message}`, 'error');
        }
    } finally {
        if (gen === state.gen) {
            state.loading = false;
            if (loadMoreBtn) loadMoreBtn.disabled = false;
        }
    }
}

function renderGrid() {
    const grid = document.getElementById('olbGrid');
    if (!grid) return;
    if (!state.items.length) {
        grid.innerHTML = `<div class="olb-empty"><i class="fa-solid fa-book-open"></i><p>No lorebooks found matching your filters.</p></div>`;
        return;
    }

    grid.innerHTML = state.items.map((item, idx) => {
        const stats = [];
        if (item.entryCount != null) stats.push(`<span><i class="fa-solid fa-list"></i> ${item.entryCount} entries</span>`);
        if (item.tokenCount != null) stats.push(`<span><i class="fa-solid fa-coins"></i> ${Number(item.tokenCount).toLocaleString()} tok</span>`);
        if (item.stars) stats.push(`<span><i class="fa-solid fa-star"></i> ${Number(item.stars).toLocaleString()}</span>`);
        const tagsHtml = (item.tags || []).slice(0, 5).map(t =>
            `<span class="olb-tag-chip" data-tag="${esc(t)}" title="Search lorebooks for ${esc(t)}">${esc(t)}</span>`
        ).join('');

        return `
            <div class="olb-card" data-idx="${idx}">
                <div class="olb-card-top">
                    ${item.avatarUrl
                        ? `<img class="olb-card-thumb" src="${esc(item.avatarUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">`
                        : `<div class="olb-card-icon"><i class="fa-solid fa-book-atlas"></i></div>`}
                    <div class="olb-card-head">
                        <div class="olb-card-name" title="${esc(item.name)}">${esc(item.name)}</div>
                        ${item.creator ? `<div class="olb-card-creator">by ${esc(item.creator)}</div>` : ''}
                    </div>
                    ${item.nsfw ? '<span class="olb-nsfw-pill">NSFW</span>' : ''}
                    ${item.locked ? '<span class="olb-lock-pill" title="Protected chapters"><i class="fa-solid fa-lock"></i></span>' : ''}
                </div>
                ${item.description ? `<div class="olb-card-desc">${esc(item.description.slice(0, 200))}</div>` : ''}
                ${tagsHtml ? `<div class="olb-card-tags">${tagsHtml}</div>` : ''}
                <div class="olb-card-footer">
                    <div class="olb-card-stats">${stats.join('')}</div>
                    <button type="button" class="glass-btn olb-card-import-btn" data-idx="${idx}" title="Import directly into SillyTavern World Info">
                        <i class="fa-solid fa-download"></i> Import
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

async function handleQuickImport(item, btn) {
    const adapter = LOREBOOK_ADAPTERS[state.providerId];
    if (!adapter) return;
    const orig = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
    try {
        const book = await adapter.fetchDetail(item);
        if (!book._entryCount && book._lockedNotice) {
            CoreAPI.showToast?.(book._lockedNotice, 'warning');
            btn.innerHTML = orig;
            return;
        }
        const savedName = await importToSillyTavern(book.name, book);
        CoreAPI.showToast?.(`Imported "${savedName}" (${book._entryCount} entries) into SillyTavern`, 'success');
        btn.innerHTML = '<i class="fa-solid fa-check"></i>';
    } catch (err) {
        CoreAPI.showToast?.(`Failed to import lorebook: ${err.message}`, 'error');
        btn.innerHTML = orig;
    } finally {
        setTimeout(() => { btn.disabled = false; }, 1000);
    }
}

async function openDetailView(item) {
    const adapter = LOREBOOK_ADAPTERS[state.providerId];
    if (!adapter) return;
    state.selectedItem = item;
    state.selectedBook = null;
    state.entryFilter = '';

    document.getElementById('olbToolbar')?.classList.add('hidden');
    document.getElementById('olbBody')?.classList.add('hidden');
    document.getElementById('olbDetail')?.classList.remove('hidden');

    const openLink = document.getElementById('olbOpenSiteBtn');
    if (openLink) openLink.href = item.url || '#';
    const dlBtn = document.getElementById('olbDownloadJsonBtn');
    const impBtn = document.getElementById('olbImportStBtn');
    if (dlBtn) dlBtn.disabled = true;
    if (impBtn) impBtn.disabled = true;

    const content = document.getElementById('olbDetailContent');
    if (content) {
        content.innerHTML = `<div class="olb-loading"><i class="fa-solid fa-spinner fa-spin"></i> Loading lorebook entries for "${esc(item.name)}"...</div>`;
    }

    try {
        const book = await adapter.fetchDetail(item);
        if (state.selectedItem !== item) return;
        state.selectedBook = book;
        const canExport = book._entryCount > 0;
        if (dlBtn) dlBtn.disabled = !canExport;
        if (impBtn) impBtn.disabled = !canExport;
        renderDetailContent(item, book);
    } catch (err) {
        if (state.selectedItem !== item) return;
        if (content) {
            content.innerHTML = `
                <div class="olb-error">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                    <div>Could not load lorebook entries: ${esc(err.message || String(err))}</div>
                </div>`;
        }
    }
}

function renderDetailContent(item, book) {
    const content = document.getElementById('olbDetailContent');
    if (!content) return;
    const entries = Object.values(book.entries || {});

    content.innerHTML = `
        <div class="olb-detail-hero">
            ${item.avatarUrl ? `<img class="olb-detail-avatar" src="${esc(item.avatarUrl)}" alt="" onerror="this.style.display='none'">` : ''}
            <div class="olb-detail-meta">
                <h4>${esc(book.name)}</h4>
                <div class="olb-detail-sub">
                    ${item.creator ? `<span><i class="fa-solid fa-user"></i> ${esc(item.creator)}</span>` : ''}
                    <span><i class="fa-solid fa-list"></i> ${entries.length} entr${entries.length === 1 ? 'y' : 'ies'}</span>
                    ${book.token_budget ? `<span><i class="fa-solid fa-coins"></i> Budget: ${book.token_budget}</span>` : ''}
                    <span><i class="fa-solid fa-magnifying-glass"></i> Scan depth: ${book.scan_depth}</span>
                </div>
                ${book.description ? `<p class="olb-detail-desc">${esc(book.description)}</p>` : ''}
                <div class="olb-import-name-row">
                    <label for="olbImportNameInput">Save in SillyTavern as:</label>
                    <input type="text" id="olbImportNameInput" class="cl-input" value="${esc(book.name)}">
                </div>
            </div>
        </div>
        ${book._lockedNotice ? `<div class="olb-notice"><i class="fa-solid fa-lock"></i> ${esc(book._lockedNotice)}</div>` : ''}
        <div class="olb-entries-header">
            <h5>Entries (${entries.length})</h5>
            <input type="search" id="olbEntryFilterInput" class="cl-input olb-entry-filter" placeholder="Filter entries by title, keyword, or content..." autocomplete="off">
        </div>
        <div class="olb-entries-list" id="olbEntriesList"></div>
    `;

    const filterInput = document.getElementById('olbEntryFilterInput');
    filterInput?.addEventListener('input', (e) => {
        state.entryFilter = (e.target.value || '').trim().toLowerCase();
        renderEntriesList(entries);
    });
    renderEntriesList(entries);
}

function renderEntriesList(entries) {
    const listEl = document.getElementById('olbEntriesList');
    if (!listEl) return;
    const q = state.entryFilter;
    const filtered = q
        ? entries.filter(e =>
            (e.comment || '').toLowerCase().includes(q) ||
            (e.content || '').toLowerCase().includes(q) ||
            (e.key || []).some(k => k.toLowerCase().includes(q)) ||
            (e.keysecondary || []).some(k => k.toLowerCase().includes(q))
        )
        : entries;

    if (!filtered.length) {
        listEl.innerHTML = `<div class="olb-empty">No matching entries.</div>`;
        return;
    }

    listEl.innerHTML = filtered.slice(0, 300).map(e => `
        <details class="olb-entry-item">
            <summary class="olb-entry-summary">
                <span class="olb-entry-title">${esc(e.comment || 'Untitled Entry')}</span>
                <span class="olb-entry-badges">
                    ${e.constant ? '<span class="olb-badge constant">Constant</span>' : ''}
                    ${e.disable ? '<span class="olb-badge disabled">Disabled</span>' : ''}
                    <span class="olb-badge order">#${e.order}</span>
                </span>
            </summary>
            <div class="olb-entry-body">
                ${(e.key?.length || e.keysecondary?.length) ? `
                    <div class="olb-entry-keys">
                        ${(e.key || []).map(k => `<span class="olb-key-pill">${esc(k)}</span>`).join('')}
                        ${(e.keysecondary || []).map(k => `<span class="olb-key-pill secondary">${esc(k)}</span>`).join('')}
                    </div>
                ` : ''}
                <pre class="olb-entry-content">${esc(e.content || '')}</pre>
            </div>
        </details>
    `).join('');
}

function closeDetailView() {
    state.selectedItem = null;
    state.selectedBook = null;
    document.getElementById('olbDetail')?.classList.add('hidden');
    document.getElementById('olbToolbar')?.classList.remove('hidden');
    document.getElementById('olbBody')?.classList.remove('hidden');
}

export function openOnlineLorebooksModal(providerId = 'chub') {
    const modal = ensureModal();
    modal.classList.remove('hidden');
    window.pushOverlayGuard?.();
    const target = LOREBOOK_ADAPTERS[providerId] ? providerId : 'chub';
    switchProvider(target);
}

export function closeOnlineLorebooksModal() {
    state.gen++;
    closeDetailView();
    document.getElementById('onlineLorebooksModal')?.classList.add('hidden');
}

// Expose globally so any provider filter bar can open it cleanly
if (typeof window !== 'undefined') {
    window.openOnlineLorebooksModal = openOnlineLorebooksModal;
}
