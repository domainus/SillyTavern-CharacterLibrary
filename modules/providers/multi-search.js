// Unified Multi-Site Search ("Search All")
// Searches across all enabled character providers in parallel, merges & optionally
// deduplicates results, supports native preview modals, and batch-imports selected cards.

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
    slugify,
    stripHtml,
} from './provider-utils.js';

import {
    getChubApiBase,
    getChubAvatarBase,
    getChubHeaders,
    extractNodes as extractChubNodes,
} from './chub/chub-api.js';
import {
    searchCards as searchCtCards,
    isCtSessionActive,
    getCtCharName,
    getAvatarUrl as getCtAvatarUrl,
    getCharacterPageUrl as getCtPageUrl,
    parseTags as parseCtTags,
} from './chartavern/chartavern-api.js';
import {
    WYVERN_API_BASE,
    getWyvernHeaders,
    getWyvernCharName,
    getAvatarUrl as getWyvernAvatarUrl,
    getCharacterPageUrl as getWyvernPageUrl,
} from './wyvern/wyvern-api.js';
import {
    searchCharacters as searchPygCharacters,
    getAvatarUrl as getPygAvatarUrl,
    getCharacterPageUrl as getPygPageUrl,
} from './pygmalion/pygmalion-api.js';
import {
    BOTBOORU_BASE,
    fetchBotbooruPosts,
    getBotbooruPreviewUrl,
    getBotbooruWriterTag,
} from './botbooru/botbooru-api.js';
import {
    JANNY_IMAGE_BASE,
    JANNY_SITE_BASE,
    meiliMultiSearch,
    resolveTagNames as resolveJannyTags,
} from './janny/janny-api.js';
import {
    fetchJanitoraiCharacters,
    resolveJanitoraiAvatarUrl,
    janitoraiCharacterUrl,
} from './janitorai/janitorai-api.js';
import {
    searchSaucepan,
    saucepanCompanionUrl,
} from './saucepan/saucepan-api.js';
import { searchSpicyCharacters } from './spicychat/spicychat-api.js';
import {
    fetchCvCards,
    cvThumbUrl,
    cvFullPath,
} from './charavault/charavault-api.js';
import {
    fetchRecentPublic as fetchDatacatRecentPublic,
    fetchDatacatCharacter,
    resolveDatacatAvatarUrl,
    resolveTagNames as resolveDatacatTags,
} from './datacat/datacat-api.js';
import { searchRisuCharacters, getRisuCharacterUrl } from './risurealm/risurealm-api.js';
import { searchAiccCards, getAiccCharacterUrl } from './aicharactercards/aicc-api.js';

// ========================================
// PURE TESTABLE MERGE & DEDUP UTILITIES
// ========================================

function normalizeTextSegment(raw) {
    if (!raw || typeof raw !== 'string') return '';
    return raw
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[\u200B-\u200D\uFEFF]/g, '')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim()
        .replace(/\s+/g, ' ');
}

/**
 * Compute a normalized deduplication key from character name and optional creator.
 * Strips diacritics, punctuation, leading `@`, and normalizes whitespace & case.
 * @param {string} name
 * @param {string} [creator]
 * @returns {string}
 */
export function normalizeSearchKey(name, creator = '') {
    const cleanName = normalizeTextSegment(String(name ?? ''));
    const cleanCreator = normalizeTextSegment(String(creator ?? '').replace(/^@+/, ''));
    if (cleanName && cleanCreator) return `${cleanName}::${cleanCreator}`;
    return cleanName || cleanCreator;
}

function parseTimestamp(val) {
    if (val == null || val === '') return 0;
    if (typeof val === 'number' && Number.isFinite(val)) {
        return val < 1e12 ? val * 1000 : val;
    }
    const ts = Date.parse(String(val));
    return Number.isFinite(ts) ? ts : 0;
}

function computePopularity(item) {
    const downloads = Math.max(0, Number(item.downloads) || 0);
    const likes = Math.max(0, Number(item.likes) || 0);
    return downloads + likes * 3;
}

function computeQualityScore(item, rank) {
    const pop = computePopularity(item);
    const rankScore = 1000 / (rank + 1);
    const popScore = Math.log10(pop + 1) * 28;
    const completeness =
        (item.avatarUrl ? 12 : 0) +
        (item.description ? 5 : 0) +
        ((Number(item.tokens) || 0) > 0 ? 4 : 0) +
        ((Array.isArray(item.tags) && item.tags.length > 0) ? 3 : 0);
    return rankScore * 0.55 + popScore + completeness;
}

function computeRelevanceScore(item, rank) {
    const pop = computePopularity(item);
    return 1000 / (rank + 1) + Math.log10(pop + 1) * 18;
}

/**
 * Merge normalized search results from multiple providers into a single sorted list.
 * When `dedupe: true`, groups items sharing the same normalized name (keeping the
 * highest-scored primary card and attaching `alsoOn: [{ providerId, providerName, url }]`).
 *
 * @param {Array<{ providerId: string, providerName: string, items: Array<Object> }>} perProviderResults
 * @param {{ sort?: 'relevance'|'popular'|'newest'|'name', dedupe?: boolean }} [options]
 * @returns {Array<Object>}
 */
export function mergeMultiSearchResults(perProviderResults, { sort = 'relevance', dedupe = false } = {}) {
    if (!Array.isArray(perProviderResults) || perProviderResults.length === 0) return [];

    const flat = [];
    for (const group of perProviderResults) {
        if (!group || !Array.isArray(group.items)) continue;
        const providerId = String(group.providerId || '');
        const providerName = String(group.providerName || providerId);

        group.items.forEach((rawItem, idx) => {
            if (!rawItem || typeof rawItem !== 'object') return;
            const item = {
                id: rawItem.id ?? '',
                providerId,
                providerName,
                name: String(rawItem.name || 'Unnamed'),
                creator: String(rawItem.creator || ''),
                description: String(rawItem.description || ''),
                avatarUrl: String(rawItem.avatarUrl || ''),
                tags: Array.isArray(rawItem.tags) ? rawItem.tags : [],
                tokens: Number(rawItem.tokens) || 0,
                likes: Number(rawItem.likes) || 0,
                downloads: Number(rawItem.downloads) || 0,
                nsfw: Boolean(rawItem.nsfw),
                url: String(rawItem.url || ''),
                createdAt: rawItem.createdAt ?? null,
                raw: rawItem.raw ?? rawItem,
                alsoOn: [],
                _rank: idx,
                _relevanceScore: computeRelevanceScore(rawItem, idx),
                _qualityScore: computeQualityScore(rawItem, idx),
                _popularity: computePopularity(rawItem),
                _timestamp: parseTimestamp(rawItem.createdAt),
            };
            flat.push(item);
        });
    }

    let merged;
    if (dedupe) {
        const groups = new Map();
        for (const item of flat) {
            const nameKey = normalizeSearchKey(item.name);
            const groupKey = nameKey || `__anon_${item.providerId}_${item.id}_${groups.size}`;
            let bucket = groups.get(groupKey);
            if (!bucket) {
                bucket = [];
                groups.set(groupKey, bucket);
            }
            bucket.push(item);
        }

        merged = [];
        for (const bucket of groups.values()) {
            if (bucket.length === 1) {
                merged.push(bucket[0]);
                continue;
            }
            // Pick highest-scored card as primary
            bucket.sort((a, b) => {
                if (b._qualityScore !== a._qualityScore) return b._qualityScore - a._qualityScore;
                if (b._popularity !== a._popularity) return b._popularity - a._popularity;
                return a._rank - b._rank;
            });
            const primary = { ...bucket[0], alsoOn: [] };
            const seenProviders = new Set([primary.providerId]);
            for (let i = 1; i < bucket.length; i++) {
                const alt = bucket[i];
                if (seenProviders.has(alt.providerId)) continue;
                seenProviders.add(alt.providerId);
                primary.alsoOn.push({
                    providerId: alt.providerId,
                    providerName: alt.providerName,
                    url: alt.url,
                });
            }
            // Promote best relevance score from the group so cross-site hits rank accurately
            primary._relevanceScore = Math.max(...bucket.map(x => x._relevanceScore));
            primary._timestamp = Math.max(...bucket.map(x => x._timestamp));
            merged.push(primary);
        }
    } else {
        merged = flat;
    }

    // Sort merged results
    const sorted = [...merged];
    switch (sort) {
        case 'popular':
            sorted.sort((a, b) => {
                if (b._popularity !== a._popularity) return b._popularity - a._popularity;
                return b._relevanceScore - a._relevanceScore;
            });
            break;
        case 'newest':
            sorted.sort((a, b) => {
                if (b._timestamp !== a._timestamp) return b._timestamp - a._timestamp;
                return b._relevanceScore - a._relevanceScore;
            });
            break;
        case 'name':
            sorted.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
            break;
        case 'relevance':
        default:
            sorted.sort((a, b) => {
                if (b._relevanceScore !== a._relevanceScore) return b._relevanceScore - a._relevanceScore;
                return b._popularity - a._popularity;
            });
            break;
    }

    return sorted.map(({ _rank, _relevanceScore, _qualityScore, _popularity, _timestamp, ...clean }) => clean);
}

