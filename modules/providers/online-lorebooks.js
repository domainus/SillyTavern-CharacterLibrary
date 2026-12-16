// Online Lorebooks Browser & Importer
// Browse, search, inspect entries, download JSON, and import standalone lorebooks
// directly into SillyTavern World Info from providers that host a Lorebooks section:
// ChubAI, Wyvern, CharaVault, and Saucepan.

import CoreAPI from '../core-api.js';
import {
    fetchWithProxy,
    readJsonClassified,
    copyTextToClipboard,
    proxyEncode,
    CL_HELPER_PLUGIN_BASE,
} from './provider-utils.js';
import { enqueueBackgroundImport, registerBackgroundQueueRunner } from './background-import-queue.js';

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
                    name,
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
// LOREBOOK DIFF & UPDATE CHECKING (pure + testable)
// ========================================

function extractEntriesArray(world) {
    if (!world) return [];
    if (Array.isArray(world)) return world.filter(e => e && typeof e === 'object');
    if (Array.isArray(world.entries)) return world.entries.filter(e => e && typeof e === 'object');
    if (world.entries && typeof world.entries === 'object') {
        return Object.values(world.entries).filter(e => e && typeof e === 'object');
    }
    return [];
}

function normalizeEntryComment(entry) {
    return String(entry?.comment ?? entry?.name ?? entry?.title ?? '')
        .trim()
        .toLowerCase()
        .replace(/\s+/g, ' ');
}

function normalizedKeyList(rawKeys) {
    return toKeyArray(rawKeys)
        .map(k => k.toLowerCase())
        .filter(Boolean);
}

function primaryKeySignature(entry) {
    const keys = Array.from(new Set(normalizedKeyList(
        entry?.key ?? entry?.keys ?? entry?.triggers ?? entry?.trigger_words ?? entry?.keywords
    ))).sort();
    return keys.join('|');
}

function secondaryKeySignature(entry) {
    const keys = Array.from(new Set(normalizedKeyList(
        entry?.keysecondary ?? entry?.secondary_keys ?? entry?.secondaryKeys
    ))).sort();
    return keys.join('|');
}

function entryDisabled(entry) {
    if (typeof entry?.disable === 'boolean') return entry.disable;
    if (typeof entry?.enabled === 'boolean') return !entry.enabled;
    return false;
}

function entryOrder(entry) {
    const n = Number(entry?.order ?? entry?.insertion_order);
    return Number.isFinite(n) ? n : 100;
}

function entryProbability(entry) {
    const n = Number(entry?.probability ?? entry?.extensions?.probability);
    return Number.isFinite(n) ? n : 100;
}

function computeChangedFields(local, remote) {
    const changed = [];
    const lComment = String(local?.comment ?? local?.name ?? local?.title ?? '').trim();
    const rComment = String(remote?.comment ?? remote?.name ?? remote?.title ?? '').trim();
    if (lComment !== rComment) changed.push('comment');

    const lContent = String(local?.content ?? local?.body ?? local?.text ?? '').replace(/\r\n/g, '\n');
    const rContent = String(remote?.content ?? remote?.body ?? remote?.text ?? '').replace(/\r\n/g, '\n');
    if (lContent !== rContent) changed.push('content');

    if (primaryKeySignature(local) !== primaryKeySignature(remote)) changed.push('key');
    if (secondaryKeySignature(local) !== secondaryKeySignature(remote)) changed.push('keysecondary');
    if (Boolean(local?.constant) !== Boolean(remote?.constant)) changed.push('constant');
    if (entryDisabled(local) !== entryDisabled(remote)) changed.push('disable');
    if (entryOrder(local) !== entryOrder(remote)) changed.push('order');
    if (normalizePosition(local?.position ?? local?.extensions?.position) !== normalizePosition(remote?.position ?? remote?.extensions?.position)) {
        changed.push('position');
    }
    if (Boolean(local?.selective) !== Boolean(remote?.selective)) changed.push('selective');
    if (entryProbability(local) !== entryProbability(remote)) changed.push('probability');
    return changed;
}

/**
 * Compare a local SillyTavern World Info object against a remote lorebook.
 * Matches entries by normalized `comment` (title) or sorted primary `key` signature.
 * @param {Object} localWorld
 * @param {Object} remoteWorld
 * @returns {{ added: Object[], modified: Array<{ local: Object, remote: Object, changedFields: string[] }>, removed: Object[], unchangedCount: number, hasChanges: boolean }}
 */
export function diffLorebookEntries(localWorld, remoteWorld) {
    const localList = extractEntriesArray(localWorld);
    const remoteList = extractEntriesArray(remoteWorld);

    const byComment = new Map();
    const byKeySig = new Map();

    localList.forEach((entry, idx) => {
        const c = normalizeEntryComment(entry);
        if (c) {
            if (!byComment.has(c)) byComment.set(c, []);
            byComment.get(c).push(idx);
        }
        const ks = primaryKeySignature(entry);
        if (ks) {
            if (!byKeySig.has(ks)) byKeySig.set(ks, []);
            byKeySig.get(ks).push(idx);
        }
    });

    const matchedLocal = new Set();
    const added = [];
    const modified = [];
    let unchangedCount = 0;

    const takeUnmatched = (indices) => {
        if (!indices) return -1;
        for (const idx of indices) {
            if (!matchedLocal.has(idx)) {
                matchedLocal.add(idx);
                return idx;
            }
        }
        return -1;
    };

    for (const remote of remoteList) {
        const c = normalizeEntryComment(remote);
        let localIdx = c ? takeUnmatched(byComment.get(c)) : -1;
        if (localIdx === -1) {
            const ks = primaryKeySignature(remote);
            localIdx = ks ? takeUnmatched(byKeySig.get(ks)) : -1;
        }

        if (localIdx === -1) {
            added.push(remote);
        } else {
            const local = localList[localIdx];
            const changedFields = computeChangedFields(local, remote);
            if (changedFields.length > 0) {
                modified.push({ local, remote, changedFields });
            } else {
                unchangedCount++;
            }
        }
    }

    const removed = [];
    localList.forEach((entry, idx) => {
        if (!matchedLocal.has(idx)) removed.push(entry);
    });

    const hasChanges = added.length > 0 || modified.length > 0 || removed.length > 0;
    return { added, modified, removed, unchangedCount, hasChanges };
}

/**
 * Fetch the latest remote version of a locally tracked lorebook and compute its entry diff.
 * @param {string} worldName
 * @param {Object} localData
 * @returns {Promise<{ worldName: string, source: Object, diff: Object, remoteBook: Object }>}
 */
export async function checkLorebookUpdate(worldName, localData) {
    const source = localData?.extensions?.character_library_source;
    if (!source || !source.provider || source.id == null || source.id === '') {
        throw new Error(`Lorebook "${worldName}" has no online source metadata`);
    }
    const adapter = LOREBOOK_ADAPTERS[source.provider];
    if (!adapter || typeof adapter.fetchDetail !== 'function') {
        throw new Error(`Unsupported online lorebook provider: ${source.provider}`);
    }
    const remoteBook = await adapter.fetchDetail({
        id: source.id,
        name: source.name || localData?.name || worldName,
        url: source.url || '',
        creator: source.creator || '',
    });
    const diff = diffLorebookEntries(localData, remoteBook);
    return { worldName, source, diff, remoteBook };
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
    return { apiBase, headers, hasGateway: Boolean(gwUrl) };
}

