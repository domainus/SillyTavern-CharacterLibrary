// SpicyChat API client - public character discovery & detail fetching
//
// Inspired by and adapted from the community 124kir fork.
// Uses SpicyChat's public read-only catalog & detail endpoints:
// no account login/cookies, no hidden definition extraction, no hardcoded API keys.

import { fetchWithProxy } from '../provider-utils.js';

const SETTINGS_URL = 'https://prod.nd-api.com/v2/applications/spicychat';
const TYPESENSE_BASE = 'https://ts-lb.nd-api.com';
const SPICY_DETAIL_BASE = 'https://prod.nd-api.com/v2/characters/';

let searchConfig = null;
let searchKeyPromise = null;

function assertSearchResponse(response) {
    if (!response.ok) {
        const error = new Error('SpicyChat search HTTP ' + response.status);
        error.status = response.status;
        error.retryAfter = response.headers?.get?.('retry-after') || null;
        throw error;
    }
}

async function loadSearchConfig(signal, transport) {
    const response = await transport(SETTINGS_URL, { signal, headers: { Accept: 'application/json' } });
    assertSearchResponse(response);
    const payload = await response.json();
    const key = payload?.typesenseConfig?.apiKeyPublicCharacter || payload?.typesenseSearchKey;
    if (typeof key !== 'string' || !key.trim()) {
        throw new Error('SpicyChat does not expose an anonymous public-search key. Open the site to browse instead.');
    }
    const collection = payload?.typesenseConfig?.collectionNamePublicCharacter || 'public_characters_alias';
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(collection)) {
        throw new Error('Invalid SpicyChat search collection');
    }
    signal?.throwIfAborted();
    return (searchConfig = { key: key.trim(), collection });
}

function publicSearchKey(signal, transport) {
    if (searchConfig) return searchConfig;
    // A cancellable search owns its config request so it never waits on a stale search.
    if (signal) return loadSearchConfig(signal, transport);
    return (searchKeyPromise ??= loadSearchConfig(undefined, transport).finally(() => {
        searchKeyPromise = null;
    }));
}