// ========================================
// PROVIDER SEARCH ADAPTERS (11 sites)
// ========================================

const DEFAULT_PER_PROVIDER_LIMIT = 18;

export const MULTI_SEARCH_ADAPTERS = {
    chub: {
        id: 'chub',
        name: 'ChubAI',
        icon: 'fa-solid fa-fire',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const params = new URLSearchParams({
                first: String(limit),
                page: '1',
                nsfw: String(!!nsfw),
                nsfl: String(!!nsfw && CoreAPI.getSetting?.('chubAllowNsfl') === true),
                include_forks: 'true',
                venus: 'false',
                min_tokens: '50',
            });
            if (query) {
                params.set('search', query);
                params.set('sort', sort === 'newest' ? 'created_at' : (sort === 'popular' ? 'download_count' : 'default'));
            } else {
                params.set('sort', sort === 'newest' ? 'created_at' : 'star_count');
            }
            const resp = await fetchWithProxy(`${getChubApiBase()}/search?${params.toString()}`, {
                headers: getChubHeaders(true),
            });
            const data = await readJsonClassified(resp);
            const nodes = extractChubNodes(data);
            const avatarBase = getChubAvatarBase();
            return nodes.map(n => {
                const fullPath = String(n.fullPath || n.full_path || '');
                const creator = fullPath.includes('/') ? fullPath.split('/')[0] : (n.creator || '');
                const topics = Array.isArray(n.topics) ? n.topics : [];
                return {
                    id: fullPath || String(n.id || ''),
                    name: n.name || 'Unnamed',
                    creator,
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
        },
        getImportArgs(item) {
            const fullPath = item.raw?.fullPath || item.raw?.full_path || item.id;
            return { identifier: fullPath, hitData: item.raw, options: {} };
        },
    },

    chartavern: {
        id: 'chartavern',
        name: 'CharacterTavern',
        icon: 'fa-solid fa-beer-mug-empty',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const allowNsfw = Boolean(nsfw && isCtSessionActive());
            const ctSort = sort === 'newest' ? 'newest' : 'most_popular';
            const data = await searchCtCards({
                query,
                sort: ctSort,
                page: 1,
                limit,
                nsfw: allowNsfw,
            }, CoreAPI.apiRequest);
            const hits = Array.isArray(data?.hits) ? data.hits : [];
            return hits
                .filter(h => allowNsfw || !h.isNSFW)
                .map(h => {
                    const path = String(h.path || '');
                    return {
                        id: path || String(h.id || ''),
                        name: getCtCharName(h),
                        creator: h.author_username || h.author || (path.includes('/') ? path.split('/')[0] : ''),
                        description: h.tagline || h.pageDescription || h.description || '',
                        avatarUrl: path ? getCtAvatarUrl(path) : '',
                        tags: parseCtTags(h.tags),
                        tokens: Number(h.totalTokens ?? h.tokens ?? 0) || 0,
                        likes: Number(h.likes ?? 0) || 0,
                        downloads: Number(h.downloads ?? 0) || 0,
                        nsfw: Boolean(h.isNSFW),
                        createdAt: h.createdAt || h.created_at || null,
                        url: path ? getCtPageUrl(path) : 'https://character-tavern.com',
                        raw: h,
                    };
                });
        },
        getImportArgs(item) {
            return { identifier: item.raw?.path || item.id, hitData: item.raw, options: {} };
        },
    },

    wyvern: {
        id: 'wyvern',
        name: 'Wyvern',
        icon: 'fa-solid fa-dragon',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const params = new URLSearchParams({
                limit: String(limit),
                page: '1',
            });
            if (query) {
                params.set('q', query);
            } else {
                params.set('sort', sort === 'newest' ? 'created_at' : 'popular');
                params.set('order', 'DESC');
            }
            if (!nsfw) params.set('rating', 'none');
            const headers = getWyvernHeaders(!!nsfw && !!CoreAPI.getSetting?.('wyvernToken'));
            const resp = await fetchWithProxy(`${WYVERN_API_BASE}/exploreSearch/characters?${params.toString()}`, {
                method: 'GET',
                headers,
            });
            const data = await readJsonClassified(resp);
            const nodes = Array.isArray(data?.results) ? data.results : (Array.isArray(data?.characters) ? data.characters : []);
            return nodes.map(n => ({
                id: String(n.id || ''),
                name: getWyvernCharName(n),
                creator: n.creator?.displayName || n.creator?.username || '',
                description: n.tagline || n.description || n.creator_notes || '',
                avatarUrl: getWyvernAvatarUrl(n),
                tags: Array.isArray(n.tags) ? n.tags : [],
                tokens: Number(n.token_count ?? n.tokens ?? 0) || 0,
                likes: Number(n.statistics_record?.likes ?? n.votes ?? 0) || 0,
                downloads: Number(n.statistics_record?.messages ?? n.statistics_record?.views ?? 0) || 0,
                nsfw: Boolean(n.rating && n.rating !== 'none'),
                createdAt: n.created_at || n.createdAt || null,
                url: getWyvernPageUrl(n.id),
                raw: n,
            }));
        },
        getImportArgs(item) {
            return { identifier: item.raw?.id || item.id, hitData: item.raw, options: {} };
        },
    },

    pygmalion: {
        id: 'pygmalion',
        name: 'Pygmalion',
        icon: 'fa-solid fa-comments',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const token = nsfw ? (CoreAPI.getSetting?.('pygmalionToken') || undefined) : undefined;
            const data = await searchPygCharacters({
                query,
                orderBy: sort === 'newest' ? 'approved_at' : 'downloads',
                orderDescending: true,
                includeSensitive: Boolean(nsfw && token),
                token,
                pageSize: limit,
                page: 0,
            });
            const hits = Array.isArray(data?.characters) ? data.characters : [];
            return hits.map(h => {
                const owner = h.owner || {};
                const tags = Array.isArray(h.tags)
                    ? h.tags.map(t => (typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean)
                    : [];
                return {
                    id: String(h.id || ''),
                    name: h.displayName || h.name || 'Unnamed',
                    creator: owner.username || owner.displayName || '',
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
        },
        getImportArgs(item) {
            return { identifier: item.raw?.id || item.id, hitData: item.raw, options: {} };
        },
    },

    botbooru: {
        id: 'botbooru',
        name: 'BotBooru',
        icon: 'fa-solid fa-robot',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const bbSort = sort === 'newest' ? 'latest' : (sort === 'popular' ? 'downloads' : 'favorites');
            const data = await fetchBotbooruPosts({
                q: query,
                sort: bbSort,
                sfwOnly: !nsfw,
                limit,
                offset: 0,
            });
            const posts = Array.isArray(data?.posts) ? data.posts : [];
            return posts.map(post => {
                const tags = Array.isArray(post.tags)
                    ? post.tags.map(t => (typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean)
                    : [];
                return {
                    id: String(post.id || ''),
                    name: post.character_name || post.name || 'Unnamed',
                    creator: getBotbooruWriterTag(post) || post.uploader_name || '',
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
        },
        getImportArgs(item) {
            return { identifier: String(item.raw?.id ?? item.id), hitData: item.raw, options: {} };
        },
    },

    jannyai: {
        id: 'jannyai',
        name: 'JannyAI',
        icon: 'fa-solid fa-bolt',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const sortArr = sort === 'newest'
                ? ['createdAt:desc']
                : (sort === 'popular' ? ['totalChat:desc'] : []);
            const data = await meiliMultiSearch({
                search: query,
                page: 1,
                limit,
                filters: nsfw ? [] : ['isNsfw = false'],
                sort: sortArr,
            });
            const hits = data?.results?.[0]?.hits || [];
            return hits.map(hit => {
                const id = String(hit.id || '');
                const slug = slugify(hit.name || 'character') || 'character';
                return {
                    id,
                    name: hit.name || 'Unnamed',
                    creator: hit.creatorUsername || hit.creatorName || '',
                    description: stripHtml(hit.description || ''),
                    avatarUrl: hit.avatar ? `${JANNY_IMAGE_BASE}${hit.avatar}` : '',
                    tags: resolveJannyTags(hit.tagIds),
                    tokens: Number(hit.totalToken ?? hit.permanentToken ?? 0) || 0,
                    likes: Number(hit.totalChat ?? 0) || 0,
                    downloads: Number(hit.totalMessage ?? hit.totalChat ?? 0) || 0,
                    nsfw: Boolean(hit.isNsfw),
                    createdAt: hit.createdAt || null,
                    url: `${JANNY_SITE_BASE}/characters/${id}_character-${slug}`,
                    raw: hit,
                };
            });
        },
        getImportArgs(item) {
            const id = String(item.raw?.id ?? item.id);
            const slug = slugify(item.raw?.name || item.name || 'character') || 'character';
            return { identifier: `${id}_character-${slug}`, hitData: item.raw, options: {} };
        },
    },

    janitorai: {
        id: 'janitorai',
        name: 'JanitorAI',
        icon: 'fa-solid fa-broom',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const jSort = sort === 'newest'
                ? 'latest'
                : (sort === 'popular' ? 'popular' : (query ? 'relevance' : 'popular'));
            const data = await fetchJanitoraiCharacters({
                search: query,
                page: 1,
                sort: jSort,
                mode: nsfw ? 'all' : 'sfw',
            });
            const chars = (data?.characters || []).slice(0, limit);
            return chars.map(hit => {
                const id = String(hit.character_id || hit.id || '');
                const tags = Array.isArray(hit.tags)
                    ? hit.tags.map(t => (typeof t === 'string' ? t : (t?.name || ''))).filter(Boolean)
                    : [];
                return {
                    id,
                    name: hit.name || 'Unnamed',
                    creator: hit.creator_name || '',
                    description: stripHtml(hit.description || ''),
                    avatarUrl: resolveJanitoraiAvatarUrl(hit, { width: 320 }) || '',
                    tags,
                    tokens: Number(hit.totalTokens ?? hit.total_tokens ?? 0) || 0,
                    likes: Number(hit.chat_count ?? 0) || 0,
                    downloads: Number(hit.message_count ?? hit.chat_count ?? 0) || 0,
                    nsfw: Boolean(hit.is_nsfw || hit.isNsfw),
                    createdAt: hit.created_at || hit.createdAt || null,
                    url: janitoraiCharacterUrl(id, hit.name),
                    raw: hit,
                };
            });
        },
        getImportArgs(item) {
            const id = String(item.raw?.character_id || item.raw?.id || item.id);
            return { identifier: id, hitData: item.raw, options: { requireDefinition: true } };
        },
    },

    saucepan: {
        id: 'saucepan',
        name: 'Saucepan',
        icon: 'fa-solid fa-utensils',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const spSort = sort === 'newest'
                ? 'saucepan_new'
                : (sort === 'popular' ? 'saucepan_popular' : 'saucepan_trending');
            const data = await searchSaucepan({
                search: query,
                page: 1,
                limit,
                sort: spSort,
                nsfw: !!nsfw,
            });
            const chars = Array.isArray(data?.characters) ? data.characters : [];
            return chars.map(hit => {
                const id = String(hit.character_id || hit.id || '');
                return {
                    id,
                    name: hit.name || hit.display_name || 'Unnamed',
                    creator: hit.creator_name || '',
                    description: hit.description || '',
                    avatarUrl: hit.avatar || '',
                    tags: Array.isArray(hit.tags) ? hit.tags : [],
                    tokens: Number(hit.totalTokens ?? 0) || 0,
                    likes: Number(hit.favorite_count ?? 0) || 0,
                    downloads: Number(hit.chat_count ?? hit.message_count ?? 0) || 0,
                    nsfw: Boolean(hit.isNsfw),
                    createdAt: hit.createdAt || null,
                    url: saucepanCompanionUrl(id),
                    raw: hit,
                };
            });
        },
        getImportArgs(item) {
            const id = String(item.raw?.character_id || item.raw?.id || item.id);
            return { identifier: id, hitData: item.raw, options: {} };
        },
    },

    spicychat: {
        id: 'spicychat',
        name: 'SpicyChat',
        icon: 'fa-solid fa-pepper-hot',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const scSort = sort === 'newest'
                ? 'newest'
                : (sort === 'popular' ? 'popular' : 'trending');
            const data = await searchSpicyCharacters({
                query,
                page: 1,
                perPage: Math.min(limit, 48),
                nsfw: !!nsfw,
                sort: scSort,
            });
            const hits = Array.isArray(data?.hits) ? data.hits : [];
            return hits.map(hit => ({
                id: String(hit.id || ''),
                name: hit.name || 'Unnamed',
                creator: hit.creator || '',
                description: hit.title || '',
                avatarUrl: hit.avatar || '',
                tags: Array.isArray(hit.tags) ? hit.tags : [],
                tokens: 0,
                likes: 0,
                downloads: Number(hit.messages ?? 0) || 0,
                nsfw: Boolean(hit.isNsfw),
                createdAt: null,
                url: hit.url || `https://spicychat.ai/chatbot/${encodeURIComponent(hit.id || '')}`,
                raw: hit,
            }));
        },
        getImportArgs(item) {
            return { identifier: item.raw?.id || item.id, hitData: item.raw, options: {} };
        },
    },

    charavault: {
        id: 'charavault',
        name: 'CharaVault',
        icon: 'fa-solid fa-vault',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const cvSort = sort === 'newest' ? 'newest' : 'most_downloaded';
            const data = await fetchCvCards({
                q: query,
                nsfw: nsfw ? null : false,
                sort: cvSort,
                limit,
                offset: 0,
            });
            const results = Array.isArray(data?.results) ? data.results : [];
            return results.map(entry => {
                const fullPath = entry.fullPath || cvFullPath(entry.folder || 'cards', entry.file || '');
                const folder = entry.folder || 'cards';
                const file = entry.file || '';
                const enriched = { ...entry, fullPath };
                return {
                    id: fullPath,
                    name: entry.name || 'Unnamed',
                    creator: entry.creator || '',
                    description: entry.description_preview || entry.description || '',
                    avatarUrl: file ? cvThumbUrl(folder, file) : '',
                    tags: Array.isArray(entry.tags) ? entry.tags : [],
                    tokens: Number(entry.token_count ?? 0) || 0,
                    likes: Number(entry.rating_count ?? 0) || 0,
                    downloads: Number(entry.download_count ?? 0) || 0,
                    nsfw: Boolean(entry.nsfw),
                    createdAt: entry.indexed_at || entry.created_at || null,
                    url: file
                        ? `https://charavault.net/cards/preview/${encodeURIComponent(folder)}/${encodeURIComponent(file)}`
                        : 'https://charavault.net',
                    raw: enriched,
                };
            });
        },
        getImportArgs(item) {
            return { identifier: item.raw?.fullPath || item.id, hitData: item.raw, options: {} };
        },
    },

    datacat: {
        id: 'datacat',
        name: 'DataCat',
        icon: 'fa-solid fa-cat',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const data = await fetchDatacatRecentPublic({
                limit,
                offset: 0,
                search: query,
                sortBy: sort === 'popular' ? 'score' : '',
            });
            const chars = Array.isArray(data?.characters) ? data.characters : [];
            return chars
                .filter(hit => nsfw || !(hit.is_nsfw || hit.isNsfw))
                .map(hit => {
                    const id = String(hit.character_id || hit.characterId || hit.id || '');
                    return {
                        id,
                        name: hit.name || 'Unnamed',
                        creator: hit.creator_name || hit.creatorName || '',
                        description: stripHtml(hit.description || ''),
                        avatarUrl: resolveDatacatAvatarUrl(hit, { width: 320 }) || '',
                        tags: resolveDatacatTags(hit.tags),
                        tokens: Number(hit.total_tokens ?? hit.totalTokens ?? 0) || 0,
                        likes: Number(hit.chat_count ?? hit.chatCount ?? 0) || 0,
                        downloads: Number(hit.message_count ?? hit.chat_count ?? 0) || 0,
                        nsfw: Boolean(hit.is_nsfw || hit.isNsfw),
                        createdAt: hit.created_at || hit.createdAt || null,
                        url: `https://datacat.run/characters/${id}`,
                        raw: hit,
                    };
                });
        },
        async resolveImportArgs(item) {
            const id = String(item.raw?.character_id || item.raw?.characterId || item.raw?.id || item.id);
            const sourceKind = item.raw?.primary_content_source_kind === 'saucepan' ? 'saucepan' : 'janitor';
            const character = item.raw?._fullCharacter || await fetchDatacatCharacter(id, sourceKind).catch(() => null);
            if (!character) throw new Error('Full DataCat character not yet cached');
            return { identifier: id, hitData: character, options: {} };
        },
    },

    risurealm: {
        id: 'risurealm',
        name: 'RisuRealm',
        icon: 'fa-solid fa-gem',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const rrSort = sort === 'newest' ? 'latest' : (sort === 'popular' ? 'download' : 'recommend');
            const res = await searchRisuCharacters({ page: 1, sort: rrSort, query, nsfw });
            const cards = Array.isArray(res?.cards) ? res.cards.slice(0, limit) : [];
            return cards.map(c => ({
                id: String(c.id || ''),
                name: c.name || 'Unnamed',
                creator: c.authorname || '',
                description: stripHtml(c.desc || ''),
                avatarUrl: c.avatarUrl || '',
                tags: Array.isArray(c.tags) ? c.tags : [],
                tokens: 0,
                likes: 0,
                downloads: Number(c.downloads ?? c.download ?? 0) || 0,
                nsfw: Boolean(c.nsfw),
                createdAt: c.date ? c.date * 1000 : null,
                url: getRisuCharacterUrl(c.id),
                raw: c,
            }));
        },
        getImportArgs(item) {
            return { identifier: String(item.raw?.id || item.id), hitData: item.raw, options: {} };
        },
    },

    aicharactercards: {
        id: 'aicharactercards',
        name: 'AICharacterCards',
        icon: 'fa-solid fa-id-card',
        async search({ query = '', sort = 'relevance', nsfw = false, limit = DEFAULT_PER_PROVIDER_LIMIT } = {}) {
            const aiccSort = sort === 'newest' ? 'newest' : (sort === 'popular' ? 'downloads' : 'newest');
            const res = await searchAiccCards({ page: 1, limit, query, sort: aiccSort, nsfw });
            const cards = Array.isArray(res?.cards) ? res.cards : [];
            return cards.map(c => ({
                id: String(c.id || ''),
                name: c.name || c.title || 'Unnamed',
                creator: c.creator || c.author || '',
                description: stripHtml(c.excerpt || c.description || ''),
                avatarUrl: c.avatarUrl || '',
                tags: Array.isArray(c.tags) ? c.tags : [],
                tokens: Number(c.tokenCount ?? 0) || 0,
                likes: Number(c.ratingCount ?? 0) || 0,
                downloads: Number(c.downloadCount ?? 0) || 0,
                nsfw: Boolean(c.isNsfw),
                createdAt: c.createdAt || null,
                url: getAiccCharacterUrl(c.id),
                raw: c,
            }));
        },
        getImportArgs(item) {
            return { identifier: String(item.raw?.id || item.id), hitData: item.raw, options: {} };
        },
    },
};

