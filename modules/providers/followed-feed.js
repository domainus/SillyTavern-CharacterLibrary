// Unified Followed Creators Feed
// Aggregates followed creators across Chub, Wyvern, BotBooru, Saucepan, and Pygmalion,
// fetches their newest cards with bounded concurrency and per-site rate awareness,
// applies Anti-Slop quality scoring, and supports 1-click background queue & native preview.

import CoreAPI from '../core-api.js';
import ProviderRegistry from './provider-registry.js';
import { enqueueBackgroundImport } from './background-import-queue.js';
import { enqueueCompanionLorebooksForCard } from './browse-view.js';
import { supportsCompanionLorebooks } from './online-lorebooks.js';
import {
    assessCardQuality,
    getAntiSlopConfig,
    isAntiSlopRevealTemp,
    toggleAntiSlopPopover,
} from './anti-slop-filter.js';
import {
    fetchWithProxy,
    readJsonClassified,
    formatNumber,
    stripHtml,
} from './provider-utils.js';

import {
    getChubApiBase,
    getChubAvatarBase,
    getChubHeaders,
    extractNodes as extractChubNodes,
} from './chub/chub-api.js';
import {
    WYVERN_API_BASE,
    getWyvernHeaders,
    getWyvernCharName,
    getAvatarUrl as getWyvernAvatarUrl,
    getCharacterPageUrl as getWyvernPageUrl,
} from './wyvern/wyvern-api.js';
import {
    BOTBOORU_BASE,
    fetchBotbooruMe,
    fetchBotbooruFollowing,
    fetchBotbooruUser,
    getBotbooruPreviewUrl,
    getBotbooruWriterTag,
} from './botbooru/botbooru-api.js';
import {
    fetchSaucepanCompanionsOfUser,
    saucepanCompanionUrl,
} from './saucepan/saucepan-api.js';
import {
    getFollowedUsers as getPygFollowedUsers,
    fetchCharactersByOwner as fetchPygCharactersByOwner,
    getAvatarUrl as getPygAvatarUrl,
    getCharacterPageUrl as getPygPageUrl,
} from './pygmalion/pygmalion-api.js';

// ========================================
// PURE TESTABLE MERGE & PARSE HELPERS (ZERO-DOM)
// ========================================

function parseFeedTimestamp(val) {
    if (val == null || val === '') return 0;
    if (val instanceof Date) {
        const t = val.getTime();
        return Number.isFinite(t) ? t : 0;
    }
    if (typeof val === 'number' && Number.isFinite(val)) {
        if (val <= 0) return 0;
        return val < 1e12 ? val * 1000 : val;
    }
    const str = String(val).trim();
    if (!str) return 0;
    if (/^\d+(?:\.\d+)?$/.test(str)) {
        const num = Number(str);
        if (!Number.isFinite(num) || num <= 0) return 0;
        return num < 1e12 ? num * 1000 : num;
    }
    const parsed = Date.parse(str);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function normalizeHandleKey(raw) {
    return String(raw || '').trim().replace(/^@+/, '').trim().toLowerCase();
}

/**
 * Parse a setting or localStorage value containing followed creators
 * (array of strings/objects, JSON string, or comma/newline-separated string).
 * @param {any} raw
 * @returns {Array<{ id: string, handle: string, name: string }>}
 */
export function parseFollowedCreatorList(raw) {
    if (!raw) return [];
    let list = raw;
    if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (!trimmed) return [];
        if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
            try {
                const parsed = JSON.parse(trimmed);
                list = Array.isArray(parsed) ? parsed : [parsed];
            } catch {
                list = trimmed.split(/[,\n]+/);
            }
        } else {
            list = trimmed.split(/[,\n]+/);
        }
    }
    if (!Array.isArray(list)) return [];

    const seen = new Set();
    const out = [];
    for (const entry of list) {
        if (!entry) continue;
        let id = '';
        let handle = '';
        let name = '';
        if (typeof entry === 'string') {
            handle = entry.trim().replace(/^@+/, '');
            id = handle.toLowerCase();
            name = handle;
        } else if (typeof entry === 'object') {
            handle = String(entry.handle || entry.username || entry.name || entry.id || '').trim().replace(/^@+/, '');
            id = String(entry.id ?? handle).trim();
            name = String(entry.name || entry.displayName || handle || id).trim();
        }
        const key = normalizeHandleKey(id || handle);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push({ id: id || key, handle: handle || name || id, name: name || handle || id });
    }
    return out;
}

/**
 * Merge followed-creator card groups across providers into a single deduplicated,
 * newest-first timeline.
 *
 * Accepts either:
 *   - Array of groups: `[{ providerId, providerName, items: [...] }]`
 *   - Flat array of items that already carry `providerId`
 *
 * @param {Array<Object>} groups
 * @returns {Array<Object>}
 */
export function mergeFollowedFeedItems(groups) {
    if (!Array.isArray(groups) || groups.length === 0) return [];

    const flat = [];
    for (const entry of groups) {
        if (!entry || typeof entry !== 'object') continue;
        if (Array.isArray(entry.items)) {
            const providerId = String(entry.providerId || '');
            const providerName = String(entry.providerName || providerId);
            for (const rawItem of entry.items) {
                if (!rawItem || typeof rawItem !== 'object') continue;
                flat.push({
                    ...rawItem,
                    providerId: String(rawItem.providerId || providerId),
                    providerName: String(rawItem.providerName || providerName),
                });
            }
        } else {
            flat.push(entry);
        }
    }

    const seen = new Map();
    for (const rawItem of flat) {
        const providerId = String(rawItem.providerId || '');
        const providerName = String(rawItem.providerName || providerId || 'Online');
        const id = rawItem.id != null ? String(rawItem.id) : '';
        const name = String(rawItem.name || 'Unnamed').trim() || 'Unnamed';
        const creator = String(rawItem.creator || '').trim();
        const createdAt = rawItem.createdAt ?? rawItem.created_at ?? null;
        const createdAtMs = parseFeedTimestamp(createdAt);

        const dedupeKey = id
            ? `${providerId.toLowerCase()}::${id.toLowerCase()}`
            : `${providerId.toLowerCase()}::${name.toLowerCase()}::${creator.toLowerCase()}`;

        const normalized = {
            id,
            providerId,
            providerName,
            name,
            creator,
            creatorId: rawItem.creatorId != null ? String(rawItem.creatorId) : '',
            description: String(rawItem.description || ''),
            avatarUrl: String(rawItem.avatarUrl || ''),
            tags: Array.isArray(rawItem.tags) ? rawItem.tags.map(t => String(t || '').trim()).filter(Boolean) : [],
            tokens: Number(rawItem.tokens) || 0,
            likes: Number(rawItem.likes) || 0,
            downloads: Number(rawItem.downloads) || 0,
            nsfw: Boolean(rawItem.nsfw),
            url: String(rawItem.url || ''),
            createdAt,
            createdAtMs,
            raw: rawItem.raw ?? rawItem,
        };

        const existing = seen.get(dedupeKey);
        if (!existing || normalized.createdAtMs > existing.createdAtMs) {
            seen.set(dedupeKey, normalized);
        }
    }

    return [...seen.values()].sort((a, b) => {
        if (b.createdAtMs !== a.createdAtMs) return b.createdAtMs - a.createdAtMs;
        const nameCmp = a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
        if (nameCmp !== 0) return nameCmp;
        return a.providerId.localeCompare(b.providerId);
    });
}