export function normalizeSpicyHit(hit) {
    const doc = hit?.document || hit || {};
    const id = String(doc.character_id || doc.id || '').trim();
    if (!/^[a-z0-9_-]{4,128}$/i.test(id)) return null;
    return {
        id,
        name: String(doc.name || doc.title || 'Unnamed').slice(0, 150),
        title: String(doc.title || '').slice(0, 400),
        creator: String(doc.creator_username || '').slice(0, 100),
        avatar: (() => {
            if (typeof doc.avatar_url !== 'string' || !doc.avatar_url.trim()) return '';
            const value = doc.avatar_url.trim();
            if (/^https:\/\//i.test(value)) return value;
            const path = value.replace(/^\/+/, '').replace(/^avatars\/avatars\//i, 'avatars/');
            if (!/^[\w./%-]+$/.test(path) || path.includes('..')) return '';
            return 'https://cdn.nd-api.com/' + (path.startsWith('avatars/') ? path : 'avatars/' + path);
        })(),
        tags: Array.isArray(doc.tags) ? doc.tags.filter(x => typeof x === 'string').slice(0, 12) : [],
        isNsfw: doc.is_nsfw === true || doc.avatar_is_nsfw === true,
        definitionVisible: doc.definition_visible === true,
        definitionStatus: typeof doc.definition_visible === 'boolean' ? doc.definition_visible : undefined,
        messages: Number.isFinite(Number(doc.num_messages)) ? Number(doc.num_messages) : 0,
        url: 'https://spicychat.ai/chatbot/' + encodeURIComponent(id),
    };
}

// Escape tag names as exact Typesense filter literals.
function spicyTagLiteral(value) {
    const tick = String.fromCharCode(96);
    return tick + String(value).replaceAll('\\', '\\\\').replaceAll(tick, '\\' + tick) + tick;
}

function spicyTagArray(values) {
    if (!Array.isArray(values)) return [];
    return [...new Set(
        values
            .filter(x => typeof x === 'string')
            .map(x => x.trim())
            .filter(x => x.length > 0 && x.length <= 80)
    )].slice(0, 12);
}

export async function searchSpicyCharacters({
    query = '',
    page = 1,
    perPage = 24,
    nsfw = false,
    sort = 'trending',
    includeTags = [],
    excludeTags = [],
    hideHidden = false,
    signal,
    transport = fetchWithProxy,
} = {}) {
    const config = await publicSearchKey(signal, transport);
    signal?.throwIfAborted();
    const safePage = Math.min(100, Math.max(1, Number(page) || 1));
    const safePerPage = Math.min(48, Math.max(1, Number(perPage) || 24));

    // Match SpicyChat's four public catalog ordering modes.
    const sortFields = {
        trending: 'num_messages_24h:desc',
        rating: 'rating_score:desc',
        popular: 'num_messages:desc',
        newest: 'createdAt:desc',
    };
    const sortBy = sortFields[sort] || sortFields.trending;

    // GET requests work reliably through SillyTavern's generic CORS proxy.
    const params = new URLSearchParams({
        q: String(query || '').slice(0, 140).trim() || '*',
        query_by: 'name,title,tags,creator_username',
        sort_by: sortBy,
        page: String(safePage),
        per_page: String(safePerPage),
        use_cache: 'true',
        facet_by: 'tags',
        max_facet_values: '100',
    });

    const filters = ['type:!=META', 'visibility:=public', 'application_ids:=spicychat'];
    if (!nsfw) filters.push('is_nsfw:false', 'avatar_is_nsfw:false');
    if (hideHidden) filters.push('definition_visible:true');

    const included = spicyTagArray(includeTags);
    const excluded = spicyTagArray(excludeTags).filter(x => !included.includes(x));
    // Include = any of selected tags (OR), exclude = none of selected tags.
    if (included.length) filters.push('tags:=[' + included.map(spicyTagLiteral).join(',') + ']');
    if (excluded.length) filters.push('tags:!=[' + excluded.map(spicyTagLiteral).join(',') + ']');
    params.set('filter_by', filters.join('&&'));

    const url = TYPESENSE_BASE + '/collections/' + encodeURIComponent(config.collection) + '/documents/search?' + params;
    let response;
    try {
        response = await transport(url, {
            signal,
            headers: {
                'X-TYPESENSE-API-KEY': config.key,
                Accept: 'application/json',
                'Cache-Control': 'no-transform',
            },
        });
    } catch (error) {
        signal?.throwIfAborted();
        if (error?.status === 401 || error?.status === 403) searchConfig = null;
        throw error;
    }

    if (response.status === 401 || response.status === 403) searchConfig = null;
    assertSearchResponse(response);

    const result = await response.json();
    if (!result || !Array.isArray(result.hits)) {
        throw new Error('SpicyChat returned an unexpected search response');
    }

    const tagFacet = Array.isArray(result.facet_counts)
        ? result.facet_counts.find(f => f?.field_name === 'tags')
        : null;
    const tagFacets = (tagFacet?.counts || [])
        .filter(f => typeof f?.value === 'string' && f.value.trim())
        .map(f => ({ name: f.value.trim(), count: Math.max(0, Number(f.count) || 0) }))
        .slice(0, 100);

    return {
        found: Number(result.found) || 0,
        hits: result.hits.map(normalizeSpicyHit).filter(hit => hit && (!hideHidden || hit.definitionVisible)),
        tagFacets,
        page: safePage,
        perPage: safePerPage,
    };
}

// Public detail endpoint is independent from Typesense. Do not send site cookies or
// authentication tokens: closed character definitions remain unavailable.
const detailCache = new Map();
const GUEST_ID = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
    ? crypto.randomUUID()
    : null;

export async function fetchSpicyDetail(id, { refresh = false, signal, transport = fetchWithProxy, identifyGuest = true } = {}) {
    const safeId = String(id || '').trim();
    if (!/^[a-z0-9_-]{4,128}$/i.test(safeId)) throw new Error('Invalid SpicyChat character ID');
    signal?.throwIfAborted();
    if (!signal && !refresh && detailCache.has(safeId)) return detailCache.get(safeId);

    // Mandatory SpicyChat application identity header for the public detail API.
    // This is a public app identifier, not a credential.
    const options = {
        signal,
        headers: {
            'X-App-Id': 'spicychat',
            'X-Country': 'US',
            Accept: 'application/json',
            'Cache-Control': 'no-transform',
        },
    };
    if (identifyGuest && GUEST_ID) options.headers['X-Guest-UserId'] = GUEST_ID;

    // Cache only a successful public response; failed requests remain retryable.
    const promise = (async () => {
        const response = await transport(SPICY_DETAIL_BASE + encodeURIComponent(safeId), options);
        assertSearchResponse(response);
        const payload = await response.json();
        const raw = payload?.character && typeof payload.character === 'object' ? payload.character : payload;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            throw new Error('SpicyChat detail has an invalid format');
        }
        if (raw.visibility && raw.visibility !== 'public') {
            throw new Error('This character is not publicly visible');
        }
        const returnedId = String(raw.character_id || raw.id || '');
        if (returnedId !== safeId) {
            throw new Error('SpicyChat returned an unexpected character ID');
        }
        return raw;
    })().catch(error => {
        if (detailCache.get(safeId) === promise) detailCache.delete(safeId);
        throw error;
    });

    if (!signal) {
        if (detailCache.size >= 24) detailCache.delete(detailCache.keys().next().value);
        detailCache.set(safeId, promise);
    }
    return promise;
}

// Do not conflate publicly readable introduction text with the creator's hidden definition.
function textValue(value) {
    if (typeof value === 'string') return value.trim();
    if (!value || typeof value !== 'object') return '';
    if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join('\n');
    return textValue(value.text || value.content || value.message || value.value || value.prologue || value.greeting);
}

export function parseSpicyDetail(raw, hit = {}) {
    if (!raw || typeof raw !== 'object') throw new Error('Invalid public SpicyChat detail');
    const publicDefinition = raw.definition_visible === true;
    const rawGreetings = [
        raw.greeting,
        ...(Array.isArray(raw.alternate_greetings) ? raw.alternate_greetings : []),
        ...(Array.isArray(raw.greetings) ? raw.greetings : []),
    ];
    const greetings = [...new Set(
        rawGreetings
            .flatMap(v => Array.isArray(v) ? v.map(textValue) : [textValue(v)])
            .filter(Boolean)
    )];
    const examplesRaw = raw.example_dialogue || raw.exampleConversation || raw.exampleMessages || raw.conversation_examples || raw.dialogue || '';
    const examples = !publicDefinition ? '' : Array.isArray(examplesRaw)
        ? examplesRaw.map(item => {
            if (typeof item === 'string') return item;
            const role = String(item?.role || item?.speaker || '').toLowerCase();
            const speaker = role === 'assistant' || role === 'character' ? '{{char}}' : '{{user}}';
            const content = textValue(item);
            return content ? speaker + ': ' + content : '';
        }).filter(Boolean).join('\n')
        : textValue(examplesRaw);
    const definition = publicDefinition
        ? [raw.definition, raw.persona, raw.character_definition, raw.characterDefinition].map(textValue).find(Boolean) || ''
        : '';

    return {
        id: String(raw.character_id || raw.id || hit.id || ''),
        name: textValue(raw.name) || hit.name || 'Unnamed',
        creator: textValue(raw.creator_username || raw.creator) || hit.creator || '',
        tagline: textValue(raw.title || raw.description) || hit.title || '',
        avatar: hit.avatar || normalizeSpicyHit(raw)?.avatar || '',
        tags: Array.isArray(raw.tags)
            ? raw.tags.filter(x => typeof x === 'string').map(x => x.trim()).filter(Boolean).slice(0, 100)
            : (hit.tags || []),
        isNsfw: raw.is_nsfw === true || raw.avatar_is_nsfw === true || hit.isNsfw === true,
        messages: Number(raw.num_messages) || hit.messages || 0,
        definitionVisible: publicDefinition,
        definition,
        description: definition || (publicDefinition ? textValue(raw.personality) : ''),
        personality: publicDefinition ? textValue(raw.personality) : '',
        scenario: publicDefinition ? textValue(raw.scenario) : '',
        firstMessage: greetings[0] || '',
        alternateGreetings: greetings.slice(1),
        examples: publicDefinition ? examples : '',
        systemPrompt: publicDefinition ? textValue(raw.system_prompt) : '',
        postHistory: publicDefinition ? textValue(raw.post_history_instructions) : '',
        url: hit.url || ('https://spicychat.ai/chatbot/' + encodeURIComponent(String(raw.character_id || raw.id || ''))),
    };
}

export function spicyPublicCardFields(raw, detail) {
    if (!raw || !detail) return {};
    const known = (value, ...keys) => value || (keys.some(key => raw[key] === '') ? '' : undefined);
    return {
        name: detail.name,
        creator: detail.creator || undefined,
        tags: Array.isArray(raw.tags) ? detail.tags : undefined,
        first_mes: known(detail.firstMessage, 'greeting'),
        alternate_greetings: Array.isArray(raw.greetings) || Array.isArray(raw.alternate_greetings) ? detail.alternateGreetings : undefined,
        character_version: typeof raw.character_version === 'string' ? raw.character_version : undefined,
        ...(detail.definitionVisible ? {
            description: known(detail.definition, 'definition', 'persona', 'character_definition', 'characterDefinition'),
            personality: known(detail.personality, 'personality'),
            scenario: known(detail.scenario, 'scenario'),
            mes_example: known(detail.examples, 'example_dialogue', 'exampleConversation', 'exampleMessages', 'conversation_examples', 'dialogue'),
            system_prompt: known(detail.systemPrompt, 'system_prompt'),
            post_history_instructions: known(detail.postHistory, 'post_history_instructions'),
        } : {}),
    };
}

export function isSpicyImportable(detail) {
    // Fail closed if the author did not explicitly publish the definition or if the
    // resulting card would have no character definition and no greeting.
    return detail?.definitionVisible === true
        && !!(detail?.description || detail?.personality)
        && !!detail?.firstMessage;
}