// ========================================
// MODAL STATE & HELPERS
// ========================================

const PER_PROVIDER_TIMEOUT_MS = 20000;

const state = {
    query: '',
    sort: 'relevance',
    nsfw: false,
    dedupe: false,
    enabledProviders: new Set(),
    availableProviders: [], // [{ id, name, icon, iconUrl }]
    providerStatuses: new Map(), // pid -> { status: 'loading'|'done'|'error', count: number, error?: string }
    perProviderResults: new Map(), // pid -> { providerId, providerName, items }
    mergedItems: [],
    selectedKeys: new Set(), // `${providerId}::${id}`
    lastSelectedIndex: -1,
    gen: 0,
    batchImporting: false,
    batchCancelled: false,
    libraryNameSet: new Set(),
    libraryProviderKeys: new Set(),
};

function esc(str) {
    if (CoreAPI.escapeHtml) return CoreAPI.escapeHtml(String(str ?? ''));
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function itemSelectionKey(item) {
    return `${item.providerId}::${item.id}`;
}

function getInterCardDelay(providerId) {
    if (providerId === 'botbooru') return 2500;
    if (providerId === 'janitorai') return 2000;
    return 400;
}

function withTimeout(promise, ms, label) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms);
    });
    return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function getRegistry() {
    return ProviderRegistry || (typeof window !== 'undefined' ? window.ProviderRegistry : null);
}