// ========================================
// PROVIDER ADAPTERS (5 SITES)
// ========================================

const MAX_CONCURRENCY = 4;
const MAX_CREATORS_PER_SITE = 16;
const PER_CREATOR_LIMIT = 10;

const FEED_SITES = [
    { id: 'chub', name: 'ChubAI', icon: 'fa-solid fa-fire', accent: '#f97316' },
    { id: 'wyvern', name: 'Wyvern', icon: 'fa-solid fa-dragon', accent: '#a855f7' },
    { id: 'botbooru', name: 'BotBooru', icon: 'fa-solid fa-robot', accent: '#38bdf8' },
    { id: 'saucepan', name: 'Saucepan', icon: 'fa-solid fa-utensils', accent: '#fb7185' },
    { id: 'pygmalion', name: 'Pygmalion', icon: 'fa-solid fa-comments', accent: '#34d399' },
];

const FEED_SITE_MAP = new Map(FEED_SITES.map(s => [s.id, s]));

function readLocalStorageValue(key) {
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            return window.localStorage.getItem(key);
        }
    } catch { /* ignore */ }
    return null;
}

function getRegistry() {
    return ProviderRegistry || (typeof window !== 'undefined' ? window.ProviderRegistry : null);
}

function isSiteEnabled(siteId) {
    const registry = getRegistry();
    if (!registry?.getProvider) return true;
    const provider = registry.getProvider(siteId);
    if (!provider) return false;
    if (typeof registry.isProviderEnabled === 'function') {
        return registry.isProviderEnabled(siteId);
    }
    return true;
}

function mergeCreatorLists(...lists) {
    const seen = new Set();
    const out = [];
    for (const list of lists) {
        if (!Array.isArray(list)) continue;
        for (const c of list) {
            if (!c) continue;
            const handle = String(c.handle || c.username || c.name || c.id || '').trim().replace(/^@+/, '');
            const id = String(c.id ?? handle).trim();
            const key = normalizeHandleKey(id || handle);
            if (!key || seen.has(key)) continue;
            seen.add(key);
            out.push({
                id: id || key,
                handle: handle || id,
                name: String(c.name || c.displayName || handle || id).trim(),
            });
        }
    }
    return out;
}

async function runWithConcurrency(tasks, limit, signal) {
    const results = new Array(tasks.length);
    let nextIndex = 0;
    const workerCount = Math.min(Math.max(1, limit), tasks.length);

    const worker = async () => {
        while (nextIndex < tasks.length) {
            if (signal?.aborted) return;
            const idx = nextIndex++;
            try {
                results[idx] = { status: 'fulfilled', value: await tasks[idx]() };
            } catch (err) {
                results[idx] = { status: 'rejected', reason: err };
            }
        }
    };

    await Promise.all(Array.from({ length: workerCount }, worker));
    return results;
}

async function collectChubCreators() {
    const fromSetting = parseFollowedCreatorList(CoreAPI.getSetting?.('chubFollowedCreators'));
    const fromStorage = parseFollowedCreatorList(readLocalStorageValue('chubFollowedCreators'));
    let fromProvider = [];
    const provider = getRegistry()?.getProvider?.('chub');
    if (provider?.browseView?.getFollowedCreators && CoreAPI.getSetting?.('chubToken')) {
        try {
            const list = await provider.browseView.getFollowedCreators();
            fromProvider = parseFollowedCreatorList(list);
        } catch { /* non-fatal */ }
    }
    return mergeCreatorLists(fromProvider, fromSetting, fromStorage);
}

async function fetchChubCreatorCards(creator, { nsfw }) {
    const handle = creator.handle || creator.id;
    const params = new URLSearchParams({
        username: handle,
        first: String(PER_CREATOR_LIMIT),
        page: '1',
        sort: 'created_at',
        nsfw: String(!!nsfw),
        nsfl: String(!!nsfw && CoreAPI.getSetting?.('chubAllowNsfl') === true),
        include_forks: 'true',
    });
    const resp = await fetchWithProxy(`${getChubApiBase()}/search?${params.toString()}`, {
        headers: getChubHeaders(true),
    });
    const data = await readJsonClassified(resp);
    const nodes = extractChubNodes(data);
    const avatarBase = getChubAvatarBase();
    return nodes.map(n => {
        const fullPath = String(n.fullPath || n.full_path || '');
        const author = fullPath.includes('/') ? fullPath.split('/')[0] : (n.creator || handle);
        const topics = Array.isArray(n.topics) ? n.topics : [];
        return {
            id: fullPath || String(n.id || ''),
            providerId: 'chub',
            providerName: 'ChubAI',
            name: n.name || 'Unnamed',
            creator: author,
            creatorId: author.toLowerCase(),
            description: n.tagline || n.description || '',
            avatarUrl: n.avatar_url || n.max_res_url || (fullPath ? `${avatarBase}${fullPath}/avatar.webp` : ''),
            tags: topics,
            tokens: Number(n.nTokens ?? n.n_tokens ?? 0) || 0,
            likes: Number(n.starCount ?? n.star_count ?? n.n_favorites ?? 0) || 0,
            downloads: Number(n.n_chats ?? n.download_count ?? n.starCount ?? 0) || 0,
            nsfw: Boolean(n.nsfw_image || topics.some(t => /^nsfw$/i.test(t))),
            createdAt: n.createdAt || n.created_at || n.lastActivityAt || null,
            url: fullPath ? `https://chub.ai/characters/${fullPath}` : 'https://chub.ai',
            raw: n,
        };
    });
}