async function fetchCvLorebookApi(relPath) {
    const { apiBase, headers, hasGateway } = getCvConfig();
    if (!hasGateway) {
        try {
            const resp = typeof CoreAPI.apiRequest === 'function'
                ? await CoreAPI.apiRequest(`${CL_HELPER_PLUGIN_BASE}/charavault-proxy/api${relPath}`, 'GET', null, headers)
                : await fetch(`/api${CL_HELPER_PLUGIN_BASE}/charavault-proxy/api${relPath}`, { headers });
            if (resp && resp.status !== 404) return resp;
        } catch { /* fallback below */ }
    }
    return await fetchWithProxy(`${apiBase}${relPath}`, { headers });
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

    botbooru: {
        id: 'botbooru',
        name: 'Botbooru',
        icon: 'fa-solid fa-robot',
        sorts: [
            { value: 'latest', label: 'Latest' },
            { value: 'favorites', label: 'Most Favorited' },
            { value: 'downloads', label: 'Most Downloaded' },
            { value: 'entries', label: 'Most Entries' },
        ],
        async search({ query, sort, page, nsfw }) {
            const limit = 36;
            const offset = (page - 1) * limit;
            const params = new URLSearchParams({
                limit: String(limit),
                offset: String(offset),
                sfw_only: String(!nsfw),
            });
            if (query) params.set('q', query);
            if (sort) params.set('sort', sort);
            const path = `/api/lorebooks?${params.toString()}`;
            let resp;
            const bbToken = CoreAPI.getSetting?.('botbooruToken');
            try {
                if (typeof CoreAPI.apiRequest === 'function') {
                    const headers = bbToken ? { 'X-CL-Botbooru-Auth': `Bearer ${bbToken}` } : {};
                    resp = await CoreAPI.apiRequest(`${CL_HELPER_PLUGIN_BASE}/botbooru-proxy${path}`, 'GET', null, headers);
                    if (!resp || resp.status === 404 || resp.status === 403) throw new Error('fallback');
                } else {
                    throw new Error('fallback');
                }
            } catch {
                const headers = { Accept: 'application/json' };
                if (bbToken) headers['Authorization'] = `Bearer ${bbToken}`;
                resp = await fetchWithProxy(`https://botbooru.com${path}`, { headers });
            }
            const data = await readJsonClassified(resp);
            const list = Array.isArray(data?.items) ? data.items : [];
            const items = list.map(lb => {
                const num = lb.number ?? lb.id;
                const coverFile = lb.cover_image_filename;
                const avatarUrl = coverFile
                    ? `/proxy/${proxyEncode(`https://botbooru.com/images/preview/480/${coverFile}`)}`
                    : '';
                return {
                    id: num,
                    number: num,
                    name: lb.title || lb.name || 'Untitled Lorebook',
                    creator: lb.uploader_username || '',
                    description: lb.tagline || lb.first_entry_snippet || '',
                    avatarUrl,
                    tags: Array.isArray(lb.top_keys) ? lb.top_keys.slice(0, 6) : [],
                    entryCount: lb.entry_count ?? null,
                    tokenCount: lb.token_estimate ?? null,
                    stars: lb.favorite_count ?? 0,
                    downloads: lb.downloads ?? null,
                    nsfw: lb.content_rating && lb.content_rating !== 'sfw',
                    url: `https://botbooru.com/lorebook/${encodeURIComponent(num)}`,
                    raw: lb,
                };
            });
            const total = data?.total ?? null;
            const hasMore = total != null ? (offset + list.length < total) : list.length >= limit;
            return { items, hasMore, total };
        },
        async fetchDetail(item) {
            const num = item.number ?? item.id;
            const path = `/api/lorebooks/${encodeURIComponent(num)}/download.json`;
            const bbToken = CoreAPI.getSetting?.('botbooruToken');
            let resp;
            try {
                if (typeof CoreAPI.apiRequest === 'function') {
                    const headers = bbToken ? { 'X-CL-Botbooru-Auth': `Bearer ${bbToken}` } : {};
                    resp = await CoreAPI.apiRequest(`${CL_HELPER_PLUGIN_BASE}/botbooru-proxy${path}`, 'GET', null, headers);
                    if (!resp || resp.status === 404 || resp.status === 403) throw new Error('fallback');
                } else {
                    throw new Error('fallback');
                }
            } catch {
                const headers = { Accept: 'application/json' };
                if (bbToken) headers['Authorization'] = `Bearer ${bbToken}`;
                resp = await fetchWithProxy(`https://botbooru.com${path}`, { headers });
            }
            const raw = await readJsonClassified(resp);
            return normalizeLorebookToSillyTavern(raw, {
                name: item.name,
                description: item.description,
                creator: item.creator,
                sourceProvider: 'botbooru',
                sourceId: num,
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
            const limit = 36;
            const offset = (page - 1) * limit;
            const params = new URLSearchParams({
                limit: String(limit),
                offset: String(offset),
            });
            if (query) params.set('q', query);
            if (!nsfw) params.set('nsfw', '0');
            if (sort) params.set('sort', sort);
            const resp = await fetchCvLorebookApi(`/lorebooks?${params.toString()}`);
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
            const resp = await fetchCvLorebookApi(`/lorebooks/${encodeURIComponent(item.id)}`);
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
                if (typeof CoreAPI.apiRequest === 'function') {
                    resp = await CoreAPI.apiRequest(`${CL_HELPER_PLUGIN_BASE}/saucepan-proxy/api/v1/search/lorebooks`, 'POST', body);
                } else {
                    resp = await fetch(`/api${CL_HELPER_PLUGIN_BASE}/saucepan-proxy/api/v1/search/lorebooks`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
                        body: JSON.stringify(body),
                    });
                }
                if (!resp || resp.status === 404 || resp.status === 403) {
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
                avatarUrl: lb.image_id ? `/api${CL_HELPER_PLUGIN_BASE}/saucepan-proxy/cdn/${lb.image_id}/card` : '',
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
                    const r = typeof CoreAPI.apiRequest === 'function'
                        ? await CoreAPI.apiRequest(`${CL_HELPER_PLUGIN_BASE}/saucepan-proxy${path}`, 'GET')
                        : await fetch(`/api${CL_HELPER_PLUGIN_BASE}/saucepan-proxy${path}`, { headers: { Accept: 'application/json' } });
                    if (r?.ok) return await readJsonClassified(r);
                    if (r?.status === 404) return null;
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

    aicharactercards: {
        id: 'aicharactercards',
        name: 'AICharacterCards',
        icon: 'fa-solid fa-id-card',
        sorts: [
            { value: 'newest', label: 'Newest' },
            { value: 'downloads', label: 'Most Downloaded' },
            { value: 'rating', label: 'Top Rated' },
        ],
        async search({ query, sort, page, nsfw }) {
            const limit = 36;
            const params = new URLSearchParams({
                page: String(page || 1),
                limit: String(limit),
            });
            if (query) params.set('search', query);
            if (sort) params.set('sort', sort);
            if (!nsfw) params.set('nsfw', 'false');
            const resp = await fetchWithProxy(`https://api.aicharactercards.com/api/lorebooks?${params.toString()}`, {
                headers: { Accept: 'application/json' },
            });
            const data = await readJsonClassified(resp);
            const list = Array.isArray(data?.data) ? data.data : [];
            const items = list
                .filter(lb => nsfw || !lb.isNsfw)
                .map(lb => {
                    const img = lb.imageUrl
                        ? (String(lb.imageUrl).startsWith('http') ? lb.imageUrl : `https://api.aicharactercards.com${lb.imageUrl}`)
                        : '';
                    return {
                        id: lb.id,
                        name: lb.title || lb.name || 'Untitled Lorebook',
                        creator: lb.author || '',
                        description: lb.excerpt || lb.description || '',
                        avatarUrl: img,
                        tags: Array.isArray(lb.tags)
                            ? lb.tags.map(t => (typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean)
                            : [],
                        entryCount: lb.entryCount ?? null,
                        tokenCount: lb.tokenCount ?? null,
                        stars: lb.ratingCount ?? 0,
                        downloads: lb.downloadCount ?? null,
                        nsfw: Boolean(lb.isNsfw),
                        url: `https://aicharactercards.com/lorebooks/${encodeURIComponent(lb.id)}`,
                        raw: lb,
                    };
                });
            const total = data?.pagination?.total ?? null;
            const hasMore = total != null ? (page * limit < total) : list.length >= limit;
            return { items, hasMore, total };
        },
        async fetchDetail(item) {
            const resp = await fetchWithProxy(`https://api.aicharactercards.com/api/lorebooks/${encodeURIComponent(item.id)}/download`, {
                headers: { Accept: 'application/json' },
            });
            const raw = await readJsonClassified(resp);
            return normalizeLorebookToSillyTavern(raw, {
                name: item.name,
                description: item.description,
                creator: item.creator,
                sourceProvider: 'aicharactercards',
                sourceId: item.id,
                sourceUrl: item.url,
            });
        },
    },
};

export function hasOnlineLorebooks(providerId) {
    return Object.prototype.hasOwnProperty.call(LOREBOOK_ADAPTERS, providerId);
}

// ========================================
// MULTI-SITE LOREBOOK MERGE & DEDUPE (pure, testable)
// ========================================

const MULTI_LOREBOOK_SORTS = [
    { value: 'relevance', label: 'Relevance' },
    { value: 'stars', label: 'Most Popular' },
    { value: 'entries', label: 'Most Entries' },
    { value: 'tokens', label: 'Most Tokens' },
    { value: 'name', label: 'Name A–Z' },
];

const MULTI_LOREBOOK_TIMEOUT_MS = 12_000;

export function normalizeLorebookSearchKey(name) {
    return String(name ?? '')
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

function lorebookQualityScore(item, rank) {
    const entries = Math.max(0, Number(item.entryCount) || 0);
    const stars = Math.max(0, Number(item.stars) || 0);
    const tokens = Math.max(0, Number(item.tokenCount) || 0);
    return (1000 / (rank + 1)) * 0.4
        + Math.log10(stars + 1) * 24
        + Math.log10(entries + 1) * 30
        + Math.log10(tokens + 1) * 8
        + (item.description ? 5 : 0)
        + (item.locked ? -40 : 0);
}

/**
 * Merge lorebook results from multiple providers into a single sorted list.
 * When `dedupe: true`, groups books with the same normalized title, keeping the
 * richest copy as primary and attaching `alsoOn: [{ providerId, providerName, url }]`.
 * @param {Array<{ providerId: string, providerName: string, items: Array<Object> }>} perProviderResults
 * @param {{ sort?: 'relevance'|'stars'|'entries'|'tokens'|'name', dedupe?: boolean }} [options]
 * @returns {Array<Object>}
 */
export function mergeMultiLorebookResults(perProviderResults, { sort = 'relevance', dedupe = false } = {}) {
    if (!Array.isArray(perProviderResults) || perProviderResults.length === 0) return [];
    const flat = [];
    for (const group of perProviderResults) {
        if (!group || !Array.isArray(group.items)) continue;
        const providerId = String(group.providerId || '');
        const providerName = String(group.providerName || LOREBOOK_ADAPTERS[providerId]?.name || providerId);
        group.items.forEach((rawItem, idx) => {
            if (!rawItem || typeof rawItem !== 'object') return;
            const stars = Number(rawItem.stars) || 0;
            const entries = rawItem.entryCount != null ? Number(rawItem.entryCount) : -1;
            const tokens = rawItem.tokenCount != null ? Number(rawItem.tokenCount) : -1;
            flat.push({
                ...rawItem,
                providerId,
                providerName,
                alsoOn: [],
                _rank: idx,
                _relevance: (1000 / (idx + 1)) + Math.log10(Math.max(0, stars) + 1) * 18,
                _quality: lorebookQualityScore(rawItem, idx),
                _stars: stars,
                _entries: entries,
                _tokens: tokens,
            });
        });
    }

    let merged;
    if (dedupe) {
        const buckets = new Map();
        for (const item of flat) {
            const key = normalizeLorebookSearchKey(item.name) || `__lb_${item.providerId}_${item.id}_${buckets.size}`;
            let list = buckets.get(key);
            if (!list) { list = []; buckets.set(key, list); }
            list.push(item);
        }
        merged = [];
        for (const bucket of buckets.values()) {
            if (bucket.length === 1) {
                merged.push(bucket[0]);
                continue;
            }
            bucket.sort((a, b) => (b._quality - a._quality) || (b._stars - a._stars) || (a._rank - b._rank));
            const primary = { ...bucket[0], alsoOn: [] };
            const seen = new Set([primary.providerId]);
            for (let i = 1; i < bucket.length; i++) {
                const alt = bucket[i];
                if (seen.has(alt.providerId)) continue;
                seen.add(alt.providerId);
                primary.alsoOn.push({
                    providerId: alt.providerId,
                    providerName: alt.providerName,
                    url: alt.url || '',
                });
            }
            primary._relevance = Math.max(...bucket.map(b => b._relevance));
            merged.push(primary);
        }
    } else {
        merged = flat;
    }

    const sorted = [...merged];
    switch (sort) {
        case 'stars':
            sorted.sort((a, b) => (b._stars - a._stars) || (b._relevance - a._relevance));
            break;
        case 'entries':
            sorted.sort((a, b) => (b._entries - a._entries) || (b._relevance - a._relevance));
            break;
        case 'tokens':
            sorted.sort((a, b) => (b._tokens - a._tokens) || (b._relevance - a._relevance));
            break;
        case 'name':
            sorted.sort((a, b) => String(a.name || '').localeCompare(String(b.name || ''), undefined, { sensitivity: 'base' }));
            break;
        case 'relevance':
        default:
            sorted.sort((a, b) => (b._relevance - a._relevance) || (b._stars - a._stars));
            break;
    }

    return sorted.map(({ _rank, _relevance, _quality, _stars, _entries, _tokens, ...clean }) => clean);
}

// ========================================
// MODAL UI & IMPORT FLOW
// ========================================

const state = {
    providerId: 'chub',
    query: '',
    sort: 'star_count',
    nsfw: false,
    dedupe: true,
    page: 1,
    hasMore: false,
    total: null,
    items: [],
    multiResults: new Map(),
    multiStatuses: new Map(),
    loading: false,
    gen: 0,
    selectedItem: null,
    selectedBook: null,
    entryFilter: '',
    selectMode: false,
    selectedKeys: new Set(),
    batchImporting: false,
};

function getItemKey(item, idx = 0) {
    const pid = item?.providerId || state.providerId;
    return `${pid}:${item?.id != null ? String(item.id) : `idx-${idx}`}`;
}

function resolveItemAdapter(item) {
    const pid = item?.providerId || state.providerId;
    return LOREBOOK_ADAPTERS[pid] || null;
}

function esc(str) {
    return CoreAPI.escapeHtml ? CoreAPI.escapeHtml(String(str ?? '')) : String(str ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getDefaultNsfw(providerId) {
    if (providerId === 'all') {
        return ['chubNsfw', 'wyvernNsfw', 'botbooruNsfw', 'charavaultNsfw', 'saucepanNsfw', 'aiccNsfw']
            .some(k => CoreAPI.getSetting?.(k) === true);
    }
    if (providerId === 'chub') return CoreAPI.getSetting?.('chubNsfw') === true;
    if (providerId === 'wyvern') return CoreAPI.getSetting?.('wyvernNsfw') === true;
    if (providerId === 'botbooru') return CoreAPI.getSetting?.('botbooruNsfw') === true;
    if (providerId === 'charavault') return CoreAPI.getSetting?.('charavaultNsfw') === true;
    if (providerId === 'saucepan') return CoreAPI.getSetting?.('saucepanNsfw') === true;
    if (providerId === 'aicharactercards') return CoreAPI.getSetting?.('aiccNsfw') === true;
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
        <div class="modal-glass olb-modal-shell" id="olbShell">
            <div class="olb-header">
                <div class="olb-title-row">
                    <h3><i class="fa-solid fa-book-atlas"></i> Online Lorebooks</h3>
                    <div class="olb-provider-pills" id="olbProviderPills">
                        <button type="button" class="olb-provider-pill olb-all-pill" data-provider="all" title="Search across all 5 lorebook catalogs at once">
                            <i class="fa-solid fa-layer-group"></i> All Sites
                        </button>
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
                <button type="button" class="glass-btn olb-dedupe-btn hidden" id="olbDedupeBtn" title="Deduplicate identical lorebooks across sites">
                    <i class="fa-solid fa-clone"></i> <span>Dedupe</span>
                </button>
                <button type="button" class="glass-btn olb-select-btn" id="olbSelectModeBtn" title="Select multiple lorebooks for batch import">
                    <i class="fa-solid fa-list-check"></i> <span>Select</span>
                </button>
                <button type="button" class="glass-btn olb-nsfw-btn" id="olbNsfwBtn" title="Toggle NSFW lorebooks">
                    <i class="fa-solid fa-shield"></i> <span>SFW</span>
                </button>
                <button type="button" class="glass-btn icon-only" id="olbRefreshBtn" title="Refresh">
                    <i class="fa-solid fa-rotate-right"></i>
                </button>
            </div>

            <div class="olb-batch-bar hidden" id="olbBatchBar">
                <div class="olb-batch-left">
                    <span class="olb-batch-count" id="olbBatchCount">0 selected</span>
                    <button type="button" class="glass-btn olb-batch-sm-btn" id="olbBatchSelectAllBtn">
                        <i class="fa-solid fa-check-double"></i> Select All
                    </button>
                    <button type="button" class="glass-btn olb-batch-sm-btn" id="olbBatchClearBtn">
                        <i class="fa-solid fa-xmark"></i> Clear
                    </button>
                </div>
                <div class="olb-batch-progress hidden" id="olbBatchProgress"></div>
                <div class="olb-batch-right">
                    <button type="button" class="glass-btn primary" id="olbBatchImportBtn" disabled>
                        <i class="fa-solid fa-download"></i> Import Selected (0)
                    </button>
                </div>
            </div>

            <div class="olb-body" id="olbBody">
                <div class="olb-multi-status hidden" id="olbMultiStatus"></div>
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
                        <button type="button" class="glass-btn" id="olbImportLinkBtn" title="Import to SillyTavern and link to local character(s)">
                            <i class="fa-solid fa-link"></i> Import &amp; Link...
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
        if (pid && (pid === 'all' || LOREBOOK_ADAPTERS[pid]) && pid !== state.providerId) {
            switchProvider(pid);
        }
    });

    // Multi-site dedupe toggle
    document.getElementById('olbDedupeBtn')?.addEventListener('click', () => {
        state.dedupe = !state.dedupe;
        syncDedupeBtn();
        if (state.providerId === 'all') {
            rebuildMultiLorebookGrid();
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
        if (state.providerId === 'all' && state.multiResults.size > 0) {
            rebuildMultiLorebookGrid();
        } else {
            loadPage(1, false);
        }
    });

    // Multi-select mode toggle & batch actions
    document.getElementById('olbSelectModeBtn')?.addEventListener('click', () => {
        if (state.batchImporting) return;
        state.selectMode = !state.selectMode;
        if (!state.selectMode) state.selectedKeys.clear();
        syncSelectModeUI();
        renderGrid();
    });
    document.getElementById('olbBatchSelectAllBtn')?.addEventListener('click', () => {
        if (state.batchImporting) return;
        state.items.forEach((item, idx) => state.selectedKeys.add(getItemKey(item, idx)));
        syncSelectModeUI();
        renderGrid();
    });
    document.getElementById('olbBatchClearBtn')?.addEventListener('click', () => {
        if (state.batchImporting) return;
        state.selectedKeys.clear();
        syncSelectModeUI();
        renderGrid();
    });
    document.getElementById('olbBatchImportBtn')?.addEventListener('click', handleBatchImport);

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
        const checkWrap = e.target.closest('.olb-card-check');
        if (checkWrap) {
            e.stopPropagation();
            if (state.batchImporting) return;
            const idx = Number(checkWrap.dataset.idx);
            const item = state.items[idx];
            if (item) toggleCardSelection(item, idx);
            return;
        }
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
            if (!item) return;
            if (state.selectMode) {
                if (!state.batchImporting) toggleCardSelection(item, idx);
            } else {
                openDetailView(item);
            }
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
    document.getElementById('olbImportLinkBtn')?.addEventListener('click', () => {
        if (!state.selectedBook) return;
        const nameInput = document.getElementById('olbImportNameInput');
        const targetName = (nameInput?.value || state.selectedBook.name || '').trim() || state.selectedBook.name;
        openLinkCharModal(targetName, state.selectedBook);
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

function syncSelectModeUI() {
    const btn = document.getElementById('olbSelectModeBtn');
    const bar = document.getElementById('olbBatchBar');
    const countEl = document.getElementById('olbBatchCount');
    const importBtn = document.getElementById('olbBatchImportBtn');
    const grid = document.getElementById('olbGrid');
    const inDetail = !document.getElementById('olbDetail')?.classList.contains('hidden');

    if (btn) {
        btn.classList.toggle('active', state.selectMode);
        btn.innerHTML = state.selectMode
            ? '<i class="fa-solid fa-xmark"></i> <span>Done</span>'
            : '<i class="fa-solid fa-list-check"></i> <span>Select</span>';
    }
    if (grid) grid.classList.toggle('select-mode', state.selectMode);
    if (bar) bar.classList.toggle('hidden', !state.selectMode || inDetail);

    const n = state.selectedKeys.size;
    if (countEl) countEl.textContent = `${n} selected`;
    if (importBtn && !state.batchImporting) {
        importBtn.disabled = n === 0;
        importBtn.innerHTML = `<i class="fa-solid fa-download"></i> Import Selected (${n})`;
    }
}

function toggleCardSelection(item, idx) {
    const key = getItemKey(item, idx);
    if (state.selectedKeys.has(key)) state.selectedKeys.delete(key);
    else state.selectedKeys.add(key);

    const card = document.querySelector(`#olbGrid .olb-card[data-idx="${idx}"]`);
    if (card) {
        const sel = state.selectedKeys.has(key);
        card.classList.toggle('selected', sel);
        const cb = card.querySelector('.olb-card-checkbox');
        if (cb) cb.checked = sel;
    }
    syncSelectModeUI();
}

function syncDedupeBtn() {
    const btn = document.getElementById('olbDedupeBtn');
    if (!btn) return;
    btn.classList.toggle('hidden', state.providerId !== 'all');
    btn.classList.toggle('active', state.dedupe);
    btn.innerHTML = state.dedupe
        ? '<i class="fa-solid fa-clone"></i> <span>Dedupe On</span>'
        : '<i class="fa-solid fa-clone"></i> <span>Dedupe Off</span>';
}

function buildLorebookQueueDescriptor(adapterId, item) {
    return {
        providerId: adapterId,
        item: {
            id: item.id,
            number: item.number,
            fullPath: item.fullPath,
            name: item.name,
            creator: item.creator,
            description: item.description,
            url: item.url,
        },
    };
}

async function runPersistedLorebookImport(descriptor) {
    const adapter = LOREBOOK_ADAPTERS[descriptor?.providerId];
    if (!adapter || !descriptor?.item) {
        return { ok: false, error: 'Lorebook provider unavailable' };
    }
    const book = await adapter.fetchDetail(descriptor.item);
    if (!book._entryCount && book._lockedNotice) {
        return { ok: false, error: book._lockedNotice };
    }
    const savedName = await importToSillyTavern(book.name, book);
    CoreAPI.showToast?.(`Imported lorebook "${savedName}" (${book._entryCount} entries)`, 'success');
    return { ok: true, savedName };
}

async function handleBatchImport() {
    const chosen = [];
    state.items.forEach((item, idx) => {
        const key = getItemKey(item, idx);
        if (state.selectedKeys.has(key)) chosen.push({ item, key });
    });
    if (!chosen.length) return;

    let queued = 0;
    for (const { item } of chosen) {
        const adapter = resolveItemAdapter(item);
        if (!adapter) continue;
        const descriptor = buildLorebookQueueDescriptor(adapter.id, item);
        const res = enqueueBackgroundImport({
            id: item.id,
            name: item.name,
            providerId: adapter.id,
            providerName: adapter.name,
            kind: 'lorebook',
            descriptor,
            run: async () => runPersistedLorebookImport(descriptor),
        }, { silentToast: true });
        if (res.queued) queued++;
    }

    state.selectedKeys.clear();
    state.selectMode = false;
    syncSelectModeUI();
    renderGrid();

    if (queued > 0) {
        CoreAPI.showToast?.(`Queued ${queued} lorebook${queued === 1 ? '' : 's'} in background — keep browsing while they import`, 'info', 4000);
    }
}

function renderMultiStatusStrip() {
    const strip = document.getElementById('olbMultiStatus');
    if (!strip) return;
    if (state.providerId !== 'all') {
        strip.classList.add('hidden');
        strip.innerHTML = '';
        return;
    }
    strip.classList.remove('hidden');
    strip.innerHTML = Object.values(LOREBOOK_ADAPTERS).map(a => {
        const st = state.multiStatuses.get(a.id) || { status: 'idle', count: 0 };
        if (st.status === 'loading') {
            return `<span class="olb-multi-chip loading"><i class="fa-solid fa-spinner fa-spin"></i> ${esc(a.name)}</span>`;
        }
        if (st.status === 'error') {
            return `<span class="olb-multi-chip error" title="${esc(st.error || 'Error')}"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(a.name)}</span>`;
        }
        return `<span class="olb-multi-chip done"><i class="${a.icon}"></i> ${esc(a.name)} <strong>${st.count}</strong></span>`;
    }).join('');
}

function rebuildMultiLorebookGrid() {
    const groups = [...state.multiResults.values()];
    state.items = mergeMultiLorebookResults(groups, {
        sort: state.sort,
        dedupe: state.dedupe,
    });
    const status = document.getElementById('olbStatusBar');
    if (status) {
        const doneCount = [...state.multiStatuses.values()].filter(s => s.status === 'done').length;
        const totalSites = Object.keys(LOREBOOK_ADAPTERS).length;
        status.textContent = `All Sites (${doneCount}/${totalSites} catalogs) — ${state.items.length} lorebook${state.items.length === 1 ? '' : 's'}${state.dedupe ? ' (deduplicated)' : ''}`;
    }
    renderMultiStatusStrip();
    renderGrid();
    syncSelectModeUI();
}

function switchProvider(providerId, { skipLoad = false } = {}) {
    const isAll = providerId === 'all';
    const adapter = isAll ? null : (LOREBOOK_ADAPTERS[providerId] || LOREBOOK_ADAPTERS.chub);
    state.providerId = isAll ? 'all' : adapter.id;
    const sorts = isAll ? MULTI_LOREBOOK_SORTS : adapter.sorts;
    state.sort = sorts[0].value;
    state.nsfw = getDefaultNsfw(state.providerId);
    state.page = 1;
    state.items = [];
    state.multiResults.clear();
    state.multiStatuses.clear();
    state.selectedKeys.clear();

    for (const pill of document.querySelectorAll('#olbProviderPills .olb-provider-pill')) {
        pill.classList.toggle('active', pill.dataset.provider === state.providerId);
    }

    const sortSel = document.getElementById('olbSortSelect');
    if (sortSel) {
        sortSel.innerHTML = sorts.map(s => `<option value="${esc(s.value)}">${esc(s.label)}</option>`).join('');
        sortSel.value = state.sort;
    }

    const searchInput = document.getElementById('olbSearchInput');
    if (searchInput) {
        searchInput.placeholder = isAll
            ? 'Search lorebooks across ChubAI, Wyvern, Botbooru, CharaVault & Saucepan...'
            : `Search ${adapter.name} lorebooks by name, keyword, or tag...`;
    }

    syncNsfwBtn();
    syncDedupeBtn();
    renderMultiStatusStrip();
    syncSelectModeUI();
    closeDetailView();
    if (!skipLoad) loadPage(1, false);
}

async function loadAllSitesPage(gen) {
    const grid = document.getElementById('olbGrid');
    const loadMoreWrap = document.getElementById('olbLoadMoreWrap');
    loadMoreWrap?.classList.add('hidden');
    state.hasMore = false;
    state.total = null;
    state.multiResults.clear();
    state.multiStatuses.clear();
    state.selectedKeys.clear();
    state.items = [];

    const adapters = Object.values(LOREBOOK_ADAPTERS);
    for (const a of adapters) {
        state.multiStatuses.set(a.id, { status: 'loading', count: 0 });
    }
    renderMultiStatusStrip();
    if (grid) {
        grid.innerHTML = `<div class="olb-loading"><i class="fa-solid fa-spinner fa-spin"></i> Searching lorebooks across all ${adapters.length} sites...</div>`;
    }

    const withTimeout = (promise, ms, label) => Promise.race([
        promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out`)), ms)),
    ]);

    try {
        await Promise.allSettled(adapters.map(async (adapter) => {
            try {
                const res = await withTimeout(
                    adapter.search({
                        query: state.query,
                        sort: adapter.sorts[0].value,
                        page: 1,
                        nsfw: state.nsfw,
                    }),
                    MULTI_LOREBOOK_TIMEOUT_MS,
                    adapter.name,
                );
                if (gen !== state.gen) return;
                const list = Array.isArray(res?.items) ? res.items : [];
                state.multiResults.set(adapter.id, {
                    providerId: adapter.id,
                    providerName: adapter.name,
                    items: list,
                });
                state.multiStatuses.set(adapter.id, { status: 'done', count: list.length });
            } catch (err) {
                if (gen !== state.gen) return;
                state.multiStatuses.set(adapter.id, {
                    status: 'error',
                    count: 0,
                    error: err?.message || String(err),
                });
            }
            if (gen === state.gen) {
                rebuildMultiLorebookGrid();
            }
        }));
    } finally {
        if (gen === state.gen) {
            state.loading = false;
            rebuildMultiLorebookGrid();
        }
    }
}

async function loadPage(page, append) {
    if (state.providerId === 'all') {
        const gen = ++state.gen;
        state.loading = true;
        state.page = 1;
        return loadAllSitesPage(gen);
    }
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
        if (!append) state.selectedKeys.clear();
        state.items = append ? state.items.concat(res.items || []) : (res.items || []);

        if (status) {
            const countText = state.total != null
                ? `${state.items.length} of ${Number(state.total).toLocaleString()} lorebooks`
                : `${state.items.length} lorebook${state.items.length === 1 ? '' : 's'} loaded`;
            status.textContent = `${adapter.name} — ${countText}`;
        }

        renderGrid();
        syncSelectModeUI();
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
    grid.classList.toggle('select-mode', state.selectMode);
    if (!state.items.length) {
        grid.innerHTML = `<div class="olb-empty"><i class="fa-solid fa-book-open"></i><p>No lorebooks found matching your filters.</p></div>`;
        return;
    }

    grid.innerHTML = state.items.map((item, idx) => {
        const key = getItemKey(item, idx);
        const isSelected = state.selectedKeys.has(key);
        const showProviderBadge = state.providerId === 'all' && item.providerName;
        const stats = [];
        if (item.entryCount != null) stats.push(`<span><i class="fa-solid fa-list"></i> ${item.entryCount} entries</span>`);
        if (item.tokenCount != null) stats.push(`<span><i class="fa-solid fa-coins"></i> ${Number(item.tokenCount).toLocaleString()} tok</span>`);
        if (item.stars) stats.push(`<span><i class="fa-solid fa-star"></i> ${Number(item.stars).toLocaleString()}</span>`);
        const tagsHtml = (item.tags || []).slice(0, 5).map(t =>
            `<span class="olb-tag-chip" data-tag="${esc(t)}" title="Search lorebooks for ${esc(t)}">${esc(t)}</span>`
        ).join('');
        const alsoOnHtml = item.alsoOn?.length
            ? `<div class="olb-also-on"><span>Also on:</span> ${item.alsoOn.map(a => `<span class="olb-also-pill">${esc(a.providerName)}</span>`).join('')}</div>`
            : '';

        return `
            <div class="olb-card${isSelected ? ' selected' : ''}" data-idx="${idx}">
                <div class="olb-card-top">
                    <label class="olb-card-check" data-idx="${idx}" title="Select lorebook">
                        <input type="checkbox" class="olb-card-checkbox" ${isSelected ? 'checked' : ''} tabindex="-1">
                    </label>
                    ${item.avatarUrl
                        ? `<img class="olb-card-thumb" src="${esc(item.avatarUrl)}" alt="" loading="lazy" onerror="this.style.display='none'">`
                        : `<div class="olb-card-icon"><i class="fa-solid fa-book-atlas"></i></div>`}
                    <div class="olb-card-head">
                        <div class="olb-card-name" title="${esc(item.name)}">${esc(item.name)}</div>
                        ${item.creator ? `<div class="olb-card-creator">by ${esc(item.creator)}</div>` : ''}
                    </div>
                    ${showProviderBadge ? `<span class="olb-provider-badge">${esc(item.providerName)}</span>` : ''}
                    ${item.nsfw ? '<span class="olb-nsfw-pill">NSFW</span>' : ''}
                    ${item.locked ? '<span class="olb-lock-pill" title="Protected chapters"><i class="fa-solid fa-lock"></i></span>' : ''}
                </div>
                ${item.description ? `<div class="olb-card-desc">${esc(item.description.slice(0, 200))}</div>` : ''}
                ${alsoOnHtml}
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
    const adapter = resolveItemAdapter(item);
    if (!adapter) return;
    const descriptor = buildLorebookQueueDescriptor(adapter.id, item);
    const res = enqueueBackgroundImport({
        id: item.id,
        name: item.name,
        providerId: adapter.id,
        providerName: adapter.name,
        kind: 'lorebook',
        descriptor,
        run: async () => {
            const out = await runPersistedLorebookImport(descriptor);
            if (out.ok && btn && btn.isConnected) {
                btn.innerHTML = '<i class="fa-solid fa-check"></i>';
                btn.disabled = false;
            }
            return out;
        },
    });
    if (res.queued && btn) {
        btn.disabled = true;
        btn.innerHTML = '<i class="fa-solid fa-clock"></i> Queued';
    }
}

async function openDetailView(item) {
    const adapter = resolveItemAdapter(item);
    if (!adapter) return;
    state.selectedItem = item;
    state.selectedBook = null;
    state.entryFilter = '';

    document.getElementById('olbToolbar')?.classList.add('hidden');
    document.getElementById('olbBatchBar')?.classList.add('hidden');
    document.getElementById('olbBody')?.classList.add('hidden');
    document.getElementById('olbDetail')?.classList.remove('hidden');

    const openLink = document.getElementById('olbOpenSiteBtn');
    if (openLink) openLink.href = item.url || '#';
    const dlBtn = document.getElementById('olbDownloadJsonBtn');
    const impBtn = document.getElementById('olbImportStBtn');
    const linkBtn = document.getElementById('olbImportLinkBtn');
    if (dlBtn) dlBtn.disabled = true;
    if (impBtn) impBtn.disabled = true;
    if (linkBtn) linkBtn.disabled = true;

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
        if (linkBtn) linkBtn.disabled = !canExport;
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
    syncSelectModeUI();
}

// ========================================
// IMPORT & LINK TO CHARACTER MODAL (#olbLinkCharModal)
// ========================================

const linkModalState = {
    worldName: '',
    book: null,
    mode: 'primary', // 'primary' | 'additional'
    query: '',
    selectedAvatars: new Set(),
    linking: false,
};

function ensureLinkCharModal() {
    ensureCssLoaded();
    let modal = document.getElementById('olbLinkCharModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'olbLinkCharModal';
    modal.className = 'modal-overlay hidden';
    modal.innerHTML = `
        <div class="modal-glass olb-submodal-shell olb-link-modal-shell">
            <div class="olb-header">
                <div class="olb-title-row">
                    <h3><i class="fa-solid fa-link"></i> Import &amp; Link Lorebook</h3>
                </div>
                <button type="button" class="modal-close-btn" id="olbLinkCharCloseBtn" title="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="olb-submodal-body">
                <div class="olb-link-book-summary" id="olbLinkBookSummary"></div>
                <div class="olb-link-mode-row" role="radiogroup" aria-label="Link type">
                    <label class="olb-link-mode-opt active" data-link-mode="primary">
                        <input type="radio" name="olbLinkMode" value="primary" checked>
                        <span><strong>Primary Lorebook</strong><small>Sets character's primary World Info (<code>extensions.world</code>)</small></span>
                    </label>
                    <label class="olb-link-mode-opt" data-link-mode="additional" id="olbLinkModeAdditionalOpt">
                        <input type="radio" name="olbLinkMode" value="additional">
                        <span><strong>Additional Lorebook</strong><small>Appends to character's auxiliary <code>world_info</code> lorebooks</small></span>
                    </label>
                </div>
                <div class="olb-link-search-row">
                    <div class="olb-search-wrap">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <input type="search" id="olbLinkCharSearch" class="cl-input" placeholder="Search local characters..." autocomplete="off">
                    </div>
                    <span class="olb-link-selected-badge" id="olbLinkSelectedCount">0 selected</span>
                </div>
                <div class="olb-link-char-list" id="olbLinkCharList"></div>
            </div>
            <div class="olb-submodal-footer">
                <button type="button" class="glass-btn" id="olbLinkCharCancelBtn">Cancel</button>
                <button type="button" class="glass-btn primary" id="olbLinkCharApplyBtn" disabled>
                    <i class="fa-solid fa-link"></i> Import &amp; Link (0)
                </button>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    let downOnBackdrop = false;
    modal.addEventListener('mousedown', (e) => { downOnBackdrop = (e.target === modal); });
    modal.addEventListener('click', (e) => {
        if (downOnBackdrop && e.target === modal) closeLinkCharModal();
        downOnBackdrop = false;
    });

    document.getElementById('olbLinkCharCloseBtn')?.addEventListener('click', closeLinkCharModal);
    document.getElementById('olbLinkCharCancelBtn')?.addEventListener('click', closeLinkCharModal);

    modal.querySelectorAll('input[name="olbLinkMode"]').forEach(radio => {
        radio.addEventListener('change', (e) => {
            linkModalState.mode = e.target.value === 'additional' ? 'additional' : 'primary';
            modal.querySelectorAll('.olb-link-mode-opt').forEach(opt => {
                opt.classList.toggle('active', opt.dataset.linkMode === linkModalState.mode);
            });
            updateLinkCharFooter();
        });
    });

    document.getElementById('olbLinkCharSearch')?.addEventListener('input', (e) => {
        linkModalState.query = (e.target.value || '').trim().toLowerCase();
        renderLinkCharList();
    });

    document.getElementById('olbLinkCharList')?.addEventListener('click', (e) => {
        const row = e.target.closest('.olb-link-char-row');
        if (!row) return;
        const avatar = row.dataset.avatar;
        if (!avatar) return;
        if (linkModalState.selectedAvatars.has(avatar)) linkModalState.selectedAvatars.delete(avatar);
        else linkModalState.selectedAvatars.add(avatar);
        const sel = linkModalState.selectedAvatars.has(avatar);
        row.classList.toggle('selected', sel);
        const cb = row.querySelector('input[type="checkbox"]');
        if (cb) cb.checked = sel;
        updateLinkCharFooter();
    });

    document.getElementById('olbLinkCharApplyBtn')?.addEventListener('click', applyImportAndLink);

    window.registerOverlay?.({
        id: 'olbLinkCharModal',
        tier: 3,
        close: () => closeLinkCharModal(),
        visible: (el) => !el.classList.contains('hidden'),
    });

    return modal;
}

function openLinkCharModal(worldName, book) {
    const modal = ensureLinkCharModal();
    linkModalState.worldName = sanitizeWorldBookName(worldName || book?.name);
    linkModalState.book = book;
    linkModalState.mode = 'primary';
    linkModalState.query = '';
    linkModalState.selectedAvatars.clear();
    linkModalState.linking = false;

    const summary = document.getElementById('olbLinkBookSummary');
    if (summary) {
        summary.innerHTML = `<i class="fa-solid fa-book-atlas"></i> Importing <strong>${esc(linkModalState.worldName)}</strong> (${book?._entryCount ?? Object.keys(book?.entries || {}).length} entries)`;
    }

    const searchInput = document.getElementById('olbLinkCharSearch');
    if (searchInput) searchInput.value = '';

    modal.querySelectorAll('input[name="olbLinkMode"]').forEach(r => { r.checked = r.value === 'primary'; });
    modal.querySelectorAll('.olb-link-mode-opt').forEach(opt => {
        opt.classList.toggle('active', opt.dataset.linkMode === 'primary');
    });

    const auxOpt = document.getElementById('olbLinkModeAdditionalOpt');
    const canAux = Boolean(CoreAPI.canEditCharLore?.() || getHostWorldInfoObj());
    if (auxOpt) {
        auxOpt.classList.toggle('disabled', !canAux);
        const radio = auxOpt.querySelector('input');
        if (radio) radio.disabled = !canAux;
        auxOpt.title = canAux
            ? 'Append to character auxiliary world_info lorebooks'
            : 'Open Character Library inside SillyTavern to link additional lorebooks';
    }

    renderLinkCharList();
    updateLinkCharFooter();
    modal.classList.remove('hidden');
    window.pushOverlayGuard?.();
    searchInput?.focus();
}

function closeLinkCharModal() {
    if (linkModalState.linking) return;
    document.getElementById('olbLinkCharModal')?.classList.add('hidden');
}

function getHostWorldInfoObj() {
    try {
        const host = window.parent && window.parent !== window ? window.parent : window;
        return host?.SillyTavern?.getContext?.()?.world_info || null;
    } catch {
        return null;
    }
}

function renderLinkCharList() {
    const listEl = document.getElementById('olbLinkCharList');
    if (!listEl) return;
    const all = (CoreAPI.getAllCharacters?.() || []).filter(c => c && c.avatar);
    const q = linkModalState.query;
    const filtered = (q
        ? all.filter(c =>
            String(c.name || '').toLowerCase().includes(q)
            || String(c.avatar || '').toLowerCase().includes(q)
            || String(c.data?.creator || '').toLowerCase().includes(q)
        )
        : all
    ).slice().sort((a, b) => String(a.name || a.avatar).localeCompare(String(b.name || b.avatar)));

    if (!filtered.length) {
        listEl.innerHTML = `<div class="olb-empty">${all.length ? 'No matching characters.' : 'No local characters found.'}</div>`;
        return;
    }

    listEl.innerHTML = filtered.slice(0, 400).map(c => {
        const sel = linkModalState.selectedAvatars.has(c.avatar);
        const thumb = CoreAPI.getCharacterAvatarStThumbUrl?.(c.avatar) || `/thumbnail?type=avatar&file=${encodeURIComponent(c.avatar)}`;
        const curWorld = c.data?.extensions?.world || '';
        return `
            <div class="olb-link-char-row${sel ? ' selected' : ''}" data-avatar="${esc(c.avatar)}">
                <input type="checkbox" ${sel ? 'checked' : ''} tabindex="-1">
                <img class="olb-link-char-avatar" src="${esc(thumb)}" alt="" loading="lazy" onerror="this.src='/img/ai4.png'">
                <div class="olb-link-char-info">
                    <div class="olb-link-char-name">${esc(c.name || c.avatar)}</div>
                    ${curWorld ? `<div class="olb-link-char-world"><i class="fa-solid fa-book"></i> Current: ${esc(curWorld)}</div>` : ''}
                </div>
            </div>
        `;
    }).join('');
}

function updateLinkCharFooter() {
    const n = linkModalState.selectedAvatars.size;
    const countEl = document.getElementById('olbLinkSelectedCount');
    const applyBtn = document.getElementById('olbLinkCharApplyBtn');
    if (countEl) countEl.textContent = `${n} selected`;
    if (applyBtn && !linkModalState.linking) {
        applyBtn.disabled = n === 0;
        const label = linkModalState.mode === 'additional' ? 'Import & Add Auxiliary' : 'Import & Link';
        applyBtn.innerHTML = `<i class="fa-solid fa-link"></i> ${label} (${n})`;
    }
}

async function linkCharacterPrimary(avatar, worldName) {
    if (typeof CoreAPI.applyCardFieldUpdates === 'function') {
        const ok = await CoreAPI.applyCardFieldUpdates(avatar, { 'extensions.world': worldName });
        if (ok) return true;
    }
    const payload = { avatar, data: { extensions: { world: worldName } } };
    if (typeof CoreAPI.apiRequest === 'function') {
        const resp = await CoreAPI.apiRequest('/characters/merge-attributes', 'POST', payload);
        return Boolean(resp?.ok);
    }
    const headers = { 'Content-Type': 'application/json' };
    const csrf = CoreAPI.getCSRFToken?.();
    if (csrf) headers['X-CSRF-Token'] = csrf;
    const resp = await fetch('/api/characters/merge-attributes', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
    });
    return Boolean(resp?.ok);
}

async function linkCharacterAdditional(avatar, worldName) {
    if (CoreAPI.canEditCharLore?.() && typeof CoreAPI.getCharAdditionalLorebooks === 'function' && typeof CoreAPI.setCharAdditionalLorebooks === 'function') {
        const existing = await CoreAPI.getCharAdditionalLorebooks(avatar);
        if (existing.includes(worldName)) return true;
        return Boolean(await CoreAPI.setCharAdditionalLorebooks(avatar, [...existing, worldName]));
    }
    // Direct ST world_info.charLore fallback when host window is accessible
    try {
        const host = window.parent && window.parent !== window ? window.parent : window;
        const ctx = host?.SillyTavern?.getContext?.();
        const wi = ctx?.world_info;
        if (wi) {
            if (!Array.isArray(wi.charLore)) wi.charLore = [];
            const key = CoreAPI.charLoreKey?.(avatar) || String(avatar).replace(/\.[^.]+$/, '');
            let rec = wi.charLore.find(e => e?.name === key);
            if (!rec) {
                rec = { name: key, extraBooks: [] };
                wi.charLore.push(rec);
            }
            if (!Array.isArray(rec.extraBooks)) rec.extraBooks = [];
            if (!rec.extraBooks.includes(worldName)) rec.extraBooks.push(worldName);
            ctx?.saveSettingsDebounced?.();
            return true;
        }
    } catch { /* fall through */ }
    return false;
}

async function applyImportAndLink() {
    if (linkModalState.linking || !linkModalState.book || linkModalState.selectedAvatars.size === 0) return;
    linkModalState.linking = true;
    const applyBtn = document.getElementById('olbLinkCharApplyBtn');
    const cancelBtn = document.getElementById('olbLinkCharCancelBtn');
    if (applyBtn) {
        applyBtn.disabled = true;
        applyBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importing &amp; Linking...';
    }
    if (cancelBtn) cancelBtn.disabled = true;

    try {
        const savedName = await importToSillyTavern(linkModalState.worldName, linkModalState.book);
        const avatars = Array.from(linkModalState.selectedAvatars);
        let linked = 0;
        for (const avatar of avatars) {
            try {
                const ok = linkModalState.mode === 'additional'
                    ? await linkCharacterAdditional(avatar, savedName)
                    : await linkCharacterPrimary(avatar, savedName);
                if (ok) linked++;
            } catch (err) {
                console.warn('[OnlineLorebooks] Link failed for', avatar, err);
            }
        }
        const modeText = linkModalState.mode === 'additional' ? 'additional lorebook' : 'primary lorebook';
        CoreAPI.showToast?.(
            `Imported "${savedName}" and linked to ${linked}/${avatars.length} character${avatars.length === 1 ? '' : 's'} as ${modeText}`,
            linked > 0 ? 'success' : 'warning',
            5000,
        );
        linkModalState.linking = false;
        closeLinkCharModal();
    } catch (err) {
        CoreAPI.showToast?.(`Import & link failed: ${err.message}`, 'error');
        linkModalState.linking = false;
        updateLinkCharFooter();
    } finally {
        if (cancelBtn) cancelBtn.disabled = false;
    }
}

// ========================================
// LOREBOOK UPDATE DIFF MODAL (#olbUpdateModal)
// ========================================

const updateModalState = {
    worldName: '',
    localData: null,
    onApplied: null,
    result: null,
    applying: false,
    gen: 0,
};

function snippetText(text, max = 220) {
    const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!clean) return '(empty)';
    return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function ensureUpdateModal() {
    ensureCssLoaded();
    let modal = document.getElementById('olbUpdateModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'olbUpdateModal';
    modal.className = 'modal-overlay hidden';
    modal.innerHTML = `
        <div class="modal-glass olb-submodal-shell olb-update-modal-shell">
            <div class="olb-header">
                <div class="olb-title-row">
                    <h3><i class="fa-solid fa-cloud-arrow-down"></i> <span id="olbUpdateTitle">Check Online Update</span></h3>
                </div>
                <button type="button" class="modal-close-btn" id="olbUpdateCloseBtn" title="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="olb-submodal-body" id="olbUpdateBody"></div>
            <div class="olb-submodal-footer hidden" id="olbUpdateFooter">
                <span class="olb-update-footer-note" id="olbUpdateFooterNote"></span>
                <div class="olb-update-footer-actions">
                    <button type="button" class="glass-btn" id="olbUpdateCancelBtn">Cancel</button>
                    <button type="button" class="glass-btn primary" id="olbUpdateApplyBtn">
                        <i class="fa-solid fa-check"></i> Apply Selected Updates
                    </button>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(modal);

    let downOnBackdrop = false;
    modal.addEventListener('mousedown', (e) => { downOnBackdrop = (e.target === modal); });
    modal.addEventListener('click', (e) => {
        if (downOnBackdrop && e.target === modal) closeLorebookUpdateModal();
        downOnBackdrop = false;
    });

    document.getElementById('olbUpdateCloseBtn')?.addEventListener('click', closeLorebookUpdateModal);
    document.getElementById('olbUpdateCancelBtn')?.addEventListener('click', closeLorebookUpdateModal);
    document.getElementById('olbUpdateApplyBtn')?.addEventListener('click', applySelectedLorebookUpdates);

    document.getElementById('olbUpdateBody')?.addEventListener('change', (e) => {
        if (e.target.classList.contains('olb-diff-cb')) {
            syncUpdateApplyCount();
        }
    });

    window.registerOverlay?.({
        id: 'olbUpdateModal',
        tier: 3,
        close: () => closeLorebookUpdateModal(),
        visible: (el) => !el.classList.contains('hidden'),
    });

    return modal;
}

function closeLorebookUpdateModal() {
    if (updateModalState.applying) return;
    updateModalState.gen++;
    document.getElementById('olbUpdateModal')?.classList.add('hidden');
}

function syncUpdateApplyCount() {
    const body = document.getElementById('olbUpdateBody');
    const applyBtn = document.getElementById('olbUpdateApplyBtn');
    const noteEl = document.getElementById('olbUpdateFooterNote');
    if (!body || !applyBtn) return;
    const checked = body.querySelectorAll('.olb-diff-cb:checked');
    let addN = 0, modN = 0, remN = 0;
    checked.forEach(cb => {
        if (cb.dataset.kind === 'added') addN++;
        else if (cb.dataset.kind === 'modified') modN++;
        else if (cb.dataset.kind === 'removed') remN++;
    });
    const total = addN + modN + remN;
    applyBtn.disabled = total === 0;
    applyBtn.innerHTML = `<i class="fa-solid fa-check"></i> Apply Selected Updates (${total})`;
    if (noteEl) {
        const parts = [];
        if (addN) parts.push(`+${addN} added`);
        if (modN) parts.push(`~${modN} modified`);
        if (remN) parts.push(`-${remN} removed`);
        noteEl.textContent = parts.length ? parts.join(' · ') : 'Select at least one change to apply';
    }
}

function renderLorebookDiffModal(result) {
    const body = document.getElementById('olbUpdateBody');
    const footer = document.getElementById('olbUpdateFooter');
    if (!body) return;

    const { source, diff, remoteBook } = result;
    const provider = LOREBOOK_ADAPTERS[source.provider]?.name || source.provider;
    const sourceBar = `
        <div class="olb-update-source-bar">
            <span class="olb-badge"><i class="${LOREBOOK_ADAPTERS[source.provider]?.icon || 'fa-solid fa-globe'}"></i> ${esc(provider)}</span>
            ${source.url ? `<a class="olb-update-ext-link" href="${esc(source.url)}" target="_blank" rel="noopener noreferrer"><i class="fa-solid fa-arrow-up-right-from-square"></i> View Online</a>` : ''}
            ${source.updatedAt ? `<span class="olb-update-ts">Last updated: ${esc(new Date(source.updatedAt).toLocaleString())}</span>` : ''}
        </div>
    `;

    if (remoteBook?._entryCount === 0 && remoteBook?._lockedNotice) {
        body.innerHTML = `
            ${sourceBar}
            <div class="olb-notice"><i class="fa-solid fa-lock"></i> ${esc(remoteBook._lockedNotice)}</div>
        `;
        footer?.classList.add('hidden');
        return;
    }

    if (!diff.hasChanges) {
        body.innerHTML = `
            ${sourceBar}
            <div class="olb-empty">
                <i class="fa-solid fa-circle-check" style="font-size: 2rem; color: #4ade80;"></i>
                <p><strong>Up to date!</strong> All ${diff.unchangedCount} entr${diff.unchangedCount === 1 ? 'y matches' : 'ies match'} the remote lorebook.</p>
            </div>
        `;
        footer?.classList.add('hidden');
        return;
    }

    const summaryPills = `
        <div class="olb-diff-summary">
            <span class="olb-diff-pill added"><i class="fa-solid fa-plus"></i> ${diff.added.length} Added</span>
            <span class="olb-diff-pill modified"><i class="fa-solid fa-pen"></i> ${diff.modified.length} Modified</span>
            <span class="olb-diff-pill removed"><i class="fa-solid fa-minus"></i> ${diff.removed.length} Removed</span>
            <span class="olb-diff-pill unchanged"><i class="fa-solid fa-equals"></i> ${diff.unchangedCount} Unchanged</span>
        </div>
    `;

    const addedHtml = diff.added.length ? `
        <div class="olb-diff-section">
            <div class="olb-diff-section-head added">
                <span><i class="fa-solid fa-plus"></i> Added Entries (${diff.added.length})</span>
                <span class="olb-diff-hint">Checked by default</span>
            </div>
            ${diff.added.map((e, i) => `
                <label class="olb-diff-row added">
                    <input type="checkbox" class="olb-diff-cb" data-kind="added" data-idx="${i}" checked>
                    <div class="olb-diff-row-body">
                        <div class="olb-diff-row-title">${esc(e.comment || 'Untitled Entry')}</div>
                        ${e.key?.length ? `<div class="olb-diff-keys">${e.key.map(k => `<span class="olb-key-pill">${esc(k)}</span>`).join('')}</div>` : ''}
                        <div class="olb-diff-snippet">${esc(snippetText(e.content))}</div>
                    </div>
                </label>
            `).join('')}
        </div>
    ` : '';

    const modifiedHtml = diff.modified.length ? `
        <div class="olb-diff-section">
            <div class="olb-diff-section-head modified">
                <span><i class="fa-solid fa-pen"></i> Modified Entries (${diff.modified.length})</span>
                <span class="olb-diff-hint">Checked by default</span>
            </div>
            ${diff.modified.map((m, i) => `
                <label class="olb-diff-row modified">
                    <input type="checkbox" class="olb-diff-cb" data-kind="modified" data-idx="${i}" checked>
                    <div class="olb-diff-row-body">
                        <div class="olb-diff-row-title">
                            <span>${esc(m.remote.comment || m.local.comment || 'Untitled Entry')}</span>
                            <span class="olb-diff-fields">${m.changedFields.map(f => `<span class="olb-badge">${esc(f)}</span>`).join('')}</span>
                        </div>
                        <div class="olb-diff-compare">
                            <div class="olb-diff-pane old">
                                <div class="olb-diff-pane-label">Local (current)</div>
                                ${m.changedFields.includes('key') ? `<div class="olb-diff-keys">${toKeyArray(m.local.key).map(k => `<span class="olb-key-pill secondary">${esc(k)}</span>`).join('')}</div>` : ''}
                                <div class="olb-diff-snippet">${esc(snippetText(m.local.content, 240))}</div>
                            </div>
                            <div class="olb-diff-pane new">
                                <div class="olb-diff-pane-label">Remote (new)</div>
                                ${m.changedFields.includes('key') ? `<div class="olb-diff-keys">${toKeyArray(m.remote.key).map(k => `<span class="olb-key-pill">${esc(k)}</span>`).join('')}</div>` : ''}
                                <div class="olb-diff-snippet">${esc(snippetText(m.remote.content, 240))}</div>
                            </div>
                        </div>
                    </div>
                </label>
            `).join('')}
        </div>
    ` : '';

    const removedHtml = diff.removed.length ? `
        <div class="olb-diff-section">
            <div class="olb-diff-section-head removed">
                <span><i class="fa-solid fa-minus"></i> Removed in Remote (${diff.removed.length})</span>
                <span class="olb-diff-hint">Unchecked by default to preserve local custom entries</span>
            </div>
            ${diff.removed.map((e, i) => `
                <label class="olb-diff-row removed">
                    <input type="checkbox" class="olb-diff-cb" data-kind="removed" data-idx="${i}">
                    <div class="olb-diff-row-body">
                        <div class="olb-diff-row-title">${esc(e.comment || 'Untitled Entry')}</div>
                        ${toKeyArray(e.key).length ? `<div class="olb-diff-keys">${toKeyArray(e.key).map(k => `<span class="olb-key-pill secondary">${esc(k)}</span>`).join('')}</div>` : ''}
                        <div class="olb-diff-snippet">${esc(snippetText(e.content))}</div>
                    </div>
                </label>
            `).join('')}
        </div>
    ` : '';

    body.innerHTML = sourceBar + summaryPills + addedHtml + modifiedHtml + removedHtml;
    footer?.classList.remove('hidden');
    syncUpdateApplyCount();
}

function findEntryKeyInMap(entriesMap, targetEntry) {
    if (!entriesMap || !targetEntry) return null;
    if (targetEntry.uid != null && Object.prototype.hasOwnProperty.call(entriesMap, String(targetEntry.uid))) {
        const candidate = entriesMap[String(targetEntry.uid)];
        if (candidate && candidate.comment === targetEntry.comment && candidate.content === targetEntry.content) {
            return String(targetEntry.uid);
        }
    }
    const targetComment = normalizeEntryComment(targetEntry);
    const targetKeys = primaryKeySignature(targetEntry);
    for (const [k, e] of Object.entries(entriesMap)) {
        if (!e || typeof e !== 'object') continue;
        if (targetEntry.uid != null && e.uid === targetEntry.uid) return k;
        if (e.comment === targetEntry.comment && e.content === targetEntry.content) return k;
    }
    for (const [k, e] of Object.entries(entriesMap)) {
        if (!e || typeof e !== 'object') continue;
        if (targetComment && normalizeEntryComment(e) === targetComment) return k;
        if (targetKeys && primaryKeySignature(e) === targetKeys) return k;
    }
    return null;
}

async function applySelectedLorebookUpdates() {
    if (updateModalState.applying || !updateModalState.result || !updateModalState.localData) return;
    const body = document.getElementById('olbUpdateBody');
    const applyBtn = document.getElementById('olbUpdateApplyBtn');
    const cancelBtn = document.getElementById('olbUpdateCancelBtn');
    if (!body) return;

    const { worldName, localData, onApplied, result } = updateModalState;
    const { diff, source } = result;

    const checkedAdded = [];
    const checkedModified = [];
    const checkedRemoved = [];
    body.querySelectorAll('.olb-diff-cb:checked').forEach(cb => {
        const idx = Number(cb.dataset.idx);
        if (cb.dataset.kind === 'added' && diff.added[idx]) checkedAdded.push(diff.added[idx]);
        else if (cb.dataset.kind === 'modified' && diff.modified[idx]) checkedModified.push(diff.modified[idx]);
        else if (cb.dataset.kind === 'removed' && diff.removed[idx]) checkedRemoved.push(diff.removed[idx]);
    });
    if (!checkedAdded.length && !checkedModified.length && !checkedRemoved.length) return;

    updateModalState.applying = true;
    if (applyBtn) {
        applyBtn.disabled = true;
        applyBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Saving...';
    }
    if (cancelBtn) cancelBtn.disabled = true;

    try {
        const merged = JSON.parse(JSON.stringify(localData));
        if (!merged.entries || typeof merged.entries !== 'object' || Array.isArray(merged.entries)) {
            const rebuilt = {};
            extractEntriesArray(localData).forEach((e, i) => { rebuilt[String(e.uid ?? i)] = e; });
            merged.entries = rebuilt;
        }

        const existingNums = Object.keys(merged.entries).map(Number).filter(n => Number.isFinite(n));
        let nextUid = existingNums.length ? Math.max(...existingNums) + 1 : 0;

        for (const m of checkedModified) {
            const key = findEntryKeyInMap(merged.entries, m.local);
            if (key !== null) {
                const existing = merged.entries[key];
                const keepUid = Number.isFinite(Number(existing.uid)) ? Number(existing.uid) : Number(key);
                merged.entries[key] = {
                    ...existing,
                    ...m.remote,
                    uid: Number.isFinite(keepUid) ? keepUid : existing.uid,
                    displayIndex: existing.displayIndex ?? keepUid,
                };
            } else {
                const uid = nextUid++;
                merged.entries[String(uid)] = { ...m.remote, uid, displayIndex: uid };
            }
        }

        for (const entry of checkedAdded) {
            const uid = nextUid++;
            merged.entries[String(uid)] = { ...entry, uid, displayIndex: uid };
        }

        for (const entry of checkedRemoved) {
            const key = findEntryKeyInMap(merged.entries, entry);
            if (key !== null) delete merged.entries[key];
        }

        merged.extensions = {
            ...(merged.extensions && typeof merged.extensions === 'object' ? merged.extensions : {}),
            character_library_source: {
                ...(merged.extensions?.character_library_source || source || {}),
                updatedAt: new Date().toISOString(),
            },
        };

        const saveFn = typeof window.saveWorldInfoData === 'function'
            ? window.saveWorldInfoData
            : CoreAPI.saveWorldInfoData;
        if (typeof saveFn !== 'function') {
            throw new Error('SillyTavern World Info save API is not available');
        }
        const ok = await saveFn(worldName, merged);
        if (!ok) throw new Error('SillyTavern failed to save updated World Info');

        try {
            const host = window.parent && window.parent !== window ? window.parent : window;
            await host.SillyTavern?.getContext?.()?.updateWorldInfoList?.();
        } catch { /* non-fatal */ }

        const parts = [];
        if (checkedAdded.length) parts.push(`+${checkedAdded.length} added`);
        if (checkedModified.length) parts.push(`~${checkedModified.length} modified`);
        if (checkedRemoved.length) parts.push(`-${checkedRemoved.length} removed`);
        CoreAPI.showToast?.(`Updated "${worldName}": ${parts.join(', ')}`, 'success', 5000);

        updateModalState.applying = false;
        closeLorebookUpdateModal();
        await onApplied?.(merged);
    } catch (err) {
        CoreAPI.showToast?.(`Failed to apply updates: ${err.message}`, 'error');
        updateModalState.applying = false;
        syncUpdateApplyCount();
    } finally {
        if (cancelBtn) cancelBtn.disabled = false;
    }
}

/**
 * Open the entry-by-entry online update diff modal for a locally tracked lorebook.
 * @param {string} worldName
 * @param {Object} localData
 * @param {Function} [onApplied]
 */
export async function openLorebookUpdateModal(worldName, localData, onApplied) {
    const modal = ensureUpdateModal();
    const gen = ++updateModalState.gen;
    updateModalState.worldName = worldName;
    updateModalState.localData = localData;
    updateModalState.onApplied = onApplied;
    updateModalState.result = null;
    updateModalState.applying = false;

    const titleEl = document.getElementById('olbUpdateTitle');
    if (titleEl) titleEl.textContent = `Online Update — ${worldName}`;
    const body = document.getElementById('olbUpdateBody');
    const footer = document.getElementById('olbUpdateFooter');
    footer?.classList.add('hidden');
    if (body) {
        const providerId = localData?.extensions?.character_library_source?.provider || '';
        const providerName = LOREBOOK_ADAPTERS[providerId]?.name || providerId || 'online source';
        body.innerHTML = `<div class="olb-loading"><i class="fa-solid fa-spinner fa-spin"></i> Checking ${esc(providerName)} for updates to "${esc(worldName)}"...</div>`;
    }

    modal.classList.remove('hidden');
    window.pushOverlayGuard?.();

    try {
        const result = await checkLorebookUpdate(worldName, localData);
        if (gen !== updateModalState.gen) return null;
        updateModalState.result = result;
        renderLorebookDiffModal(result);
        return result;
    } catch (err) {
        if (gen !== updateModalState.gen) return null;
        if (body) {
            body.innerHTML = `
                <div class="olb-error">
                    <i class="fa-solid fa-triangle-exclamation"></i>
                    <div>Could not check updates: ${esc(err.message || String(err))}</div>
                    <button type="button" class="glass-btn" id="olbUpdateRetryBtn"><i class="fa-solid fa-rotate-right"></i> Retry</button>
                </div>
            `;
            document.getElementById('olbUpdateRetryBtn')?.addEventListener('click', () => {
                openLorebookUpdateModal(worldName, localData, onApplied);
            });
        }
        return null;
    }
}

export function mountOnlineLorebooksInline(container, providerId = 'chub') {
    if (!container) return;
    const modal = ensureModal();
    const shell = document.getElementById('olbShell');
    if (shell) {
        shell.classList.add('olb-inline-mode');
        if (shell.parentElement !== container) {
            container.innerHTML = '';
            container.appendChild(shell);
        }
    }
    modal.classList.add('hidden');
    const target = (providerId === 'all' || LOREBOOK_ADAPTERS[providerId]) ? providerId : 'all';
    if (state.providerId !== target || state.items.length === 0) {
        switchProvider(target);
    }
}

export function unmountOnlineLorebooksInline() {
    const modal = document.getElementById('onlineLorebooksModal');
    const shell = document.getElementById('olbShell');
    if (shell && modal) {
        shell.classList.remove('olb-inline-mode');
        if (shell.parentElement !== modal) {
            modal.appendChild(shell);
        }
    }
}

export function openOnlineLorebooksModal(providerId = 'all', initialItem = null) {
    const modal = ensureModal();
    unmountOnlineLorebooksInline();
    modal.classList.remove('hidden');
    window.pushOverlayGuard?.();
    const target = (providerId === 'all' || LOREBOOK_ADAPTERS[providerId]) ? providerId : 'all';
    if (initialItem) {
        switchProvider(target, { skipLoad: false });
        openDetailView(initialItem);
    } else {
        switchProvider(target);
    }
}

export function closeOnlineLorebooksModal() {
    state.gen++;
    closeDetailView();
    document.getElementById('onlineLorebooksModal')?.classList.add('hidden');
}

// ========================================
// COMPANION LOREBOOK DISCOVERY & AUTO-LINKING
// ========================================

const COMPANION_LOREBOOK_PROVIDERS = new Set(['charavault', 'saucepan', 'wyvern', 'chub', 'aicharactercards']);

export function supportsCompanionLorebooks(providerId) {
    return COMPANION_LOREBOOK_PROVIDERS.has(String(providerId || ''));
}

/**
 * Discover standalone/companion lorebooks attached to an online character card.
 * @param {string} providerId
 * @param {{ key?: string, identifier?: string, name?: string, raw?: Object }} cardDesc
 * @returns {Promise<Array<{ providerId: string, id: string|number, name: string, url?: string, rawBook?: Object }>>}
 */
export async function discoverCompanionLorebooks(providerId, cardDesc) {
    if (!providerId || !cardDesc) return [];
    const books = [];
    const seen = new Set();
    const pushBook = (b) => {
        if (!b || b.id == null || b.id === '') return;
        const k = `${b.providerId}:${b.id}`;
        if (seen.has(k)) return;
        seen.add(k);
        books.push(b);
    };

    try {
        if (providerId === 'charavault') {
            const { fetchCvLinkedLorebooks } = await import('./charavault/charavault-api.js');
            const fullPath = cardDesc.identifier || cardDesc.key || cardDesc.raw?.fullPath;
            if (fullPath) {
                const res = await fetchCvLinkedLorebooks(fullPath);
                for (const lb of (res?.lorebooks || [])) {
                    pushBook({
                        providerId: 'charavault',
                        id: lb.id ?? lb.lorebook_id ?? lb.name,
                        name: lb.name || lb.title || `${cardDesc.name || 'Card'} Lorebook`,
                        url: lb.id ? `https://charavault.net/lorebooks/${encodeURIComponent(lb.id)}` : '',
                    });
                }
            }
        } else if (providerId === 'saucepan') {
            const { fetchSaucepanCompanionLorebooks } = await import('./saucepan/saucepan-api.js');
            const compId = cardDesc.identifier || cardDesc.key || cardDesc.raw?.id;
            if (compId) {
                const res = await fetchSaucepanCompanionLorebooks(compId);
                for (const lb of (res?.lorebooks || [])) {
                    if (lb.locked && (!Array.isArray(lb.chapters) || lb.chapters.length === 0)) continue;
                    pushBook({
                        providerId: 'saucepan',
                        id: lb.id,
                        name: lb.name || `${cardDesc.name || 'Companion'} Lorebook`,
                        url: lb.id ? `https://saucepan.ai/lorebook/${encodeURIComponent(lb.id)}` : '',
                        rawBook: Array.isArray(lb.chapters) && lb.chapters.length > 0 ? lb : null,
                    });
                }
            }
        } else if (providerId === 'wyvern') {
            let lorebooks = Array.isArray(cardDesc.raw?.lorebooks) ? cardDesc.raw.lorebooks : null;
            const charId = cardDesc.identifier || cardDesc.key || cardDesc.raw?.id;
            if ((!lorebooks || lorebooks.length === 0) && charId) {
                const { WYVERN_API_BASE, getWyvernHeaders } = await import('./wyvern/wyvern-api.js');
                const resp = await fetchWithProxy(`${WYVERN_API_BASE}/characters/${encodeURIComponent(charId)}`, {
                    method: 'GET',
                    headers: getWyvernHeaders(!!CoreAPI.getSetting?.('wyvernToken')),
                }).catch(() => null);
                if (resp?.ok) {
                    const data = await resp.json().catch(() => null);
                    lorebooks = Array.isArray(data?.lorebooks) ? data.lorebooks : (Array.isArray(data?.character?.lorebooks) ? data.character.lorebooks : []);
                }
            }
            for (const lb of (lorebooks || [])) {
                const lbId = lb?.id || lb?._id;
                if (!lbId) continue;
                pushBook({
                    providerId: 'wyvern',
                    id: lbId,
                    name: lb.name || `${cardDesc.name || 'Character'} Lorebook`,
                    url: `https://app.wyvern.chat/lorebooks/${encodeURIComponent(lbId)}`,
                    rawBook: Array.isArray(lb.entries) && lb.entries.length > 0 ? lb : null,
                });
            }
        } else if (providerId === 'aicharactercards') {
            let lbId = cardDesc.raw?.attachedLorebookId || cardDesc.raw?.attachedLorebook?.id || null;
            let lbName = cardDesc.raw?.attachedLorebook?.title || cardDesc.raw?.attachedLorebook?.name || '';
            const cardId = cardDesc.identifier || cardDesc.key || cardDesc.raw?.id;
            if (!lbId && cardId) {
                const { fetchAiccDetail } = await import('./aicharactercards/aicc-api.js');
                const det = await fetchAiccDetail(cardId).catch(() => null);
                lbId = det?.attachedLorebookId || det?.attachedLorebook?.id || null;
                lbName = det?.attachedLorebook?.title || det?.attachedLorebook?.name || lbName;
            }
            if (lbId) {
                pushBook({
                    providerId: 'aicharactercards',
                    id: lbId,
                    name: lbName || `${cardDesc.name || 'Card'} Lorebook`,
                    url: `https://aicharactercards.com/lorebooks/${encodeURIComponent(lbId)}`,
                });
            }
        } else if (providerId === 'chub') {
            let related = Array.isArray(cardDesc.raw?.related_lorebooks) ? cardDesc.raw.related_lorebooks : null;
            const fullPath = cardDesc.identifier || cardDesc.key || cardDesc.raw?.fullPath || cardDesc.raw?.full_path;
            if ((!related || related.length === 0) && fullPath) {
                const provider = CoreAPI.getProvider?.('chub');
                const meta = await provider?.fetchMetadata?.(fullPath).catch(() => null);
                related = Array.isArray(meta?.related_lorebooks) ? meta.related_lorebooks : [];
            }
            for (const entry of (related || [])) {
                const lbId = typeof entry === 'object' ? (entry.id || entry.fullPath || entry.full_path) : entry;
                if (lbId == null || lbId === '') continue;
                const lbName = (typeof entry === 'object' && entry.name)
                    ? entry.name
                    : `${cardDesc.name || 'Character'} Lorebook`;
                pushBook({
                    providerId: 'chub',
                    id: lbId,
                    name: lbName,
                    url: `https://chub.ai/lorebooks/${encodeURIComponent(lbId)}`,
                });
            }
        }
    } catch (err) {
        CoreAPI.debugLog?.('[OnlineLorebooks] discoverCompanionLorebooks error:', providerId, err?.message || err);
    }

    return books;
}

/**
 * Import a companion lorebook into SillyTavern World Info and link it to `targetAvatar`.
 * First companion lorebook sets primary `extensions.world`; subsequent ones attach as auxiliary lorebooks.
 * @param {{ bookSpec: Object, targetAvatar?: string, isPrimary?: boolean }} opts
 */
export async function importCompanionLorebookAndLink({ bookSpec, targetAvatar = '', isPrimary = true }) {
    if (!bookSpec?.providerId) return { ok: false, error: 'Missing companion lorebook descriptor' };
    const adapter = LOREBOOK_ADAPTERS[bookSpec.providerId];
    if (!adapter) return { ok: false, error: `Unsupported lorebook provider: ${bookSpec.providerId}` };

    let book;
    if (bookSpec.rawBook) {
        book = normalizeLorebookToSillyTavern(bookSpec.rawBook, {
            name: bookSpec.name,
            sourceProvider: bookSpec.providerId,
            sourceId: bookSpec.id,
            sourceUrl: bookSpec.url || '',
        });
    } else {
        book = await adapter.fetchDetail({
            id: bookSpec.id,
            name: bookSpec.name,
            url: bookSpec.url || '',
        });
    }

    if (!book._entryCount && book._lockedNotice) {
        return { ok: false, error: book._lockedNotice };
    }

    const savedName = await importToSillyTavern(book.name, book);
    let linked = false;
    if (targetAvatar) {
        linked = isPrimary
            ? await linkCharacterPrimary(targetAvatar, savedName)
            : await linkCharacterAdditional(targetAvatar, savedName);
        if (linked) {
            await CoreAPI.fetchAndAddCharacter?.(targetAvatar).catch(() => null);
        }
    }

    CoreAPI.showToast?.(
        linked
            ? `Imported & linked companion lorebook "${savedName}" (${book._entryCount} entries)`
            : `Imported companion lorebook "${savedName}" (${book._entryCount} entries)`,
        'success',
    );
    return { ok: true, savedName, linked, entryCount: book._entryCount };
}

// Register persistent background queue runners for reloaded sessions
registerBackgroundQueueRunner('lorebook', (descriptor) => runPersistedLorebookImport(descriptor));
registerBackgroundQueueRunner('companion-lorebook', (descriptor) => importCompanionLorebookAndLink({
    bookSpec: descriptor.bookSpec,
    targetAvatar: descriptor.targetAvatar || '',
    isPrimary: descriptor.isPrimary !== false,
}));

// Expose globally so any provider filter bar can open it cleanly
if (typeof window !== 'undefined') {
    window.openOnlineLorebooksModal = openOnlineLorebooksModal;
    window.mountOnlineLorebooksInline = mountOnlineLorebooksInline;
    window.unmountOnlineLorebooksInline = unmountOnlineLorebooksInline;
    window.openLorebookUpdateModal = openLorebookUpdateModal;
}