function refreshLibraryLookup() {
    state.libraryNameSet.clear();
    state.libraryProviderKeys.clear();
    const chars = CoreAPI.getAllCharacters?.() || [];
    const registry = getRegistry();
    for (const c of chars) {
        if (!c) continue;
        const nameKey = normalizeSearchKey(c.name || '');
        if (nameKey) state.libraryNameSet.add(nameKey);
        const link = registry?.getLinkInfo?.(c);
        if (link?.providerId) {
            if (link.id != null) state.libraryProviderKeys.add(`${link.providerId}::${String(link.id).toLowerCase()}`);
            if (link.fullPath) state.libraryProviderKeys.add(`${link.providerId}::${String(link.fullPath).toLowerCase()}`);
        }
    }
}

function isItemInLibrary(item) {
    const idKey = `${item.providerId}::${String(item.id || '').toLowerCase()}`;
    if (state.libraryProviderKeys.has(idKey)) return true;
    const nameKey = normalizeSearchKey(item.name || '');
    return Boolean(nameKey && state.libraryNameSet.has(nameKey));
}

function collectAvailableProviders() {
    const registry = getRegistry();
    const viewProviders = registry?.getViewProviders?.() || [];
    const list = [];
    const seen = new Set();

    for (const p of viewProviders) {
        if (!p?.id || !MULTI_SEARCH_ADAPTERS[p.id] || seen.has(p.id)) continue;
        seen.add(p.id);
        list.push({
            id: p.id,
            name: p.name || MULTI_SEARCH_ADAPTERS[p.id].name,
            icon: p.icon || MULTI_SEARCH_ADAPTERS[p.id].icon,
            iconUrl: p.iconUrl || null,
        });
    }

    if (list.length === 0) {
        for (const adapter of Object.values(MULTI_SEARCH_ADAPTERS)) {
            list.push({ id: adapter.id, name: adapter.name, icon: adapter.icon, iconUrl: null });
        }
    }

    return list;
}