async function fetchWyvernFeed({ nsfw }) {
    const token = CoreAPI.getSetting?.('wyvernToken');
    const localCreators = mergeCreatorLists(
        parseFollowedCreatorList(CoreAPI.getSetting?.('wyvernFollowedCreators')),
        parseFollowedCreatorList(readLocalStorageValue('wyvernFollowedCreators')),
    );

    if (!token && localCreators.length === 0) {
        return { creators: [], items: [], note: 'Sign in to Wyvern to load followed creators' };
    }

    const items = [];
    const seenCreators = new Map();

    if (token) {
        const params = new URLSearchParams({
            page: '1',
            limit: '30',
            contentType: 'character',
            source: 'following',
            sort: 'created_at',
            order: 'DESC',
        });
        const resp = await fetchWithProxy(`${WYVERN_API_BASE}/unified-feed?${params.toString()}`, {
            method: 'GET',
            headers: getWyvernHeaders(true),
        });
        const data = await readJsonClassified(resp);
        const rows = Array.isArray(data?.items) ? data.items : [];
        for (const row of rows) {
            const n = row?.data || row;
            if (!n?.id) continue;
            const isNsfw = Boolean(n.rating && n.rating !== 'none');
            if (!nsfw && isNsfw) continue;
            const crName = n.creator?.displayName || n.creator?.username || '';
            const crId = n.creator?.uid || crName;
            if (crName && !seenCreators.has(crId)) {
                seenCreators.set(crId, { id: String(crId), handle: n.creator?.vanityUrl || crName, name: crName });
            }
            items.push({
                id: String(n.id),
                providerId: 'wyvern',
                providerName: 'Wyvern',
                name: getWyvernCharName(n),
                creator: crName,
                creatorId: String(crId || ''),
                description: n.tagline || n.description || n.creator_notes || '',
                avatarUrl: getWyvernAvatarUrl(n),
                tags: Array.isArray(n.tags) ? n.tags : [],
                tokens: Number(n.token_count ?? n.tokens ?? 0) || 0,
                likes: Number(n.statistics_record?.likes ?? n.votes ?? 0) || 0,
                downloads: Number(n.statistics_record?.messages ?? n.statistics_record?.views ?? 0) || 0,
                nsfw: isNsfw,
                createdAt: n.created_at || n.createdAt || null,
                url: getWyvernPageUrl(n.id),
                raw: n,
            });
        }
    }

    const creators = mergeCreatorLists([...seenCreators.values()], localCreators);
    return { creators, items };
}

async function collectBotbooruCreators() {
    const localCreators = mergeCreatorLists(
        parseFollowedCreatorList(CoreAPI.getSetting?.('botbooruFollowedCreators')),
        parseFollowedCreatorList(readLocalStorageValue('botbooruFollowedCreators')),
    );

    let serverCreators = [];
    const provider = getRegistry()?.getProvider?.('botbooru');
    if (provider?.browseView?.getFollowedCreators && CoreAPI.getSetting?.('botbooruToken')) {
        try {
            const list = await provider.browseView.getFollowedCreators();
            serverCreators = parseFollowedCreatorList(list);
        } catch { /* fallback below */ }
    }
    if (serverCreators.length === 0 && CoreAPI.getSetting?.('botbooruToken')) {
        try {
            const me = await fetchBotbooruMe();
            if (me?.id != null) {
                const res = await fetchBotbooruFollowing(me.id, { limit: 100 });
                serverCreators = (res?.users || []).map(u => ({
                    id: String(u.id),
                    handle: u.username || `#${u.id}`,
                    name: u.username || `#${u.id}`,
                }));
            }
        } catch { /* non-fatal */ }
    }

    return mergeCreatorLists(serverCreators, localCreators);
}

async function fetchBotbooruCreatorCards(creator, { nsfw }) {
    const user = await fetchBotbooruUser(creator.id, {
        uploadLimit: PER_CREATOR_LIMIT,
        uploadOffset: 0,
        uploadSort: 'latest',
    });
    const uploads = Array.isArray(user?.uploads) ? user.uploads : [];
    const uploaderName = user?.username || creator.name || `#${creator.id}`;
    return uploads
        .filter(post => {
            const isNsfw = Boolean(post.is_nsfw || post.is_nsfl || post.rating === 'nsfw' || post.rating === 'nsfl');
            return nsfw || !isNsfw;
        })
        .map(post => {
            const tags = Array.isArray(post.tags)
                ? post.tags.map(t => (typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean)
                : [];
            return {
                id: String(post.id || ''),
                providerId: 'botbooru',
                providerName: 'BotBooru',
                name: post.character_name || post.name || 'Unnamed',
                creator: getBotbooruWriterTag(post) || uploaderName,
                creatorId: String(creator.id),
                description: post.tagline || post.creator_notes_excerpt || '',
                avatarUrl: post.image_filename ? getBotbooruPreviewUrl(post.image_filename, post.image_rev) : '',
                tags,
                tokens: Number(post.token_count ?? 0) || 0,
                likes: Number(post.favorite_count ?? 0) || 0,
                downloads: Number(post.downloads ?? 0) || 0,
                nsfw: Boolean(post.is_nsfw || post.is_nsfl || post.rating === 'nsfw' || post.rating === 'nsfl'),
                createdAt: post.created_at || null,
                url: `${BOTBOORU_BASE}/character/${post.id}`,
                raw: post,
            };
        });
}

async function collectSaucepanCreators() {
    const saved = parseFollowedCreatorList(CoreAPI.getSetting?.('saucepanFollowedCreators'));
    const fromStorage = parseFollowedCreatorList(readLocalStorageValue('saucepanFollowedCreators'));
    const dcSaved = CoreAPI.getSetting?.('datacatFollowedCreators');
    const dcSaucepan = Array.isArray(dcSaved)
        ? parseFollowedCreatorList(dcSaved.filter(c => c && c.source === 'saucepan'))
        : [];
    let fromProvider = [];
    const provider = getRegistry()?.getProvider?.('saucepan');
    if (provider?.browseView?.getFollowedCreators) {
        try {
            fromProvider = parseFollowedCreatorList(await provider.browseView.getFollowedCreators());
        } catch { /* non-fatal */ }
    }
    return mergeCreatorLists(saved, fromProvider, fromStorage, dcSaucepan);
}

async function fetchSaucepanCreatorCards(creator, { nsfw }) {
    const handle = creator.handle || creator.name || creator.id;
    const data = await fetchSaucepanCompanionsOfUser(handle);
    const chars = Array.isArray(data?.characters) ? data.characters : [];
    return chars
        .filter(hit => nsfw || !hit.isNsfw)
        .slice(0, PER_CREATOR_LIMIT)
        .map(hit => {
            const id = String(hit.character_id || hit.id || '');
            return {
                id,
                providerId: 'saucepan',
                providerName: 'Saucepan',
                name: hit.name || hit.display_name || 'Unnamed',
                creator: hit.creator_name || creator.name || handle,
                creatorId: handle.toLowerCase(),
                description: stripHtml(hit.description || ''),
                avatarUrl: hit.avatar || '',
                tags: Array.isArray(hit.tags) ? hit.tags : [],
                tokens: Number(hit.totalTokens ?? 0) || 0,
                likes: Number(hit.favorite_count ?? 0) || 0,
                downloads: Number(hit.chat_count ?? hit.message_count ?? 0) || 0,
                nsfw: Boolean(hit.isNsfw),
                createdAt: hit.createdAt || hit.created_at || null,
                url: saucepanCompanionUrl(id),
                raw: hit,
            };
        });
}

async function collectPygmalionCreators() {
    const localCreators = mergeCreatorLists(
        parseFollowedCreatorList(CoreAPI.getSetting?.('pygmalionFollowedCreators')),
        parseFollowedCreatorList(readLocalStorageValue('pygmalionFollowedCreators')),
    );
    const token = CoreAPI.getSetting?.('pygmalionToken');
    let serverCreators = [];
    const provider = getRegistry()?.getProvider?.('pygmalion');
    if (provider?.browseView?.getFollowedCreators && token) {
        try {
            serverCreators = parseFollowedCreatorList(await provider.browseView.getFollowedCreators());
        } catch { /* fallback */ }
    }
    if (serverCreators.length === 0 && token) {
        try {
            const resp = await getPygFollowedUsers(token, { pageNumber: 0, pageSize: 50 });
            serverCreators = (resp?.users || []).map(u => ({
                id: String(u.id || u.userId || ''),
                handle: u.username || u.displayName || String(u.id || ''),
                name: u.displayName || u.username || String(u.id || ''),
            })).filter(u => u.id);
        } catch { /* non-fatal */ }
    }
    return mergeCreatorLists(serverCreators, localCreators);
}

async function fetchPygmalionCreatorCards(creator, { nsfw }) {
    const token = CoreAPI.getSetting?.('pygmalionToken') || undefined;
    const data = await fetchPygCharactersByOwner(creator.id, 'approved_at', 0, nsfw ? token : undefined);
    const hits = Array.isArray(data?.characters) ? data.characters : [];
    return hits
        .filter(h => nsfw || !(h.isSensitive || h.sensitive))
        .slice(0, PER_CREATOR_LIMIT)
        .map(h => {
            const owner = h.owner || {};
            const tags = Array.isArray(h.tags)
                ? h.tags.map(t => (typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean)
                : [];
            return {
                id: String(h.id || ''),
                providerId: 'pygmalion',
                providerName: 'Pygmalion',
                name: h.displayName || h.name || 'Unnamed',
                creator: owner.username || owner.displayName || creator.name || creator.handle,
                creatorId: String(owner.id || creator.id || ''),
                description: h.description || h.tagline || '',
                avatarUrl: getPygAvatarUrl(h.avatarUrl || h.avatar || ''),
                tags,
                tokens: Number(h.tokenCount ?? h.tokens ?? 0) || 0,
                likes: Number(h.stars ?? h.likes ?? 0) || 0,
                downloads: Number(h.downloads ?? h.chatCount ?? 0) || 0,
                nsfw: Boolean(h.isSensitive || h.sensitive),
                createdAt: h.approvedAt || h.createdAt || null,
                url: getPygPageUrl(h.id),
                raw: h,
            };
        });
}

function getImportArgsForItem(item) {
    switch (item.providerId) {
        case 'chub': {
            const fullPath = item.raw?.fullPath || item.raw?.full_path || item.id;
            return { identifier: fullPath, hitData: item.raw, options: {} };
        }
        case 'wyvern':
        case 'pygmalion':
            return { identifier: item.raw?.id || item.id, hitData: item.raw, options: {} };
        case 'botbooru':
            return { identifier: String(item.raw?.id ?? item.id), hitData: item.raw, options: {} };
        case 'saucepan': {
            const id = String(item.raw?.character_id || item.raw?.id || item.id);
            return { identifier: id, hitData: item.raw, options: {} };
        }
        default:
            return { identifier: item.id, hitData: item.raw, options: {} };
    }
}

// ========================================
// MODAL STATE & STYLES
// ========================================

const state = {
    gen: 0,
    loading: false,
    controller: null,
    nsfw: false,
    siteFilter: 'all',
    creatorFilter: '',
    searchText: '',
    siteStatuses: new Map(),     // siteId -> { status, creatorCount, itemCount, error?, note? }
    perSiteGroups: new Map(),    // siteId -> { providerId, providerName, items }
    allCreators: [],             // [{ siteId, siteName, id, handle, name }]
    mergedItems: [],
    libraryLookup: new Set(),
};

function esc(str) {
    return CoreAPI.escapeHtml
        ? CoreAPI.escapeHtml(String(str ?? ''))
        : String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function formatRelativeDate(tsMs) {
    if (!tsMs) return '';
    const diff = Date.now() - tsMs;
    if (diff < 60_000) return 'just now';
    if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
    if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
    if (diff < 30 * 86_400_000) return `${Math.floor(diff / 86_400_000)}d ago`;
    try { return new Date(tsMs).toLocaleDateString(); } catch { return ''; }
}

function refreshLibraryLookup() {
    state.libraryLookup.clear();
    const chars = CoreAPI.getAllCharacters?.() || [];
    for (const c of chars) {
        const name = (CoreAPI.getCharacterName?.(c) || c?.name || '').toLowerCase().trim();
        const creator = (c?.data?.creator || c?.creator || '').toLowerCase().trim();
        if (name && creator) state.libraryLookup.add(`${name}::${creator}`);
        const ext = c?.data?.extensions || {};
        if (ext.chub?.full_path) state.libraryLookup.add(`chub::${String(ext.chub.full_path).toLowerCase()}`);
        if (ext.wyvern?.id) state.libraryLookup.add(`wyvern::${String(ext.wyvern.id).toLowerCase()}`);
        if (ext.botbooru?.id != null) state.libraryLookup.add(`botbooru::${String(ext.botbooru.id).toLowerCase()}`);
        if (ext.saucepan?.id) state.libraryLookup.add(`saucepan::${String(ext.saucepan.id).toLowerCase()}`);
        if (ext.pygmalion?.id) state.libraryLookup.add(`pygmalion::${String(ext.pygmalion.id).toLowerCase()}`);
    }
}

function isItemInLibrary(item) {
    if (item.id && state.libraryLookup.has(`${item.providerId}::${String(item.id).toLowerCase()}`)) {
        return true;
    }
    const name = String(item.name || '').toLowerCase().trim();
    const creator = String(item.creator || '').toLowerCase().trim();
    return Boolean(name && creator && state.libraryLookup.has(`${name}::${creator}`));
}

function injectStyles() {
    if (typeof document === 'undefined' || document.getElementById('clFollowedFeedStyles')) return;
    const style = document.createElement('style');
    style.id = 'clFollowedFeedStyles';
    style.textContent = `
        #followedCreatorsFeedModal.modal-overlay {
            position: fixed; inset: 0; z-index: 10500;
            background: rgba(6, 10, 18, 0.78); backdrop-filter: blur(8px);
            display: flex; align-items: center; justify-content: center; padding: 16px;
        }
        #followedCreatorsFeedModal.hidden { display: none !important; }
        .ff-modal-shell {
            width: min(1220px, 96vw); height: min(880px, 92vh);
            display: flex; flex-direction: column; overflow: hidden; padding: 0;
            background: rgba(16, 20, 32, 0.96); border: 1px solid var(--glass-border, rgba(255,255,255,0.14));
            border-radius: 16px; box-shadow: 0 24px 64px rgba(0,0,0,0.65); color: var(--text-primary, #f1f5f9);
        }
        .ff-header {
            display: flex; align-items: center; justify-content: space-between; gap: 12px;
            padding: 14px 18px; border-bottom: 1px solid var(--glass-border, rgba(255,255,255,0.1));
        }
        .ff-title-row { display: flex; align-items: center; gap: 10px; min-width: 0; }
        .ff-title-row h3 { margin: 0; font-size: 1.06rem; font-weight: 600; display: flex; align-items: center; gap: 8px; }
        .ff-title-row h3 i { color: var(--accent, #8b5cf6); }
        .ff-subtitle { font-size: 0.78rem; color: var(--text-muted, #94a3b8); }
        .ff-header-actions { display: flex; align-items: center; gap: 8px; }
        .ff-toolbar {
            display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
            padding: 10px 18px; border-bottom: 1px solid var(--glass-border, rgba(255,255,255,0.08));
        }
        .ff-search-input {
            flex: 1 1 220px; padding: 7px 11px; border-radius: 9px;
            background: rgba(0,0,0,0.3); border: 1px solid var(--glass-border, rgba(255,255,255,0.14));
            color: var(--text-primary, #fff); font-size: 0.85rem; outline: none;
        }
        .ff-search-input:focus { border-color: var(--accent, #8b5cf6); }
        .ff-site-bar, .ff-creator-bar {
            display: flex; align-items: center; gap: 6px; flex-wrap: wrap;
            padding: 8px 18px; border-bottom: 1px solid var(--glass-border, rgba(255,255,255,0.06));
        }
        .ff-creator-bar { max-height: 76px; overflow-y: auto; background: rgba(0,0,0,0.14); }
        .ff-chip {
            display: inline-flex; align-items: center; gap: 6px; padding: 4px 10px;
            border-radius: 999px; font-size: 0.76rem; font-weight: 500; cursor: pointer;
            background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12);
            color: #cbd5e1; transition: background 0.14s, border-color 0.14s, color 0.14s;
        }
        .ff-chip:hover { background: rgba(255,255,255,0.11); color: #fff; }
        .ff-chip.active {
            background: rgba(var(--accent-rgb, 139, 92, 246), 0.28);
            border-color: rgba(var(--accent-rgb, 139, 92, 246), 0.7); color: #fff;
        }
        .ff-chip .ff-chip-count {
            font-size: 0.7rem; padding: 0 5px; border-radius: 999px;
            background: rgba(0,0,0,0.3); color: #e2e8f0;
        }
        .ff-body { flex: 1; overflow-y: auto; padding: 14px 18px; }
        .ff-grid {
            display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px;
        }
        .ff-card {
            display: flex; flex-direction: column; overflow: hidden; border-radius: 12px;
            background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1);
            transition: transform 0.14s, border-color 0.14s;
        }
        .ff-card:hover { transform: translateY(-2px); border-color: rgba(var(--accent-rgb, 139, 92, 246), 0.55); }
        .ff-card.cl-slop-dimmed { opacity: 0.45; }
        .ff-card.cl-slop-hidden { display: none; }
        .ff-card-thumb {
            position: relative; aspect-ratio: 4 / 3; background: rgba(0,0,0,0.35); overflow: hidden; cursor: pointer;
        }
        .ff-card-thumb img { width: 100%; height: 100%; object-fit: cover; object-position: top center; display: block; }
        .ff-site-badge {
            position: absolute; top: 7px; left: 7px; padding: 2px 7px; border-radius: 999px;
            font-size: 0.68rem; font-weight: 600; background: rgba(10, 14, 24, 0.82);
            border: 1px solid rgba(255,255,255,0.18); color: #f8fafc; backdrop-filter: blur(6px);
        }
        .ff-owned-badge {
            position: absolute; top: 7px; right: 7px; padding: 2px 7px; border-radius: 999px;
            font-size: 0.68rem; font-weight: 600; background: rgba(22, 163, 74, 0.85); color: #fff;
        }
        .ff-quality-pill {
            position: absolute; bottom: 7px; right: 7px; padding: 2px 6px; border-radius: 6px;
            font-size: 0.68rem; font-weight: 700; background: rgba(10, 14, 24, 0.84);
            border: 1px solid rgba(255,255,255,0.2); color: #e2e8f0;
        }
        .ff-quality-pill.grade-high { color: #4ade80; border-color: rgba(74,222,128,0.45); }
        .ff-quality-pill.grade-low { color: #fbbf24; border-color: rgba(251,191,36,0.45); }
        .ff-quality-pill.grade-slop { color: #f87171; border-color: rgba(248,113,113,0.45); }
        .ff-card-content { padding: 10px 11px; display: flex; flex-direction: column; gap: 5px; flex: 1; }
        .ff-card-title { font-weight: 600; font-size: 0.88rem; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .ff-card-meta { display: flex; align-items: center; justify-content: space-between; gap: 6px; font-size: 0.74rem; color: #94a3b8; }
        .ff-card-creator {
            color: #c4b5fd; cursor: pointer; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
            background: none; border: none; padding: 0; font: inherit; text-align: left;
        }
        .ff-card-creator:hover { text-decoration: underline; }
        .ff-card-desc {
            font-size: 0.76rem; color: #cbd5e1; line-height: 1.35;
            display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
        }
        .ff-card-tags { display: flex; flex-wrap: wrap; gap: 4px; margin-top: 2px; }
        .ff-card-tag {
            font-size: 0.68rem; padding: 1px 6px; border-radius: 6px;
            background: rgba(255,255,255,0.07); color: #cbd5e1;
        }
        .ff-card-actions {
            display: flex; gap: 6px; padding: 8px 11px 10px;
            border-top: 1px solid rgba(255,255,255,0.07);
        }
        .ff-btn {
            flex: 1; display: inline-flex; align-items: center; justify-content: center; gap: 5px;
            padding: 6px 8px; border-radius: 8px; font-size: 0.75rem; font-weight: 600;
            cursor: pointer; border: 1px solid rgba(255,255,255,0.14);
            background: rgba(255,255,255,0.07); color: #f1f5f9; transition: background 0.14s;
        }
        .ff-btn:hover { background: rgba(255,255,255,0.14); }
        .ff-btn.primary {
            background: rgba(var(--accent-rgb, 139, 92, 246), 0.28);
            border-color: rgba(var(--accent-rgb, 139, 92, 246), 0.65); color: #fff;
        }
        .ff-btn.primary:hover { background: rgba(var(--accent-rgb, 139, 92, 246), 0.42); }
        .ff-btn.queued { border-color: rgba(251,191,36,0.55); color: #fde68a; }
        .ff-btn.done { border-color: rgba(74,222,128,0.55); color: #86efac; }
        .ff-empty {
            padding: 56px 20px; text-align: center; color: var(--text-muted, #94a3b8);
            display: flex; flex-direction: column; align-items: center; gap: 10px;
        }
        .ff-empty i { font-size: 2rem; opacity: 0.5; }
    `;
    document.head.appendChild(style);
}

function ensureModal() {
    if (typeof document === 'undefined') return null;
    injectStyles();
    let modal = document.getElementById('followedCreatorsFeedModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'followedCreatorsFeedModal';
    modal.className = 'modal-overlay hidden';
    modal.innerHTML = `
        <div class="ff-modal-shell" role="dialog" aria-modal="true" aria-labelledby="ffModalTitle">
            <div class="ff-header">
                <div class="ff-title-row">
                    <h3 id="ffModalTitle"><i class="fa-solid fa-rss"></i> Followed Creators Feed</h3>
                    <span class="ff-subtitle" id="ffSubtitle">Unified timeline across Chub, Wyvern, BotBooru, Saucepan &amp; Pygmalion</span>
                </div>
                <div class="ff-header-actions">
                    <button type="button" class="glass-btn" id="ffRefreshBtn" title="Refresh feed">
                        <i class="fa-solid fa-rotate"></i> <span>Refresh</span>
                    </button>
                    <button type="button" class="glass-btn" id="ffCloseBtn" title="Close">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>
            <div class="ff-toolbar">
                <input type="text" id="ffSearchInput" class="ff-search-input" placeholder="Filter timeline by title, creator, or tag...">
                <button type="button" class="glass-btn" id="ffNsfwBtn" title="Toggle NSFW cards">
                    <i class="fa-solid fa-shield"></i> <span>SFW</span>
                </button>
                <button type="button" class="glass-btn" id="ffAntiSlopBtn" title="Anti-Slop quality filter">
                    <i class="fa-solid fa-shield-virus"></i> <span>Anti-Slop</span>
                </button>
            </div>
            <div class="ff-site-bar" id="ffSiteBar"></div>
            <div class="ff-creator-bar hidden" id="ffCreatorBar"></div>
            <div class="ff-body" id="ffBody">
                <div class="ff-grid" id="ffGrid"></div>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    let downOnBackdrop = false;
    modal.addEventListener('mousedown', (e) => { downOnBackdrop = (e.target === modal); });
    modal.addEventListener('click', (e) => {
        if (downOnBackdrop && e.target === modal) closeFollowedCreatorsFeedModal();
        downOnBackdrop = false;
    });

    document.getElementById('ffCloseBtn')?.addEventListener('click', closeFollowedCreatorsFeedModal);
    document.getElementById('ffRefreshBtn')?.addEventListener('click', () => loadFollowedFeed());

    document.getElementById('ffSearchInput')?.addEventListener('input', (e) => {
        state.searchText = (e.target.value || '').trim().toLowerCase();
        renderFeedGrid();
    });

    document.getElementById('ffNsfwBtn')?.addEventListener('click', () => {
        state.nsfw = !state.nsfw;
        syncToolbar();
        loadFollowedFeed();
    });

    document.getElementById('ffAntiSlopBtn')?.addEventListener('click', (e) => {
        toggleAntiSlopPopover(e.currentTarget);
    });

    document.getElementById('ffSiteBar')?.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-ff-site]');
        if (!chip) return;
        state.siteFilter = chip.dataset.ffSite || 'all';
        renderSiteBar();
        renderCreatorBar();
        renderFeedGrid();
    });

    document.getElementById('ffCreatorBar')?.addEventListener('click', (e) => {
        const chip = e.target.closest('[data-ff-creator]');
        if (!chip) return;
        const next = chip.dataset.ffCreator || '';
        state.creatorFilter = state.creatorFilter === next ? '' : next;
        renderCreatorBar();
        renderFeedGrid();
    });

    document.getElementById('ffGrid')?.addEventListener('click', (e) => {
        const creatorBtn = e.target.closest('.ff-card-creator');
        if (creatorBtn) {
            const cKey = creatorBtn.dataset.creatorKey || '';
            state.creatorFilter = state.creatorFilter === cKey ? '' : cKey;
            renderCreatorBar();
            renderFeedGrid();
            return;
        }

        const card = e.target.closest('.ff-card');
        if (!card) return;
        const idx = Number(card.dataset.idx);
        const item = getVisibleFeedItems()[idx];
        if (!item) return;

        const queueBtn = e.target.closest('[data-ff-action="queue"]');
        if (queueBtn) {
            e.preventDefault();
            queueFeedItem(item, queueBtn);
            return;
        }

        const previewBtn = e.target.closest('[data-ff-action="preview"], .ff-card-thumb');
        if (previewBtn) {
            e.preventDefault();
            openFeedItemPreview(item);
        }
    });

    window.addEventListener('cl-antislop-changed', () => {
        const el = document.getElementById('followedCreatorsFeedModal');
        if (el && !el.classList.contains('hidden')) {
            renderFeedGrid();
        }
    });

    window.registerOverlay?.({
        id: 'followedCreatorsFeedModal',
        tier: 4,
        close: () => closeFollowedCreatorsFeedModal(),
        visible: (el) => !el.classList.contains('hidden'),
    });

    return modal;
}

function syncToolbar() {
    const nsfwBtn = document.getElementById('ffNsfwBtn');
    if (nsfwBtn) {
        nsfwBtn.classList.toggle('active', state.nsfw);
        nsfwBtn.innerHTML = state.nsfw
            ? '<i class="fa-solid fa-fire"></i> <span>NSFW On</span>'
            : '<i class="fa-solid fa-shield"></i> <span>SFW</span>';
    }
    const refreshBtn = document.getElementById('ffRefreshBtn');
    if (refreshBtn) {
        refreshBtn.innerHTML = state.loading
            ? '<i class="fa-solid fa-spinner fa-spin"></i> <span>Loading...</span>'
            : '<i class="fa-solid fa-rotate"></i> <span>Refresh</span>';
    }
}

function renderSiteBar() {
    const bar = document.getElementById('ffSiteBar');
    if (!bar) return;

    const totalCount = state.mergedItems.length;
    const allChip = `
        <button type="button" class="ff-chip${state.siteFilter === 'all' ? ' active' : ''}" data-ff-site="all">
            <i class="fa-solid fa-layer-group"></i>
            <span>All Sites</span>
            <span class="ff-chip-count">${totalCount}</span>
        </button>
    `;

    const siteChips = FEED_SITES.map(site => {
        const st = state.siteStatuses.get(site.id);
        const icon = st?.status === 'loading'
            ? '<i class="fa-solid fa-spinner fa-spin"></i>'
            : st?.status === 'error'
                ? '<i class="fa-solid fa-triangle-exclamation" style="color:#fbbf24;"></i>'
                : `<i class="${esc(site.icon)}" style="color:${site.accent};"></i>`;
        const count = st?.itemCount ?? 0;
        const title = st?.error || st?.note || (st ? `${st.creatorCount || 0} followed creators` : site.name);
        return `
            <button type="button" class="ff-chip${state.siteFilter === site.id ? ' active' : ''}" data-ff-site="${esc(site.id)}" title="${esc(title)}">
                ${icon}
                <span>${esc(site.name)}</span>
                <span class="ff-chip-count">${count}</span>
            </button>
        `;
    }).join('');

    bar.innerHTML = allChip + siteChips;
}

function renderCreatorBar() {
    const bar = document.getElementById('ffCreatorBar');
    if (!bar) return;

    const creators = state.allCreators.filter(c => state.siteFilter === 'all' || c.siteId === state.siteFilter);
    if (creators.length === 0) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
        return;
    }

    bar.classList.remove('hidden');
    const clearChip = state.creatorFilter
        ? `<button type="button" class="ff-chip" data-ff-creator=""><i class="fa-solid fa-xmark"></i> Clear creator</button>`
        : '';

    bar.innerHTML = clearChip + creators.slice(0, 40).map(c => {
        const key = `${c.siteId}::${normalizeHandleKey(c.name || c.handle)}`;
        const active = state.creatorFilter === key;
        return `
            <button type="button" class="ff-chip${active ? ' active' : ''}" data-ff-creator="${esc(key)}" title="${esc(c.siteName)} · ${esc(c.name)}">
                <span>@${esc(c.name || c.handle)}</span>
            </button>
        `;
    }).join('');
}

function getVisibleFeedItems() {
    return state.mergedItems.filter(item => {
        if (state.siteFilter !== 'all' && item.providerId !== state.siteFilter) return false;
        if (state.creatorFilter) {
            const key = `${item.providerId}::${normalizeHandleKey(item.creator)}`;
            if (key !== state.creatorFilter) return false;
        }
        if (state.searchText) {
            const hay = `${item.name} ${item.creator} ${item.description} ${(item.tags || []).join(' ')}`.toLowerCase();
            if (!hay.includes(state.searchText)) return false;
        }
        return true;
    });
}

function renderFeedGrid() {
    const grid = document.getElementById('ffGrid');
    const subtitle = document.getElementById('ffSubtitle');
    if (!grid) return;

    const items = getVisibleFeedItems();
    const slopCfg = getAntiSlopConfig();
    const revealTemp = isAntiSlopRevealTemp();

    if (subtitle) {
        subtitle.textContent = state.loading
            ? `Fetching newest cards from ${state.allCreators.length} followed creators...`
            : `${items.length} card${items.length === 1 ? '' : 's'} from ${state.allCreators.length} followed creator${state.allCreators.length === 1 ? '' : 's'}`;
    }

    if (items.length === 0) {
        if (state.loading) {
            grid.innerHTML = `
                <div class="ff-empty" style="grid-column: 1 / -1;">
                    <i class="fa-solid fa-spinner fa-spin"></i>
                    <div>Loading recent cards from your followed creators...</div>
                </div>
            `;
            return;
        }
        const msg = state.allCreators.length === 0
            ? 'No followed creators found across Chub, Wyvern, BotBooru, Saucepan, or Pygmalion yet. Follow creators inside any site tab (or sign in) to populate this feed.'
            : 'No cards match the current site, creator, or search filter.';
        grid.innerHTML = `
            <div class="ff-empty" style="grid-column: 1 / -1;">
                <i class="fa-solid fa-user-group"></i>
                <div style="max-width:460px;">${esc(msg)}</div>
            </div>
        `;
        return;
    }

    grid.innerHTML = items.map((item, idx) => {
        const owned = isItemInLibrary(item);
        const quality = slopCfg.mode !== 'off'
            ? assessCardQuality({
                name: item.name,
                description: item.description,
                creator: item.creator,
                tags: item.tags,
                tokens: item.tokens || null,
                likes: item.likes,
                downloads: item.downloads,
                inLibrary: owned,
            }, slopCfg)
            : null;

        let slopClass = '';
        if (quality?.isSlop) {
            slopClass = (slopCfg.mode === 'dim' || revealTemp) ? ' cl-slop-dimmed' : ' cl-slop-hidden';
        }

        const showQualityBadge = quality && (slopCfg.showBadges || (quality.isSlop && (slopCfg.mode === 'dim' || revealTemp)));
        const qualityTitle = quality
            ? (quality.reasons.length ? `Low quality (${quality.score}/100): ${quality.reasons.join(' · ')}` : `Quality score: ${quality.score}/100`)
            : '';
        const siteMeta = FEED_SITE_MAP.get(item.providerId);
        const relDate = formatRelativeDate(item.createdAtMs);
        const creatorKey = `${item.providerId}::${normalizeHandleKey(item.creator)}`;

        return `
            <div class="ff-card${slopClass}" data-idx="${idx}">
                <div class="ff-card-thumb" title="Click to open preview">
                    <img src="${esc(item.avatarUrl || '/img/ai4.png')}" alt="${esc(item.name)}" loading="lazy" onerror="this.src='/img/ai4.png'">
                    <span class="ff-site-badge" style="border-color:${siteMeta?.accent || 'rgba(255,255,255,0.2)'};">
                        <i class="${esc(siteMeta?.icon || 'fa-solid fa-globe')}" style="color:${siteMeta?.accent || '#fff'};"></i> ${esc(item.providerName)}
                    </span>
                    ${owned ? '<span class="ff-owned-badge"><i class="fa-solid fa-check"></i> Owned</span>' : ''}
                    ${showQualityBadge ? `<span class="ff-quality-pill grade-${esc(quality.grade)}" title="${esc(qualityTitle)}">Q:${quality.score}</span>` : ''}
                </div>
                <div class="ff-card-content">
                    <div class="ff-card-title" title="${esc(item.name)}">${esc(item.name)}</div>
                    <div class="ff-card-meta">
                        <button type="button" class="ff-card-creator" data-creator-key="${esc(creatorKey)}" title="Filter by ${esc(item.creator)}">
                            ${item.creator ? `@${esc(item.creator)}` : 'Unknown'}
                        </button>
                        <span>${esc(relDate || (item.tokens ? `${formatNumber(item.tokens)} tok` : ''))}</span>
                    </div>
                    ${item.description ? `<div class="ff-card-desc">${esc(item.description.slice(0, 180))}</div>` : ''}
                    ${item.tags.length ? `<div class="ff-card-tags">${item.tags.slice(0, 3).map(t => `<span class="ff-card-tag">${esc(t)}</span>`).join('')}</div>` : ''}
                </div>
                <div class="ff-card-actions">
                    <button type="button" class="ff-btn primary" data-ff-action="queue" title="Queue in Background Downloads">
                        <i class="fa-solid fa-cloud-arrow-down"></i> Queue
                    </button>
                    <button type="button" class="ff-btn" data-ff-action="preview" title="Open Preview">
                        <i class="fa-solid fa-eye"></i> Preview
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

// ========================================
// FEED FETCHING ORCHESTRATOR
// ========================================

async function loadFollowedFeed() {
    try { state.controller?.abort(); } catch { /* ignore */ }
    const controller = new AbortController();
    state.controller = controller;
    const gen = ++state.gen;
    state.loading = true;
    state.perSiteGroups.clear();
    state.siteStatuses.clear();
    state.allCreators = [];
    state.mergedItems = [];
    refreshLibraryLookup();

    const activeSites = FEED_SITES.filter(s => isSiteEnabled(s.id));
    for (const s of activeSites) {
        state.siteStatuses.set(s.id, { status: 'loading', creatorCount: 0, itemCount: 0 });
    }
    syncToolbar();
    renderSiteBar();
    renderCreatorBar();
    renderFeedGrid();

    const rebuild = () => {
        if (gen !== state.gen) return;
        state.mergedItems = mergeFollowedFeedItems([...state.perSiteGroups.values()]);
        renderSiteBar();
        renderCreatorBar();
        renderFeedGrid();
    };

    const recordCreators = (site, creators) => {
        for (const c of creators) {
            state.allCreators.push({
                siteId: site.id,
                siteName: site.name,
                id: c.id,
                handle: c.handle,
                name: c.name,
            });
        }
    };

    const siteLoaders = activeSites.map(async (site) => {
        try {
            if (site.id === 'wyvern') {
                const res = await fetchWyvernFeed({ nsfw: state.nsfw });
                if (gen !== state.gen || controller.signal.aborted) return;
                recordCreators(site, res.creators || []);
                state.perSiteGroups.set(site.id, {
                    providerId: site.id,
                    providerName: site.name,
                    items: res.items || [],
                });
                state.siteStatuses.set(site.id, {
                    status: 'done',
                    creatorCount: (res.creators || []).length,
                    itemCount: (res.items || []).length,
                    note: res.note,
                });
                rebuild();
                return;
            }

            let creators = [];
            if (site.id === 'chub') creators = await collectChubCreators();
            else if (site.id === 'botbooru') creators = await collectBotbooruCreators();
            else if (site.id === 'saucepan') creators = await collectSaucepanCreators();
            else if (site.id === 'pygmalion') creators = await collectPygmalionCreators();

            if (gen !== state.gen || controller.signal.aborted) return;
            recordCreators(site, creators);

            if (creators.length === 0) {
                state.perSiteGroups.set(site.id, { providerId: site.id, providerName: site.name, items: [] });
                state.siteStatuses.set(site.id, {
                    status: 'done',
                    creatorCount: 0,
                    itemCount: 0,
                    note: `No followed creators on ${site.name}`,
                });
                rebuild();
                return;
            }

            const capped = creators.slice(0, MAX_CREATORS_PER_SITE);
            // BotBooru has strict rate limits, so keep its concurrency at 1 (others up to MAX_CONCURRENCY).
            const siteConcurrency = site.id === 'botbooru' ? 1 : MAX_CONCURRENCY;
            const tasks = capped.map(creator => async () => {
                if (site.id === 'chub') return fetchChubCreatorCards(creator, { nsfw: state.nsfw });
                if (site.id === 'botbooru') return fetchBotbooruCreatorCards(creator, { nsfw: state.nsfw });
                if (site.id === 'saucepan') return fetchSaucepanCreatorCards(creator, { nsfw: state.nsfw });
                if (site.id === 'pygmalion') return fetchPygmalionCreatorCards(creator, { nsfw: state.nsfw });
                return [];
            });

            const settled = await runWithConcurrency(tasks, siteConcurrency, controller.signal);
            if (gen !== state.gen || controller.signal.aborted) return;

            const siteItems = [];
            for (const s of settled) {
                if (s?.status === 'fulfilled' && Array.isArray(s.value)) {
                    siteItems.push(...s.value);
                }
            }

            state.perSiteGroups.set(site.id, {
                providerId: site.id,
                providerName: site.name,
                items: siteItems,
            });
            state.siteStatuses.set(site.id, {
                status: 'done',
                creatorCount: creators.length,
                itemCount: siteItems.length,
            });
            rebuild();
        } catch (err) {
            if (gen !== state.gen) return;
            state.siteStatuses.set(site.id, {
                status: 'error',
                creatorCount: 0,
                itemCount: 0,
                error: err?.message || 'Failed to load',
            });
            rebuild();
        }
    });

    await Promise.allSettled(siteLoaders);
    if (gen === state.gen) {
        state.loading = false;
        syncToolbar();
        rebuild();
    }
}

// ========================================
// ACTIONS: BACKGROUND QUEUE & PREVIEW
// ========================================

function queueFeedItem(item, triggerBtn = null) {
    const registry = getRegistry();
    const provider = registry?.getProvider?.(item.providerId) || CoreAPI.getProvider?.(item.providerId);
    if (!provider?.importCharacter) {
        CoreAPI.showToast?.(`Cannot import from ${item.providerName}`, 'error');
        return { queued: false };
    }

    const withLore = supportsCompanionLorebooks(item.providerId);
    const args = getImportArgsForItem(item);
    const cardDesc = {
        key: String(item.id),
        identifier: String(args.identifier || item.id),
        name: item.name,
        creator: item.creator || '',
        raw: item.raw || { id: item.id, name: item.name },
    };

    const res = enqueueBackgroundImport({
        id: item.id,
        name: item.name,
        providerId: item.providerId,
        providerName: item.providerName,
        kind: 'card',
        descriptor: {
            providerId: item.providerId,
            card: cardDesc,
            includeCompanionLorebooks: withLore,
        },
        run: async () => {
            const result = await provider.importCharacter(args.identifier, args.hitData, args.options || {});
            if (!result?.success) {
                return { ok: false, error: result?.error || 'Import failed' };
            }
            if (triggerBtn && triggerBtn.isConnected) {
                triggerBtn.classList.remove('queued');
                triggerBtn.classList.add('done');
                triggerBtn.innerHTML = '<i class="fa-solid fa-check"></i> Imported';
            }
            CoreAPI.showToast?.(`Imported "${item.name}" (${item.providerName})`, 'success');
            if (withLore) {
                await enqueueCompanionLorebooksForCard(item.providerId, item.providerName, cardDesc, result.fileName);
            }
            return { ok: true, avatarFileName: result.fileName };
        },
        onComplete: () => {
            refreshLibraryLookup();
            renderFeedGrid();
        },
    });

    if (res.queued && triggerBtn) {
        triggerBtn.classList.add('queued');
        triggerBtn.innerHTML = '<i class="fa-solid fa-clock"></i> Queued';
    }
    return res;
}

async function openFeedItemPreview(item) {
    const registry = getRegistry();
    const provider = registry?.getProvider?.(item.providerId) || CoreAPI.getProvider?.(item.providerId);
    if (!provider || typeof provider.openPreview !== 'function') {
        if (item.url) window.open(item.url, '_blank', 'noopener,noreferrer');
        return;
    }

    closeFollowedCreatorsFeedModal();
    try {
        provider.browseView?.injectModals?.();
        const container = document.getElementById('onlineView');
        const filterContent = document.getElementById('onlineFilterContent');
        if (container && registry?.getActiveProviderId?.() !== item.providerId) {
            await registry.activateProvider(item.providerId, container, filterContent);
        }
        requestAnimationFrame(() => {
            try {
                provider.openPreview(item.raw);
            } catch {
                if (item.url) window.open(item.url, '_blank', 'noopener,noreferrer');
            }
        });
    } catch {
        if (item.url) window.open(item.url, '_blank', 'noopener,noreferrer');
    }
}

// ========================================
// PUBLIC ENTRYPOINTS
// ========================================

export function openFollowedCreatorsFeedModal() {
    const modal = ensureModal();
    if (!modal) return;
    modal.classList.remove('hidden');
    window.pushOverlayGuard?.();
    syncToolbar();
    loadFollowedFeed();
}

export function closeFollowedCreatorsFeedModal() {
    state.gen++;
    state.loading = false;
    try { state.controller?.abort(); } catch { /* ignore */ }
    document.getElementById('followedCreatorsFeedModal')?.classList.add('hidden');
}

if (typeof window !== 'undefined') {
    window.openFollowedCreatorsFeedModal = openFollowedCreatorsFeedModal;
    window.closeFollowedCreatorsFeedModal = closeFollowedCreatorsFeedModal;
}