// ========================================
// CSS & MODAL CONSTRUCTION
// ========================================

function ensureCssLoaded() {
    if (typeof document === 'undefined') return;
    if (document.querySelector('link[href*="multi-search.css"]')) return;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = new URL('./multi-search.css', import.meta.url).href;
    document.head.appendChild(link);
}

function ensureModal() {
    ensureCssLoaded();
    let modal = document.getElementById('multiSiteSearchModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'multiSiteSearchModal';
    modal.className = 'modal-overlay hidden';
    modal.innerHTML = `
        <div class="modal-glass ms-modal-shell">
            <div class="ms-header">
                <div class="ms-title-row">
                    <h3><i class="fa-solid fa-magnifying-glass-plus"></i> Search All Sites</h3>
                    <span class="ms-subtitle">Search across enabled character hubs in parallel</span>
                </div>
                <button type="button" class="modal-close-btn" id="msCloseBtn" title="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>

            <div class="ms-toolbar">
                <div class="ms-search-wrap">
                    <i class="fa-solid fa-magnifying-glass"></i>
                    <input type="search" id="msSearchInput" placeholder="Search characters across sites (name, tag, creator)..." autocomplete="off">
                    <button type="button" class="glass-btn icon-only" id="msSearchBtn" title="Search all selected sites">
                        <i class="fa-solid fa-arrow-right"></i>
                    </button>
                </div>

                <select id="msSortSelect" class="ms-sort-select" title="Sort merged results">
                    <option value="relevance">Relevance</option>
                    <option value="popular">Most Popular</option>
                    <option value="newest">Newest</option>
                    <option value="name">Name A–Z</option>
                </select>

                <button type="button" class="glass-btn ms-toggle-btn ms-nsfw-btn" id="msNsfwBtn" title="Toggle NSFW results">
                    <i class="fa-solid fa-shield"></i> <span>SFW</span>
                </button>

                <button type="button" class="glass-btn ms-toggle-btn ms-dedupe-btn" id="msDedupeBtn" title="Group matching character names across sites">
                    <i class="fa-solid fa-layer-group"></i> <span>Group Duplicates</span>
                </button>

                <button type="button" class="glass-btn ms-toggle-btn ms-antislop-btn" id="msAntiSlopBtn" title="Configure Anti-Slop low-quality bot filter">
                    <i class="fa-solid fa-shield-virus"></i> <span>Anti-Slop</span>
                </button>
            </div>

            <div class="ms-provider-bar" id="msProviderBar"></div>
            <div class="ms-status-strip hidden" id="msStatusStrip"></div>

            <div class="ms-body" id="msBody">
                <div class="ms-grid" id="msGrid"></div>
            </div>

            <div class="ms-batch-bar hidden" id="msBatchBar">
                <div class="ms-batch-info">
                    <span id="msBatchCount">0 selected</span>
                    <span class="ms-batch-progress" id="msBatchProgress"></span>
                </div>
                <div class="ms-batch-actions">
                    <button type="button" class="glass-btn" id="msSelectAllBtn">Select All</button>
                    <button type="button" class="glass-btn" id="msClearSelectionBtn">Clear</button>
                    <button type="button" class="glass-btn primary" id="msBatchImportBtn">
                        <i class="fa-solid fa-download"></i> <span>Import Selected (0)</span>
                    </button>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    // Mousedown-origin backdrop close
    let downOnBackdrop = false;
    modal.addEventListener('mousedown', (e) => { downOnBackdrop = (e.target === modal); });
    modal.addEventListener('click', (e) => {
        if (downOnBackdrop && e.target === modal) closeMultiSiteSearchModal();
        downOnBackdrop = false;
    });

    document.getElementById('msCloseBtn')?.addEventListener('click', closeMultiSiteSearchModal);

    // Search trigger
    const input = document.getElementById('msSearchInput');
    const triggerSearch = () => {
        state.query = (input?.value || '').trim();
        runMultiSearch();
    };
    document.getElementById('msSearchBtn')?.addEventListener('click', triggerSearch);
    input?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            triggerSearch();
        }
    });

    // Sort change
    document.getElementById('msSortSelect')?.addEventListener('change', (e) => {
        state.sort = e.target.value || 'relevance';
        rebuildAndRenderGrid();
    });

    // NSFW toggle
    document.getElementById('msNsfwBtn')?.addEventListener('click', () => {
        state.nsfw = !state.nsfw;
        syncToolbarButtons();
        if (state.perProviderResults.size > 0 || state.query) {
            runMultiSearch();
        }
    });

    // Group Duplicates toggle
    document.getElementById('msDedupeBtn')?.addEventListener('click', () => {
        state.dedupe = !state.dedupe;
        syncToolbarButtons();
        rebuildAndRenderGrid();
    });

    // Anti-Slop filter popover
    document.getElementById('msAntiSlopBtn')?.addEventListener('click', (e) => {
        toggleAntiSlopPopover(e.currentTarget);
    });
    window.addEventListener('cl-antislop-changed', () => {
        const modalEl = document.getElementById('multiSiteSearchModal');
        if (modalEl && !modalEl.classList.contains('hidden')) {
            syncToolbarButtons();
            renderGrid();
        }
    });

    // Provider filter chip delegation
    document.getElementById('msProviderBar')?.addEventListener('click', (e) => {
        const mini = e.target.closest('.ms-chip-mini-btn');
        if (mini) {
            const action = mini.dataset.action;
            if (action === 'all') {
                state.enabledProviders = new Set(state.availableProviders.map(p => p.id));
            } else if (action === 'none') {
                state.enabledProviders.clear();
            }
            renderProviderChips();
            rebuildAndRenderGrid();
            return;
        }

        const chip = e.target.closest('.ms-provider-chip');
        if (!chip) return;
        const pid = chip.dataset.provider;
        if (!pid) return;
        if (state.enabledProviders.has(pid)) {
            state.enabledProviders.delete(pid);
        } else {
            state.enabledProviders.add(pid);
        }
        renderProviderChips();
        rebuildAndRenderGrid();
    });

    // Grid click delegation (checkbox toggle, alsoOn link, native preview)
    document.getElementById('msGrid')?.addEventListener('click', (e) => {
        // Allow external alsoOn pill clicks without opening preview
        if (e.target.closest('.ms-also-on-pill')) {
            e.stopPropagation();
            return;
        }

        const card = e.target.closest('.ms-card');
        if (!card) return;
        const idx = Number(card.dataset.idx);
        const item = state.mergedItems[idx];
        if (!item) return;

        // 1-click background download button
        const bgBtn = e.target.closest('.ms-card-bg-dl-btn');
        if (bgBtn) {
            e.preventDefault();
            e.stopPropagation();
            queueMultiSearchItem(item, bgBtn);
            return;
        }

        // Checkbox button or Shift/Ctrl/Meta click toggles batch selection
        const selectBtn = e.target.closest('.ms-card-select-btn');
        if (selectBtn || e.shiftKey || e.ctrlKey || e.metaKey) {
            e.preventDefault();
            e.stopPropagation();
            toggleCardSelection(idx, e.shiftKey);
            return;
        }

        openItemPreview(item);
    });

    // Batch bar actions
    document.getElementById('msSelectAllBtn')?.addEventListener('click', () => {
        for (const item of state.mergedItems) {
            state.selectedKeys.add(itemSelectionKey(item));
        }
        syncSelectionVisuals();
    });

    document.getElementById('msClearSelectionBtn')?.addEventListener('click', () => {
        state.selectedKeys.clear();
        state.lastSelectedIndex = -1;
        syncSelectionVisuals();
    });

    document.getElementById('msBatchImportBtn')?.addEventListener('click', () => {
        if (state.batchImporting) {
            state.batchCancelled = true;
            const prog = document.getElementById('msBatchProgress');
            if (prog) prog.textContent = 'Cancelling after current card...';
            return;
        }
        runMultiSearchBatchImport();
    });

    window.registerOverlay?.({
        id: 'multiSiteSearchModal',
        tier: 4,
        close: () => closeMultiSiteSearchModal(),
        visible: (el) => !el.classList.contains('hidden'),
    });

    return modal;
}

// ========================================
// RENDERING
// ========================================

function syncToolbarButtons() {
    const nsfwBtn = document.getElementById('msNsfwBtn');
    if (nsfwBtn) {
        nsfwBtn.classList.toggle('active', state.nsfw);
        nsfwBtn.innerHTML = state.nsfw
            ? '<i class="fa-solid fa-fire"></i> <span>NSFW On</span>'
            : '<i class="fa-solid fa-shield"></i> <span>SFW</span>';
    }
    const dedupeBtn = document.getElementById('msDedupeBtn');
    if (dedupeBtn) {
        dedupeBtn.classList.toggle('active', state.dedupe);
    }
    const sortSel = document.getElementById('msSortSelect');
    if (sortSel && sortSel.value !== state.sort) {
        sortSel.value = state.sort;
    }
}

function renderProviderChips() {
    const bar = document.getElementById('msProviderBar');
    if (!bar) return;
    const chipsHtml = state.availableProviders.map(p => {
        const active = state.enabledProviders.has(p.id);
        const iconHtml = p.iconUrl
            ? `<img class="ms-provider-chip-icon" src="${esc(p.iconUrl)}" alt="" onerror="this.style.display='none'">`
            : `<i class="${esc(p.icon)}"></i>`;
        return `
            <button type="button" class="ms-provider-chip${active ? ' active' : ''}" data-provider="${esc(p.id)}" aria-pressed="${active}">
                ${iconHtml}
                <span>${esc(p.name)}</span>
            </button>
        `;
    }).join('');

    bar.innerHTML = `
        ${chipsHtml}
        <div class="ms-provider-chip-actions">
            <button type="button" class="ms-chip-mini-btn" data-action="all">All</button>
            <button type="button" class="ms-chip-mini-btn" data-action="none">None</button>
        </div>
    `;
}

function renderStatusStrip() {
    const strip = document.getElementById('msStatusStrip');
    if (!strip) return;
    if (state.providerStatuses.size === 0) {
        strip.classList.add('hidden');
        strip.innerHTML = '';
        return;
    }
    strip.classList.remove('hidden');

    const pills = [];
    let pendingCount = 0;
    for (const p of state.availableProviders) {
        const st = state.providerStatuses.get(p.id);
        if (!st) continue;
        if (st.status === 'loading') {
            pendingCount++;
            pills.push(`<span class="ms-status-pill loading"><i class="fa-solid fa-spinner fa-spin"></i> ${esc(p.name)}</span>`);
        } else if (st.status === 'error') {
            pills.push(`<span class="ms-status-pill error" title="${esc(st.error || 'Search failed')}"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(p.name)}</span>`);
        } else {
            const cls = st.count > 0 ? 'done' : 'empty';
            pills.push(`<span class="ms-status-pill ${cls}"><i class="fa-solid fa-check"></i> ${esc(p.name)}: ${st.count}</span>`);
        }
    }

    const totalShown = state.mergedItems.length;
    const summaryText = pendingCount > 0
        ? `${totalShown} result${totalShown === 1 ? '' : 's'} so far (${pendingCount} searching...)`
        : `${totalShown} result${totalShown === 1 ? '' : 's'}${state.dedupe ? ' (deduped)' : ''}`;

    strip.innerHTML = `${pills.join('')}<span class="ms-status-summary">${esc(summaryText)}</span>`;
}

function rebuildAndRenderGrid() {
    const activeGroups = [];
    for (const [pid, group] of state.perProviderResults) {
        if (state.enabledProviders.has(pid)) {
            activeGroups.push(group);
        }
    }
    state.mergedItems = mergeMultiSearchResults(activeGroups, {
        sort: state.sort,
        dedupe: state.dedupe,
    });
    renderStatusStrip();
    renderGrid();
    syncBatchBar();
}

function renderGrid() {
    const grid = document.getElementById('msGrid');
    if (!grid) return;

    const anyLoading = [...state.providerStatuses.values()].some(s => s.status === 'loading');

    if (state.mergedItems.length === 0) {
        if (anyLoading) {
            grid.innerHTML = `
                <div class="ms-empty">
                    <i class="fa-solid fa-spinner fa-spin"></i>
                    <p>Searching across selected character sites...</p>
                </div>`;
            return;
        }
        if (state.providerStatuses.size === 0) {
            grid.innerHTML = `
                <div class="ms-empty">
                    <i class="fa-solid fa-magnifying-glass-plus"></i>
                    <p>Enter a search query (or press Enter for trending picks) to search across all selected sites at once.</p>
                </div>`;
            return;
        }
        grid.innerHTML = `
            <div class="ms-empty">
                <i class="fa-solid fa-ghost"></i>
                <p>No characters matched your search across the selected sites.</p>
            </div>`;
        return;
    }

    const cfg = getAntiSlopConfig();
    const revealTemp = isAntiSlopRevealTemp();
    let slopFlagged = 0;

    grid.innerHTML = state.mergedItems.map((item, idx) => {
        const key = itemSelectionKey(item);
        const selected = state.selectedKeys.has(key);
        const inLib = isItemInLibrary(item);
        const q = cfg.mode !== 'off'
            ? assessCardQuality({
                name: item.name,
                description: item.description,
                creator: item.creator,
                tags: item.tags,
                tokens: item.tokens,
                likes: item.likes,
                downloads: item.downloads,
                inLibrary: inLib,
                missingAvatar: !item.avatarUrl,
            }, cfg)
            : null;
        if (q?.isSlop) slopFlagged++;
        const isHidden = Boolean(q?.isSlop && cfg.mode === 'hide' && !revealTemp);
        const isDimmed = Boolean(q?.isSlop && (cfg.mode === 'dim' || revealTemp));
        const qualityBadgeHtml = (q && (cfg.showBadges || isDimmed))
            ? `<span class="cl-quality-badge grade-${q.grade}" title="${esc(q.reasons.length ? `Low quality (${q.score}/100): ${q.reasons.join(' · ')}` : `Quality score: ${q.score}/100`)}">${q.isSlop ? `<i class="fa-solid fa-filter"></i> ${q.score}` : `Q:${q.score}`}</span>`
            : '';
        const stats = [];
        if (item.tokens > 0) stats.push(`<span class="ms-card-stat" title="Tokens"><i class="fa-solid fa-coins"></i> ${formatNumber(item.tokens)}</span>`);
        if (item.downloads > 0) stats.push(`<span class="ms-card-stat" title="Downloads / Chats"><i class="fa-solid fa-download"></i> ${formatNumber(item.downloads)}</span>`);
        if (item.likes > 0) stats.push(`<span class="ms-card-stat" title="Likes / Stars"><i class="fa-solid fa-heart"></i> ${formatNumber(item.likes)}</span>`);

        const tagsHtml = (item.tags || []).slice(0, 3).map(t =>
            `<span class="ms-card-tag" title="${esc(t)}">${esc(t)}</span>`
        ).join('');

        const alsoOnHtml = item.alsoOn?.length
            ? `<div class="ms-also-on">
                    <span class="ms-also-on-label">Also on:</span>
                    ${item.alsoOn.map(a => a.url
                        ? `<a class="ms-also-on-pill" href="${esc(a.url)}" target="_blank" rel="noopener noreferrer" title="Open on ${esc(a.providerName)}">${esc(a.providerName)}</a>`
                        : `<span class="ms-also-on-pill">${esc(a.providerName)}</span>`
                    ).join('')}
               </div>`
            : '';

        return `
            <div class="ms-card${selected ? ' ms-card-selected' : ''}${isHidden ? ' cl-slop-hidden' : ''}${isDimmed ? ' cl-slop-dimmed' : ''}" data-idx="${idx}" data-key="${esc(key)}">
                <div class="ms-card-image">
                    <div class="ms-card-select-wrap">
                        <button type="button" class="ms-card-select-btn" title="Select for batch import" aria-pressed="${selected}">
                            <i class="fa-solid fa-check"></i>
                        </button>
                    </div>
                    ${item.avatarUrl
                        ? `<img src="${esc(item.avatarUrl)}" alt="${esc(item.name)}" loading="lazy" decoding="async" onerror="this.src='/img/ai4.png'">`
                        : `<img src="/img/ai4.png" alt="${esc(item.name)}" loading="lazy">`}
                    ${item.nsfw ? '<span class="ms-nsfw-badge">NSFW</span>' : ''}
                    <span class="ms-provider-badge" title="${esc(item.providerName)}">${esc(item.providerName)}</span>
                    ${inLib ? '<span class="ms-inlib-badge" title="In Your Library"><i class="fa-solid fa-check"></i></span>' : ''}
                    ${qualityBadgeHtml}
                    <button type="button" class="ms-card-bg-dl-btn browse-card-bg-dl-btn" title="Download in background (keep searching)">
                        <i class="fa-solid fa-cloud-arrow-down"></i>
                    </button>
                </div>
                <div class="ms-card-body">
                    <div class="ms-card-name" title="${esc(item.name)}">${esc(item.name)}</div>
                    ${item.creator ? `<div class="ms-card-creator">by ${esc(item.creator)}</div>` : ''}
                    ${item.description ? `<div class="ms-card-desc">${esc(item.description.slice(0, 160))}</div>` : ''}
                    ${alsoOnHtml}
                    ${tagsHtml ? `<div class="ms-card-tags">${tagsHtml}</div>` : ''}
                </div>
                <div class="ms-card-footer">
                    <div class="ms-card-stats">${stats.join('') || '<span>—</span>'}</div>
                </div>
            </div>
        `;
    }).join('');

    const msAntiSlopBtn = document.getElementById('msAntiSlopBtn');
    if (msAntiSlopBtn) {
        msAntiSlopBtn.classList.toggle('active', cfg.mode !== 'off');
        const label = cfg.mode === 'off'
            ? 'Anti-Slop: Off'
            : (slopFlagged > 0 ? `Anti-Slop (${slopFlagged})` : 'Anti-Slop');
        msAntiSlopBtn.innerHTML = `<i class="fa-solid fa-shield-virus"></i> <span>${label}</span>`;
    }
}

function toggleCardSelection(idx, isShift) {
    const item = state.mergedItems[idx];
    if (!item) return;
    const key = itemSelectionKey(item);
    const shouldSelect = !state.selectedKeys.has(key);

    if (isShift && state.lastSelectedIndex >= 0 && state.lastSelectedIndex < state.mergedItems.length) {
        const start = Math.min(state.lastSelectedIndex, idx);
        const end = Math.max(state.lastSelectedIndex, idx);
        for (let i = start; i <= end; i++) {
            const k = itemSelectionKey(state.mergedItems[i]);
            if (shouldSelect) state.selectedKeys.add(k);
            else state.selectedKeys.delete(k);
        }
    } else {
        if (shouldSelect) state.selectedKeys.add(key);
        else state.selectedKeys.delete(key);
    }
    state.lastSelectedIndex = idx;
    syncSelectionVisuals();
}

function syncSelectionVisuals() {
    const grid = document.getElementById('msGrid');
    if (grid) {
        for (const card of grid.querySelectorAll('.ms-card')) {
            const selected = state.selectedKeys.has(card.dataset.key);
            card.classList.toggle('ms-card-selected', selected);
            const btn = card.querySelector('.ms-card-select-btn');
            if (btn) btn.setAttribute('aria-pressed', String(selected));
        }
    }
    syncBatchBar();
}

function syncBatchBar() {
    const bar = document.getElementById('msBatchBar');
    const countEl = document.getElementById('msBatchCount');
    const importBtn = document.getElementById('msBatchImportBtn');
    const progEl = document.getElementById('msBatchProgress');
    if (!bar) return;

    const selectedItems = state.mergedItems.filter(it => state.selectedKeys.has(itemSelectionKey(it)));
    const count = selectedItems.length;

    if (count === 0 && !state.batchImporting) {
        bar.classList.add('hidden');
        if (progEl) progEl.textContent = '';
        return;
    }

    bar.classList.remove('hidden');
    if (countEl) countEl.textContent = `${count} selected`;
    if (importBtn) {
        if (state.batchImporting) {
            importBtn.innerHTML = '<i class="fa-solid fa-stop"></i> <span>Cancel</span>';
        } else {
            importBtn.innerHTML = `<i class="fa-solid fa-download"></i> <span>Import Selected (${count})</span>`;
        }
    }
}

// ========================================
// SEARCH EXECUTION
// ========================================

async function runMultiSearch() {
    const targets = state.availableProviders.filter(p => state.enabledProviders.has(p.id));
    if (targets.length === 0) {
        CoreAPI.showToast?.('Select at least one site to search', 'warning');
        return;
    }

    const gen = ++state.gen;
    state.perProviderResults.clear();
    state.providerStatuses.clear();
    state.mergedItems = [];
    state.selectedKeys.clear();
    state.lastSelectedIndex = -1;
    refreshLibraryLookup();

    for (const p of targets) {
        state.providerStatuses.set(p.id, { status: 'loading', count: 0 });
    }
    renderStatusStrip();
    renderGrid();
    syncBatchBar();

    const searchOpts = {
        query: state.query,
        sort: state.sort,
        nsfw: state.nsfw,
        limit: DEFAULT_PER_PROVIDER_LIMIT,
    };

    await Promise.allSettled(targets.map(async (p) => {
        const adapter = MULTI_SEARCH_ADAPTERS[p.id];
        if (!adapter) return;
        try {
            const items = await withTimeout(adapter.search(searchOpts), PER_PROVIDER_TIMEOUT_MS, p.name);
            if (gen !== state.gen) return;
            const safeItems = Array.isArray(items) ? items : [];
            state.perProviderResults.set(p.id, {
                providerId: p.id,
                providerName: p.name,
                items: safeItems,
            });
            state.providerStatuses.set(p.id, { status: 'done', count: safeItems.length });
        } catch (err) {
            if (gen !== state.gen) return;
            const msg = err?.message || String(err || 'Request failed');
            state.providerStatuses.set(p.id, { status: 'error', count: 0, error: msg });
        }
        if (gen === state.gen) {
            rebuildAndRenderGrid();
        }
    }));
}

// ========================================
// NATIVE PREVIEW & BATCH IMPORT
// ========================================

async function openItemPreview(item) {
    const registry = getRegistry();
    const provider = registry?.getProvider?.(item.providerId) || CoreAPI.getProvider?.(item.providerId);
    if (!provider) {
        if (item.url) window.open(item.url, '_blank', 'noopener,noreferrer');
        return;
    }

    const hasCustomPreview = typeof provider.openPreview === 'function'
        && provider.openPreview !== Object.getPrototypeOf(Object.getPrototypeOf(provider))?.openPreview;

    if (!hasCustomPreview) {
        if (item.url) {
            window.open(item.url, '_blank', 'noopener,noreferrer');
            return;
        }
    }

    closeMultiSiteSearchModal();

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
            } catch (e) {
                console.error(`[MultiSearch] openPreview failed for ${item.providerId}:`, e);
                if (item.url) window.open(item.url, '_blank', 'noopener,noreferrer');
            }
        });
    } catch (err) {
        console.error(`[MultiSearch] Failed to switch/open preview for ${item.providerId}:`, err);
        if (item.url) window.open(item.url, '_blank', 'noopener,noreferrer');
    }
}

function queueMultiSearchItem(item, triggerBtn = null, { silentToast = false } = {}) {
    const registry = getRegistry();
    const provider = registry?.getProvider?.(item.providerId) || CoreAPI.getProvider?.(item.providerId);
    const adapter = MULTI_SEARCH_ADAPTERS[item.providerId];
    if (!provider?.importCharacter || !adapter) {
        if (!silentToast) CoreAPI.showToast?.(`Cannot import from ${item.providerName}`, 'error');
        return { queued: false };
    }

    const withLore = supportsCompanionLorebooks(item.providerId);
    const cardDesc = {
        key: String(item.id),
        identifier: String(item.id),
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
            const args = adapter.resolveImportArgs
                ? await adapter.resolveImportArgs(item)
                : adapter.getImportArgs(item);
            const result = await provider.importCharacter(args.identifier, args.hitData, args.options || {});
            if (!result?.success) {
                return { ok: false, error: result?.error || 'Import failed' };
            }
            const hasMedia = (result.embeddedMediaUrls?.length || 0) > 0 || (result.galleryPageUrls?.length || 0) > 0;
            const summaryArgs = (hasMedia || result.hasGallery) ? {
                galleryCharacters: result.hasGallery ? [{
                    name: result.characterName,
                    fullPath: result.fullPath,
                    provider,
                    linkInfo: { providerId: item.providerId, id: result.providerCharId, fullPath: result.fullPath },
                    url: item.url,
                    avatar: result.fileName,
                    galleryId: result.galleryId,
                    cardData: result.cardData,
                }] : [],
                mediaCharacters: hasMedia ? [{
                    name: result.characterName,
                    characterName: result.characterName,
                    avatar: result.fileName,
                    fileName: result.fileName,
                    avatarUrl: result.avatarUrl,
                    mediaUrls: result.embeddedMediaUrls || [],
                    galleryPageUrls: result.galleryPageUrls || [],
                    galleryId: result.galleryId,
                    cardData: result.cardData,
                }] : [],
            } : null;

            if (triggerBtn && triggerBtn.isConnected) {
                triggerBtn.classList.remove('queued');
                triggerBtn.classList.add('done');
                triggerBtn.innerHTML = '<i class="fa-solid fa-check"></i>';
            }
            CoreAPI.showToast?.(`Imported "${item.name}" (${item.providerName}) in background`, 'success');
            if (withLore) {
                await enqueueCompanionLorebooksForCard(item.providerId, item.providerName, {
                    ...cardDesc,
                    identifier: args.identifier || cardDesc.identifier,
                }, result.fileName);
            }
            return { ok: true, avatarFileName: result.fileName, summaryArgs };
        },
        onComplete: () => {
            refreshLibraryLookup();
        },
    }, { silentToast });

    if (res.queued && triggerBtn) {
        triggerBtn.classList.add('queued');
        triggerBtn.innerHTML = '<i class="fa-solid fa-clock"></i>';
    }
    return res;
}

async function runMultiSearchBatchImport() {
    const items = state.mergedItems.filter(it => state.selectedKeys.has(itemSelectionKey(it)));
    if (items.length === 0) return;

    let queued = 0;
    for (const item of items) {
        const res = queueMultiSearchItem(item, null, { silentToast: true });
        if (res?.queued) queued++;
    }

    state.selectedKeys.clear();
    state.lastSelectedIndex = -1;
    syncSelectionVisuals();

    if (queued > 0) {
        CoreAPI.showToast?.(
            `Queued ${queued} card${queued === 1 ? '' : 's'} in background — keep searching while they download`,
            'info',
            4000,
        );
    } else {
        CoreAPI.showToast?.('Selected cards are already in the background download queue', 'info');
    }
}

// ========================================
// PUBLIC UI ENTRYPOINTS
// ========================================

export function openMultiSiteSearchModal() {
    const modal = ensureModal();
    const providers = collectAvailableProviders();
    state.availableProviders = providers;

    // Default to all currently enabled view providers if none selected yet or provider list changed
    const availableIds = new Set(providers.map(p => p.id));
    for (const pid of [...state.enabledProviders]) {
        if (!availableIds.has(pid)) state.enabledProviders.delete(pid);
    }
    if (state.enabledProviders.size === 0) {
        state.enabledProviders = new Set(providers.map(p => p.id));
    }

    refreshLibraryLookup();
    syncToolbarButtons();
    renderProviderChips();
    renderStatusStrip();
    renderGrid();
    syncBatchBar();

    modal.classList.remove('hidden');
    window.pushOverlayGuard?.();

    const input = document.getElementById('msSearchInput');
    if (input) {
        requestAnimationFrame(() => input.focus());
    }
}

export function closeMultiSiteSearchModal() {
    state.gen++;
    if (state.batchImporting) {
        state.batchCancelled = true;
    }
    document.getElementById('multiSiteSearchModal')?.classList.add('hidden');
}

if (typeof window !== 'undefined') {
    window.openMultiSiteSearchModal = openMultiSiteSearchModal;
}
