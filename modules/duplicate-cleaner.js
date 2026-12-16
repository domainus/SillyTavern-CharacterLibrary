// Local Duplicate Card Scanner & Merger
//
// Pure functions (`normalizeDupText`, `findLocalDuplicateGroups`, `computeDuplicateMergePlan`)
// avoid all DOM/window access so they can be imported and tested directly with `node --test`.

// ========================================
// CONSTANTS
// ========================================

const KNOWN_PROVIDER_KEYS = [
    'chub',
    'janitorai',
    'jannyai',
    'janny',
    'pygmalion',
    'wyvern',
    'chartavern',
    'botbooru',
    'saucepan',
    'datacat',
    'charavault',
    'spicychat',
];

const PROVIDER_KEY_ALIASES = {
    janny: 'jannyai',
};

const MERGEABLE_TEXT_FIELDS = [
    'description',
    'personality',
    'scenario',
    'first_mes',
    'mes_example',
    'creator_notes',
    'system_prompt',
    'post_history_instructions',
    'creator',
];

const FIELD_LABELS = {
    description: 'Description',
    personality: 'Personality',
    scenario: 'Scenario',
    first_mes: 'First Message',
    mes_example: 'Example Messages',
    creator_notes: 'Creator Notes',
    system_prompt: 'System Prompt',
    post_history_instructions: 'Post-History Instructions',
    creator: 'Creator',
};

const DEFAULT_MIN_DESC_LENGTH = 12;
const DEFAULT_DESC_FINGERPRINT_LEN = 300;
const DEFAULT_FUZZY_THRESHOLD = 0.88;
const DEFAULT_MIN_FUZZY_LENGTH = 6;

// ========================================
// PURE NORMALIZATION & SIMILARITY HELPERS
// ========================================

/**
 * Normalize text for duplicate comparison:
 * NFKD diacritic-stripped, lowercased, punctuation-stripped, whitespace-collapsed.
 *
 * @param {string|null|undefined} str
 * @returns {string}
 */
export function normalizeDupText(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/['’`]/g, '')
        .replace(/[^\p{L}\p{N}]+/gu, ' ')
        .trim();
}

/**
 * Bounded Levenshtein distance returning `maxDist + 1` early if exceeded.
 *
 * @param {string} a
 * @param {string} b
 * @param {number} maxDist
 * @returns {number}
 */
function boundedLevenshtein(a, b, maxDist) {
    const la = a.length;
    const lb = b.length;
    if (Math.abs(la - lb) > maxDist) return maxDist + 1;
    if (la === 0) return lb;
    if (lb === 0) return la;

    let prev = new Array(lb + 1);
    let curr = new Array(lb + 1);
    for (let j = 0; j <= lb; j++) prev[j] = j;

    for (let i = 1; i <= la; i++) {
        curr[0] = i;
        let rowMin = curr[0];
        const ca = a.charCodeAt(i - 1);
        for (let j = 1; j <= lb; j++) {
            const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
            const val = Math.min(
                prev[j] + 1,
                curr[j - 1] + 1,
                prev[j - 1] + cost
            );
            curr[j] = val;
            if (val < rowMin) rowMin = val;
        }
        if (rowMin > maxDist) return maxDist + 1;
        const tmp = prev;
        prev = curr;
        curr = tmp;
    }

    return prev[lb];
}

function nameSimilarity(a, b, threshold) {
    const maxLen = Math.max(a.length, b.length);
    if (maxLen === 0) return 0;
    const minLen = Math.min(a.length, b.length);
    if (minLen / maxLen < threshold) return 0;

    // Fast prefix check
    if (a.startsWith(b) || b.startsWith(a)) {
        return minLen / maxLen;
    }

    const maxDist = Math.floor(maxLen * (1 - threshold) + 1e-9);
    const dist = boundedLevenshtein(a, b, maxDist);
    if (dist > maxDist) return 0;
    return 1 - dist / maxLen;
}

// ========================================
// PURE CHARACTER FIELD EXTRACTORS
// ========================================

function getCharName(char) {
    return String(char?.data?.name ?? char?.name ?? '').trim();
}

function getCharCreator(char) {
    return String(char?.data?.creator ?? char?.creator ?? '').trim();
}

function getCharDescription(char) {
    return String(char?.data?.description ?? char?.description ?? '');
}

function getCharTextField(char, field) {
    if (!char) return '';
    const v = char.data?.[field] ?? char[field];
    if (v === null || v === undefined) return '';
    return String(v);
}

function getCharTagsRaw(char, getTagsFn) {
    if (typeof getTagsFn === 'function') {
        const res = getTagsFn(char);
        return Array.isArray(res) ? res.map((t) => String(t ?? '').trim()).filter(Boolean) : [];
    }
    const raw =
        (Array.isArray(char?.data?.tags) && char.data.tags.length > 0 ? char.data.tags : null) ||
        (Array.isArray(char?.tags) && char.tags.length > 0 ? char.tags : null) ||
        [];
    return raw.map((t) => String(t ?? '').trim()).filter(Boolean);
}

function getCharAltGreetings(char) {
    const raw = char?.data?.alternate_greetings ?? char?.alternate_greetings;
    if (!Array.isArray(raw)) return [];
    return raw.map((g) => String(g ?? '')).filter((g) => g.trim().length > 0);
}

function getEmbeddedLorebook(char) {
    const book = char?.data?.character_book || char?.character_book || null;
    if (!book || typeof book !== 'object') return null;
    if (Array.isArray(book.entries) && book.entries.length > 0) return book;
    if (book.entries && typeof book.entries === 'object' && Object.keys(book.entries).length > 0) return book;
    return null;
}

function safeClone(val) {
    if (val === null || val === undefined) return val;
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(val);
        } catch { /* fall through */ }
    }
    return JSON.parse(JSON.stringify(val));
}

/**
 * Extract canonical provider link keys (`provider:kind:value`) for a character.
 * Works purely on card metadata (zero-DOM), plus optional custom resolver.
 *
 * @param {Object} char
 * @param {Function} [getProviderLink]
 * @returns {Array<{ key: string, provider: string, label: string }>}
 */
function extractProviderLinks(char, getProviderLink) {
    const results = [];
    const seen = new Set();

    const add = (providerRaw, kind, valueRaw) => {
        const provider = PROVIDER_KEY_ALIASES[String(providerRaw || '').toLowerCase()] || String(providerRaw || '').toLowerCase().trim();
        const val = String(valueRaw ?? '').trim().toLowerCase();
        if (!provider || !val) return;
        const key = `${provider}:${kind}:${val}`;
        if (seen.has(key)) return;
        seen.add(key);
        results.push({ key, provider, label: `${provider}/${String(valueRaw).trim()}` });
    };

    if (typeof getProviderLink === 'function') {
        try {
            const info = getProviderLink(char);
            if (info && info.providerId) {
                if (info.fullPath) add(info.providerId, 'fullPath', info.fullPath);
                if (info.id !== undefined && info.id !== null && String(info.id).trim()) {
                    add(info.providerId, 'id', info.id);
                }
            }
        } catch { /* ignore */ }
    }

    const metaLink = char?.providerLink || char?._meta?.providerLink;
    if (metaLink && typeof metaLink === 'object' && metaLink.providerId) {
        if (metaLink.fullPath) add(metaLink.providerId, 'fullPath', metaLink.fullPath);
        if (metaLink.id !== undefined && metaLink.id !== null && String(metaLink.id).trim()) {
            add(metaLink.providerId, 'id', metaLink.id);
        }
    }

    const ext = char?.data?.extensions || char?.extensions;
    if (ext && typeof ext === 'object') {
        for (const rawKey of KNOWN_PROVIDER_KEYS) {
            const entry = ext[rawKey];
            if (!entry || typeof entry !== 'object') continue;
            const fullPath = entry.fullPath || entry.full_path || entry.path;
            if (typeof fullPath === 'string' && fullPath.trim()) {
                add(rawKey, 'fullPath', fullPath);
            }
            if (entry.id !== undefined && entry.id !== null && (typeof entry.id === 'string' || typeof entry.id === 'number') && String(entry.id).trim()) {
                add(rawKey, 'id', entry.id);
            }
            if (typeof entry.slug === 'string' && entry.slug.trim()) {
                add(rawKey, 'slug', entry.slug);
            }
            if (typeof entry.url === 'string' && entry.url.trim()) {
                add(rawKey, 'url', entry.url.replace(/\/+$/, ''));
            }
        }
    }

    return results;
}

// ========================================
// UNION-FIND
// ========================================

class DisjointSet {
    constructor(size) {
        this.parent = Array.from({ length: size }, (_, i) => i);
        this.rank = new Array(size).fill(0);
    }
    find(x) {
        while (this.parent[x] !== x) {
            this.parent[x] = this.parent[this.parent[x]];
            x = this.parent[x];
        }
        return x;
    }
    union(a, b) {
        const ra = this.find(a);
        const rb = this.find(b);
        if (ra === rb) return false;
        if (this.rank[ra] < this.rank[rb]) {
            this.parent[ra] = rb;
        } else if (this.rank[ra] > this.rank[rb]) {
            this.parent[rb] = ra;
        } else {
            this.parent[rb] = ra;
            this.rank[ra]++;
        }
        return true;
    }
}

// ========================================
// PUBLIC PURE API
// ========================================

/**
 * Scan local characters for likely duplicate groups using tiered matching + Union-Find.
 *
 * Detection rules (highest confidence wins per group):
 * 1. Exact provider link match (100 — "Same online source link")
 * 2. Exact normalized name + same creator (95 — "Same name & creator")
 * 3. Identical non-empty description fingerprint, first 300 norm chars (92 — "Identical description")
 * 4. Exact normalized name (80 — "Same character name")
 * 5. Optional prefix / Levenshtein similarity >= 0.88 on names >= 6 chars (72 — "Very similar name")
 *
 * @param {Array<Object>} characters
 * @param {Object} [options={}]
 * @param {boolean} [options.includeFuzzy=true]
 * @param {number} [options.fuzzyThreshold=0.88]
 * @param {number} [options.minFuzzyLength=6]
 * @param {number} [options.minDescriptionLength=12]
 * @param {Function} [options.getProviderLink]
 * @returns {Array<{ id: string, reason: string, confidence: number, members: Array<Object> }>}
 */
export function findLocalDuplicateGroups(characters, options = {}) {
    if (!Array.isArray(characters) || characters.length < 2) return [];

    const includeFuzzy = options.includeFuzzy !== undefined ? Boolean(options.includeFuzzy) : true;
    const fuzzyThreshold = Number.isFinite(options.fuzzyThreshold) ? options.fuzzyThreshold : DEFAULT_FUZZY_THRESHOLD;
    const minFuzzyLength = Number.isFinite(options.minFuzzyLength) ? options.minFuzzyLength : DEFAULT_MIN_FUZZY_LENGTH;
    const minDescLen = Number.isFinite(options.minDescriptionLength) ? options.minDescriptionLength : DEFAULT_MIN_DESC_LENGTH;
    const getProviderLink = typeof options.getProviderLink === 'function' ? options.getProviderLink : null;

    const n = characters.length;
    const dsu = new DisjointSet(n);
    const edges = [];

    const linkBuckets = new Map();
    const nameCreatorBuckets = new Map();
    const descBuckets = new Map();
    const nameBuckets = new Map();

    const normNames = new Array(n);

    const addToBucket = (map, key, idx) => {
        let arr = map.get(key);
        if (!arr) {
            arr = [];
            map.set(key, arr);
        }
        arr.push(idx);
    };

    for (let i = 0; i < n; i++) {
        const char = characters[i];
        if (!char) continue;

        // 1. Provider links
        const links = extractProviderLinks(char, getProviderLink);
        for (const link of links) {
            addToBucket(linkBuckets, link.key, i);
        }

        // 2 & 4. Name & creator
        const normName = normalizeDupText(getCharName(char));
        normNames[i] = normName;
        const normCreator = normalizeDupText(getCharCreator(char));

        if (normName) {
            addToBucket(nameBuckets, normName, i);
            if (normCreator) {
                addToBucket(nameCreatorBuckets, `${normName}\0${normCreator}`, i);
            }
        }

        // 3. Description fingerprint (first 300 normalized chars)
        const normDesc = normalizeDupText(getCharDescription(char));
        if (normDesc.length >= minDescLen) {
            addToBucket(descBuckets, normDesc.slice(0, DEFAULT_DESC_FINGERPRINT_LEN), i);
        }
    }

    const connectBucket = (bucket, confidence, reason) => {
        if (bucket.length < 2) return;
        const first = bucket[0];
        for (let k = 1; k < bucket.length; k++) {
            const idx = bucket[k];
            dsu.union(first, idx);
            edges.push({ a: first, b: idx, confidence, reason });
        }
    };

    for (const bucket of linkBuckets.values()) {
        connectBucket(bucket, 100, 'Same online source link');
    }
    for (const bucket of nameCreatorBuckets.values()) {
        connectBucket(bucket, 95, 'Same name & creator');
    }
    for (const bucket of descBuckets.values()) {
        connectBucket(bucket, 92, 'Identical description');
    }
    for (const bucket of nameBuckets.values()) {
        connectBucket(bucket, 80, 'Same character name');
    }

    // 5. Optional fuzzy name similarity on distinct normalized names >= minFuzzyLength
    if (includeFuzzy) {
        const distinctNames = [];
        for (const [normName, indices] of nameBuckets.entries()) {
            if (normName.length >= minFuzzyLength) {
                distinctNames.push({ normName, repIndex: indices[0] });
            }
        }
        distinctNames.sort((a, b) => a.normName.length - b.normName.length);

        for (let i = 0; i < distinctNames.length; i++) {
            const itemA = distinctNames[i];
            const lenA = itemA.normName.length;
            const maxLenB = Math.floor(lenA / fuzzyThreshold + 1e-9);

            for (let j = i + 1; j < distinctNames.length; j++) {
                const itemB = distinctNames[j];
                if (itemB.normName.length > maxLenB) break;
                if (dsu.find(itemA.repIndex) === dsu.find(itemB.repIndex)) continue;

                const sim = nameSimilarity(itemA.normName, itemB.normName, fuzzyThreshold);
                if (sim >= fuzzyThreshold) {
                    dsu.union(itemA.repIndex, itemB.repIndex);
                    edges.push({
                        a: itemA.repIndex,
                        b: itemB.repIndex,
                        confidence: 72,
                        reason: 'Very similar name',
                    });
                }
            }
        }
    }

    // Collect connected components and their highest-confidence edge
    const componentMembers = new Map();
    for (let i = 0; i < n; i++) {
        if (!characters[i]) continue;
        const root = dsu.find(i);
        let list = componentMembers.get(root);
        if (!list) {
            list = [];
            componentMembers.set(root, list);
        }
        list.push(i);
    }

    const componentBest = new Map();
    for (const edge of edges) {
        const root = dsu.find(edge.a);
        const cur = componentBest.get(root);
        if (!cur || edge.confidence > cur.confidence) {
            componentBest.set(root, { confidence: edge.confidence, reason: edge.reason });
        }
    }

    const groups = [];
    for (const [root, indices] of componentMembers.entries()) {
        if (indices.length < 2) continue;
        const best = componentBest.get(root) || { confidence: 80, reason: 'Same character name' };
        const members = indices.map((idx) => characters[idx]);
        const idParts = indices
            .map((idx) => String(characters[idx]?.avatar || `idx_${idx}`))
            .sort();
        groups.push({
            id: `dup:${idParts.join('|')}`,
            reason: best.reason,
            confidence: best.confidence,
            members,
        });
    }

    groups.sort((a, b) => {
        if (b.confidence !== a.confidence) return b.confidence - a.confidence;
        if (b.members.length !== a.members.length) return b.members.length - a.members.length;
        return getCharName(a.members[0]).localeCompare(getCharName(b.members[0]));
    });

    return groups;
}

/**
 * Pure non-mutating merge planner for merging `secondaryChar` into `primaryChar`.
 *
 * - Union of tags (preserving primary casing first)
 * - Missing text fields that `secondaryChar` has while `primaryChar` is blank
 * - Alternate greetings present only in `secondaryChar`
 * - Embedded lorebook copy if `primaryChar` has none
 *
 * @param {Object} primaryChar
 * @param {Object} secondaryChar
 * @returns {{
 *   fieldUpdates: Object,
 *   addedTags: string[],
 *   filledFields: string[],
 *   addedGreetings: string[],
 *   copiedLorebook: boolean,
 *   hasChanges: boolean,
 * }}
 */
export function computeDuplicateMergePlan(primaryChar, secondaryChar) {
    const fieldUpdates = {};
    const addedTags = [];
    const filledFields = [];
    const addedGreetings = [];
    let copiedLorebook = false;

    if (!primaryChar || !secondaryChar) {
        return { fieldUpdates, addedTags, filledFields, addedGreetings, copiedLorebook, hasChanges: false };
    }

    // 1. Tags union (preserving primary casing first)
    const primaryTagsRaw = getCharTagsRaw(primaryChar);
    const secondaryTagsRaw = getCharTagsRaw(secondaryChar);
    const seenTags = new Set();
    const mergedTags = [];

    for (const tag of primaryTagsRaw) {
        const key = tag.toLowerCase();
        if (!seenTags.has(key)) {
            seenTags.add(key);
            mergedTags.push(tag);
        }
    }
    for (const tag of secondaryTagsRaw) {
        const key = tag.toLowerCase();
        if (!seenTags.has(key)) {
            seenTags.add(key);
            mergedTags.push(tag);
            addedTags.push(tag);
        }
    }
    if (addedTags.length > 0) {
        fieldUpdates.tags = mergedTags;
    }

    // 2. Missing text fields
    for (const field of MERGEABLE_TEXT_FIELDS) {
        const primaryVal = getCharTextField(primaryChar, field);
        const secondaryVal = getCharTextField(secondaryChar, field);
        if (primaryVal.trim() === '' && secondaryVal.trim() !== '') {
            fieldUpdates[field] = secondaryVal;
            filledFields.push(field);
        }
    }

    // 3. Alternate greetings present only in secondaryChar
    const primaryGreetings = getCharAltGreetings(primaryChar);
    const secondaryGreetings = getCharAltGreetings(secondaryChar);
    const seenGreetings = new Set(primaryGreetings.map((g) => g.trim()));
    const mergedGreetings = [...primaryGreetings];

    for (const greeting of secondaryGreetings) {
        const key = greeting.trim();
        if (key && !seenGreetings.has(key)) {
            seenGreetings.add(key);
            mergedGreetings.push(greeting);
            addedGreetings.push(greeting);
        }
    }
    if (addedGreetings.length > 0) {
        fieldUpdates.alternate_greetings = mergedGreetings;
    }

    // 4. Embedded lorebook copy if primary has none
    const primaryBook = getEmbeddedLorebook(primaryChar);
    const secondaryBook = getEmbeddedLorebook(secondaryChar);
    if (!primaryBook && secondaryBook) {
        fieldUpdates.character_book = safeClone(secondaryBook);
        copiedLorebook = true;
    }

    const hasChanges =
        addedTags.length > 0 ||
        filledFields.length > 0 ||
        addedGreetings.length > 0 ||
        copiedLorebook;

    return {
        fieldUpdates,
        addedTags,
        filledFields,
        addedGreetings,
        copiedLorebook,
        hasChanges,
    };
}

// ========================================
// MULTI-SECONDARY MERGE FOLD HELPER
// ========================================

function computeGroupMergePlan(primaryChar, secondaryChars) {
    let virtualPrimary = safeClone(primaryChar);
    const combinedUpdates = {};
    const addedTags = [];
    const filledFields = [];
    const addedGreetings = [];
    let copiedLorebook = false;

    for (const sec of secondaryChars) {
        const step = computeDuplicateMergePlan(virtualPrimary, sec);
        if (!step.hasChanges) continue;

        Object.assign(combinedUpdates, step.fieldUpdates);
        addedTags.push(...step.addedTags);
        filledFields.push(...step.filledFields);
        addedGreetings.push(...step.addedGreetings);
        if (step.copiedLorebook) copiedLorebook = true;

        // Apply step onto virtualPrimary so subsequent secondaries fold cleanly
        if (!virtualPrimary.data || typeof virtualPrimary.data !== 'object') {
            virtualPrimary.data = {};
        }
        for (const [k, v] of Object.entries(step.fieldUpdates)) {
            virtualPrimary.data[k] = safeClone(v);
            virtualPrimary[k] = safeClone(v);
        }
    }

    const hasChanges = Object.keys(combinedUpdates).length > 0;
    return {
        fieldUpdates: combinedUpdates,
        addedTags,
        filledFields,
        addedGreetings,
        copiedLorebook,
        hasChanges,
    };
}

// ========================================
// MODAL UI HELPERS (BROWSER-ONLY)
// ========================================

function escapeHtml(str) {
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}

function bindBackdropClose(modalEl, onClose) {
    let mousedownTarget = null;
    modalEl.addEventListener('mousedown', (e) => {
        mousedownTarget = e.target;
    });
    modalEl.addEventListener('click', (e) => {
        const startedOnBackdrop = mousedownTarget === modalEl;
        mousedownTarget = null;
        if (startedOnBackdrop && e.target === modalEl) {
            onClose();
        }
    });
}

function getAvatarPreviewUrl(char, deps) {
    if (typeof deps?.getAvatarUrl === 'function') {
        return deps.getAvatarUrl(char);
    }
    if (typeof globalThis?.window?.getAvatarUrl === 'function') {
        return globalThis.window.getAvatarUrl(char);
    }
    const avatar = char?.avatar || '';
    return avatar ? `/thumbnail?type=avatar&file=${encodeURIComponent(avatar)}` : '';
}

function resolveChatStats(char, chatStatsMap) {
    if (!char || !chatStatsMap) return null;
    if (typeof chatStatsMap.get === 'function') return chatStatsMap.get(char.avatar) || null;
    return chatStatsMap[char.avatar] || null;
}

function formatShortDate(char) {
    const raw = char?.date_added || char?._meta?.date_added || char?.create_date || char?.data?.create_date;
    if (!raw) return 'Unknown date';
    const d = typeof raw === 'number' ? new Date(raw < 1e11 ? raw * 1000 : raw) : new Date(raw);
    if (Number.isNaN(d.getTime())) return String(raw).slice(0, 16);
    try {
        return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'short', day: 'numeric' }).format(d);
    } catch {
        return d.toISOString().slice(0, 10);
    }
}

function getProviderLabelForUi(char) {
    try {
        const match = globalThis?.window?.ProviderRegistry?.getCharacterProvider?.(char);
        if (match?.provider?.name) return match.provider.name;
    } catch { /* ignore */ }
    const links = extractProviderLinks(char);
    return links.length > 0 ? links[0].provider : null;
}

function scorePrimaryCandidate(char, chatStatsMap, getTagsFn) {
    let score = 0;
    const stats = resolveChatStats(char, chatStatsMap);
    score += Number(stats?.chatCount || 0) * 50;
    score += Math.min(Number(stats?.messageCount || 0), 500) * 0.2;
    if (getProviderLabelForUi(char)) score += 30;
    if (getEmbeddedLorebook(char)) score += 25;
    score += getCharTagsRaw(char, getTagsFn).length * 2;
    score += getCharAltGreetings(char).length * 3;
    if (getCharDescription(char).trim().length > 0) score += 10;
    if (getCharTextField(char, 'first_mes').trim().length > 0) score += 10;
    return score;
}

function confidenceTier(confidence) {
    if (confidence >= 90) return 'high';
    if (confidence >= 80) return 'medium';
    return 'fuzzy';
}

function showToast(deps, message, type = 'info') {
    const fn = deps?.showToast || globalThis?.window?.showToast;
    if (typeof fn === 'function') fn(message, type);
}

async function hydrateCharIfNeeded(char, deps) {
    const hydrateFn = deps?.hydrateCharacter || globalThis?.window?.hydrateCharacter;
    if (typeof hydrateFn === 'function' && char?.avatar) {
        try {
            const hydrated = await hydrateFn(char);
            if (hydrated) return hydrated;
        } catch { /* fallback to original */ }
    }
    return char;
}

// ========================================
// DUPLICATE CLEANER MODAL
// ========================================

/**
 * Open the Local Duplicate Card Scanner & Merger modal (`#duplicateCleanerModal`).
 *
 * @param {Object} [deps={}]
 * @param {Function} [deps.getAllCharacters]
 * @param {Function} [deps.hydrateCharacter]
 * @param {Function} [deps.writeCardFields]
 * @param {Function} [deps.deleteCharacter]
 * @param {Map|Object} [deps.chatStatsMap]
 * @param {Function} [deps.getChatStatsMap]
 * @param {Function} [deps.getTags]
 * @param {Function} [deps.getAvatarUrl]
 * @param {Function} [deps.refreshLibrary]
 * @param {Function} [deps.showToast]
 * @param {Function} [deps.confirm]
 * @returns {Promise<void>}
 */
export async function openDuplicateCleanerModal(deps = {}) {
    if (typeof document === 'undefined') return;

    document.getElementById('duplicateCleanerModal')?.remove();

    const getAllChars = () => {
        if (typeof deps.getAllCharacters === 'function') return deps.getAllCharacters() || [];
        return globalThis?.window?.allCharacters || [];
    };
    const getChatStatsMap = () => {
        if (deps.chatStatsMap) return deps.chatStatsMap;
        if (typeof deps.getChatStatsMap === 'function') return deps.getChatStatsMap();
        return globalThis?.window?.chatStatsMap || null;
    };
    const getTagsFn = typeof deps.getTags === 'function' ? deps.getTags : undefined;
    const getProviderLink = (char) => {
        try {
            return globalThis?.window?.ProviderRegistry?.getCharacterProvider?.(char)?.linkInfo || null;
        } catch {
            return null;
        }
    };

    let filterMode = 'all'; // 'all' | 'high'
    let includeFuzzy = true;
    const dismissedIds = new Set();
    const primarySelection = new Map(); // groupId -> avatar
    let allGroups = [];

    function rescan() {
        const chars = getAllChars();
        const statsMap = getChatStatsMap();
        allGroups = findLocalDuplicateGroups(chars, {
            includeFuzzy,
            getProviderLink,
        });
        for (const group of allGroups) {
            const currentPrimary = primarySelection.get(group.id);
            const stillPresent = currentPrimary && group.members.some((m) => m.avatar === currentPrimary);
            if (!stillPresent) {
                let bestMember = group.members[0];
                let bestScore = -1;
                for (const m of group.members) {
                    const s = scorePrimaryCandidate(m, statsMap, getTagsFn);
                    if (s > bestScore) {
                        bestScore = s;
                        bestMember = m;
                    }
                }
                primarySelection.set(group.id, bestMember.avatar);
            }
        }
    }

    rescan();

    const modal = document.createElement('div');
    modal.id = 'duplicateCleanerModal';
    modal.className = 'cl-modal cl-modal-drawer cl-drawer-partial lpt-modal';
    modal.innerHTML = `
        <div class="cl-modal-content dup-cleaner-modal-content">
            <div class="cl-modal-header">
                <h3>
                    <i class="fa-solid fa-broom"></i>
                    <span>Duplicate Cleaner</span>
                    <span class="dup-header-count" id="dupHeaderCount"></span>
                </h3>
                <button type="button" class="cl-modal-close" id="dupCleanerCloseBtn" aria-label="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="dup-toolbar">
                <div class="dup-toolbar-left">
                    <div class="dup-filter-pills" role="tablist" aria-label="Confidence filter">
                        <button type="button" class="dup-filter-pill active" data-filter="all">All</button>
                        <button type="button" class="dup-filter-pill" data-filter="high">High Confidence (≥90%)</button>
                    </div>
                    <label class="dup-fuzzy-toggle">
                        <input type="checkbox" id="dupIncludeFuzzyCb" checked />
                        <span>Fuzzy names</span>
                    </label>
                </div>
                <div class="dup-summary" id="dupSummaryText"></div>
            </div>
            <div class="cl-modal-body dup-cleaner-body" id="dupGroupsContainer"></div>
            <div class="cl-modal-footer">
                <button type="button" class="cl-btn cl-btn-secondary" id="dupRescanBtn">
                    <i class="fa-solid fa-rotate"></i> Rescan
                </button>
                <button type="button" class="cl-btn cl-btn-primary" id="dupDoneBtn">Done</button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const headerCountEl = modal.querySelector('#dupHeaderCount');
    const summaryEl = modal.querySelector('#dupSummaryText');
    const groupsContainer = modal.querySelector('#dupGroupsContainer');
    const fuzzyCb = modal.querySelector('#dupIncludeFuzzyCb');
    const closeBtn = modal.querySelector('#dupCleanerCloseBtn');
    const doneBtn = modal.querySelector('#dupDoneBtn');
    const rescanBtn = modal.querySelector('#dupRescanBtn');

    let isClosed = false;

    const onKeyDown = (e) => {
        if (e.key === 'Escape' && !isClosed) {
            e.preventDefault();
            closeModal();
        }
    };

    function closeModal() {
        if (isClosed) return;
        isClosed = true;
        document.removeEventListener('keydown', onKeyDown);
        modal.classList.remove('visible');
        setTimeout(() => modal.remove(), 220);
    }

    globalThis?.window?.registerOverlay?.({
        id: 'duplicateCleanerModal',
        tier: 7,
        static: false,
        close: closeModal,
        visible: (el) => el.classList.contains('visible'),
    });

    bindBackdropClose(modal, closeModal);
    document.addEventListener('keydown', onKeyDown);
    closeBtn?.addEventListener('click', closeModal);
    doneBtn?.addEventListener('click', closeModal);

    function getVisibleGroups() {
        return allGroups.filter((g) => {
            if (dismissedIds.has(g.id)) return false;
            if (filterMode === 'high' && g.confidence < 90) return false;
            return true;
        });
    }

    function renderMergePreviewHtml(plan) {
        if (!plan.hasChanges) {
            return `<div class="dup-merge-preview empty"><i class="fa-solid fa-circle-info"></i> Primary already has all tags, text fields, greetings, and lorebook from the duplicate(s). Merging will only remove the duplicate card.</div>`;
        }
        const chips = [];
        if (plan.addedTags.length > 0) {
            const sample = plan.addedTags.slice(0, 5).map((t) => escapeHtml(t)).join(', ');
            const more = plan.addedTags.length > 5 ? ` +${plan.addedTags.length - 5}` : '';
            chips.push(`<span class="dup-merge-tag"><i class="fa-solid fa-tags"></i> +${plan.addedTags.length} tag${plan.addedTags.length === 1 ? '' : 's'} (${sample}${more})</span>`);
        }
        if (plan.filledFields.length > 0) {
            const labels = plan.filledFields.map((f) => FIELD_LABELS[f] || f).join(', ');
            chips.push(`<span class="dup-merge-tag"><i class="fa-solid fa-pen-to-square"></i> Fill: ${escapeHtml(labels)}</span>`);
        }
        if (plan.addedGreetings.length > 0) {
            chips.push(`<span class="dup-merge-tag"><i class="fa-solid fa-comments"></i> +${plan.addedGreetings.length} alt greeting${plan.addedGreetings.length === 1 ? '' : 's'}</span>`);
        }
        if (plan.copiedLorebook) {
            chips.push(`<span class="dup-merge-tag"><i class="fa-solid fa-book-atlas"></i> Copy embedded lorebook</span>`);
        }
        return `
            <div class="dup-merge-preview">
                <div class="dup-merge-preview-title">Merge into Primary will add:</div>
                <div class="dup-merge-tags">${chips.join('')}</div>
            </div>
        `;
    }

    function render() {
        const visibleGroups = getVisibleGroups();
        const totalCards = visibleGroups.reduce((sum, g) => sum + g.members.length, 0);
        const statsMap = getChatStatsMap();

        if (headerCountEl) {
            headerCountEl.textContent = `${visibleGroups.length}`;
        }
        if (summaryEl) {
            summaryEl.textContent = visibleGroups.length === 0
                ? '0 duplicate groups'
                : `${visibleGroups.length} group${visibleGroups.length === 1 ? '' : 's'} · ${totalCards} cards`;
        }

        if (visibleGroups.length === 0) {
            groupsContainer.innerHTML = `
                <div class="dup-empty-state">
                    <i class="fa-solid fa-circle-check"></i>
                    <h4>${allGroups.length === 0 ? 'No duplicates detected!' : 'No matching duplicate groups'}</h4>
                    <p>${allGroups.length === 0
                        ? 'Your local character library looks clean.'
                        : 'Try switching back to "All" confidence levels or enabling fuzzy name matches.'
                    }</p>
                </div>
            `;
            return;
        }

        groupsContainer.innerHTML = visibleGroups.map((group) => {
            const primaryAvatar = primarySelection.get(group.id) || group.members[0]?.avatar;
            const primaryChar = group.members.find((m) => m.avatar === primaryAvatar) || group.members[0];
            const secondaries = group.members.filter((m) => m.avatar !== primaryChar.avatar);
            const plan = computeGroupMergePlan(primaryChar, secondaries);
            const tier = confidenceTier(group.confidence);

            const membersHtml = group.members.map((member) => {
                const isPrimary = member.avatar === primaryChar.avatar;
                const name = getCharName(member) || member.avatar || 'Unnamed';
                const creator = getCharCreator(member);
                const tags = getCharTagsRaw(member, getTagsFn);
                const greetingCount = 1 + getCharAltGreetings(member).length;
                const stats = resolveChatStats(member, statsMap);
                const chatCount = Number(stats?.chatCount || 0);
                const providerLabel = getProviderLabelForUi(member);
                const dateLabel = formatShortDate(member);
                const avatarUrl = getAvatarPreviewUrl(member, deps);

                return `
                    <div
                        class="dup-member-card${isPrimary ? ' primary' : ''}"
                        data-group-id="${escapeHtml(group.id)}"
                        data-avatar="${escapeHtml(member.avatar || '')}"
                        role="button"
                        tabindex="0"
                        aria-pressed="${isPrimary ? 'true' : 'false'}"
                    >
                        <div class="dup-member-role-badge">
                            ${isPrimary
                                ? '<i class="fa-solid fa-crown"></i> Keep (Primary)'
                                : '<i class="fa-regular fa-clone"></i> Duplicate'
                            }
                        </div>
                        <div class="dup-member-top">
                            <img class="dup-member-avatar" src="${escapeHtml(avatarUrl)}" alt="" loading="lazy" />
                            <div class="dup-member-info">
                                <div class="dup-member-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
                                <div class="dup-member-creator">${creator ? `by ${escapeHtml(creator)}` : 'Unknown creator'}</div>
                                ${providerLabel ? `<span class="dup-provider-badge"><i class="fa-solid fa-link"></i> ${escapeHtml(providerLabel)}</span>` : ''}
                            </div>
                        </div>
                        <div class="dup-member-stats">
                            <span title="Tags"><i class="fa-solid fa-tags"></i> ${tags.length}</span>
                            <span title="Greetings"><i class="fa-solid fa-comment-dots"></i> ${greetingCount}</span>
                            ${statsMap ? `<span title="Chats"><i class="fa-solid fa-comments"></i> ${chatCount}</span>` : ''}
                            <span title="Date"><i class="fa-regular fa-calendar"></i> ${escapeHtml(dateLabel)}</span>
                        </div>
                    </div>
                `;
            }).join('');

            const dupLabel = secondaries.length === 1 ? 'Duplicate' : `${secondaries.length} Duplicates`;

            return `
                <div class="dup-group-card" data-group-id="${escapeHtml(group.id)}">
                    <div class="dup-group-header">
                        <div class="dup-group-meta">
                            <span class="dup-confidence-badge ${tier}">${group.confidence}%</span>
                            <span class="dup-group-reason">${escapeHtml(group.reason)}</span>
                            <span class="dup-group-count">(${group.members.length} cards)</span>
                        </div>
                        <button type="button" class="cl-btn cl-btn-secondary cl-btn-sm dup-dismiss-btn" data-group-id="${escapeHtml(group.id)}">
                            <i class="fa-solid fa-eye-slash"></i> Dismiss Group
                        </button>
                    </div>
                    <div class="dup-members-row">
                        ${membersHtml}
                    </div>
                    ${renderMergePreviewHtml(plan)}
                    <div class="dup-group-actions">
                        <span class="dup-group-hint">Click any card above to choose which one to keep as Primary.</span>
                        <button
                            type="button"
                            class="cl-btn cl-btn-primary cl-btn-sm dup-merge-btn"
                            data-group-id="${escapeHtml(group.id)}"
                        >
                            <i class="fa-solid fa-code-merge"></i> Merge &amp; Delete ${escapeHtml(dupLabel)}
                        </button>
                    </div>
                </div>
            `;
        }).join('');
    }

    async function handleMergeGroup(groupId, btnEl) {
        const group = allGroups.find((g) => g.id === groupId);
        if (!group) return;

        const primaryAvatar = primarySelection.get(group.id) || group.members[0]?.avatar;
        const rawPrimary = group.members.find((m) => m.avatar === primaryAvatar) || group.members[0];
        const rawSecondaries = group.members.filter((m) => m.avatar !== rawPrimary.avatar);
        if (rawSecondaries.length === 0) return;

        const statsMap = getChatStatsMap();
        const secondariesWithChats = rawSecondaries.filter((s) => Number(resolveChatStats(s, statsMap)?.chatCount || 0) > 0);
        const secNames = rawSecondaries.map((s) => getCharName(s) || s.avatar).join(', ');
        const chatWarn = secondariesWithChats.length > 0
            ? `\n\nNote: ${secondariesWithChats.length} duplicate card(s) have existing chat history.`
            : '';
        const confirmMsg = `Merge metadata into "${getCharName(rawPrimary) || rawPrimary.avatar}" and delete duplicate(s): ${secNames}?${chatWarn}`;

        let confirmed = true;
        if (typeof deps.confirm === 'function') {
            confirmed = await deps.confirm(confirmMsg);
        } else if (typeof globalThis?.window?.confirm === 'function') {
            confirmed = globalThis.window.confirm(confirmMsg);
        }
        if (!confirmed) return;

        const origHtml = btnEl?.innerHTML;
        if (btnEl) {
            btnEl.disabled = true;
            btnEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Merging…';
        }

        try {
            // Hydrate both primary and secondaries so full fields are available
            const hydratedPrimary = await hydrateCharIfNeeded(rawPrimary, deps);
            const hydratedSecondaries = await Promise.all(
                rawSecondaries.map((s) => hydrateCharIfNeeded(s, deps))
            );

            const plan = computeGroupMergePlan(hydratedPrimary, hydratedSecondaries);

            // 1. Write merged fields to primary if there are changes
            if (plan.hasChanges) {
                let writeOk = false;
                if (typeof deps.writeCardFields === 'function') {
                    const res = await deps.writeCardFields(hydratedPrimary.avatar, plan.fieldUpdates);
                    writeOk = res !== false && res?.ok !== false;
                } else if (typeof globalThis?.window?.applyCardFieldUpdates === 'function') {
                    writeOk = await globalThis.window.applyCardFieldUpdates(hydratedPrimary.avatar, plan.fieldUpdates);
                } else if (typeof globalThis?.window?.writeCardFields === 'function') {
                    const res = await globalThis.window.writeCardFields(hydratedPrimary, plan.fieldUpdates);
                    writeOk = Boolean(res?.ok);
                } else {
                    throw new Error('Card write helper is unavailable.');
                }

                if (!writeOk) {
                    throw new Error('Failed to write merged fields to primary character.');
                }
            }

            // 2. Delete duplicate secondary card(s)
            for (const sec of hydratedSecondaries) {
                if (typeof deps.deleteCharacter === 'function') {
                    const delRes = await deps.deleteCharacter(sec.avatar, sec);
                    if (delRes === false) {
                        throw new Error(`Failed to delete duplicate "${getCharName(sec) || sec.avatar}".`);
                    }
                } else if (typeof globalThis?.window?.deleteCharacter === 'function') {
                    const delRes = await globalThis.window.deleteCharacter(sec, false);
                    if (delRes === false) {
                        throw new Error(`Failed to delete duplicate "${getCharName(sec) || sec.avatar}".`);
                    }
                } else {
                    throw new Error('Character delete helper is unavailable.');
                }
            }

            // 3. Remove resolved group from UI & refresh counts
            allGroups = allGroups.filter((g) => g.id !== groupId);
            primarySelection.delete(groupId);
            render();

            if (typeof deps.refreshLibrary === 'function') {
                await deps.refreshLibrary();
            } else {
                globalThis?.window?.performSearch?.();
            }

            showToast(
                deps,
                `Merged into "${getCharName(hydratedPrimary) || hydratedPrimary.avatar}" and removed ${hydratedSecondaries.length} duplicate${hydratedSecondaries.length === 1 ? '' : 's'}.`,
                'success'
            );
        } catch (err) {
            console.error('[DuplicateCleaner] Merge failed:', err);
            showToast(deps, err?.message || 'Failed to merge duplicate group.', 'error');
            if (btnEl) {
                btnEl.disabled = false;
                btnEl.innerHTML = origHtml;
            }
        }
    }

    // Event bindings
    modal.querySelector('.dup-filter-pills')?.addEventListener('click', (e) => {
        const pill = e.target.closest('.dup-filter-pill');
        if (!pill) return;
        filterMode = pill.dataset.filter || 'all';
        modal.querySelectorAll('.dup-filter-pill').forEach((el) => {
            el.classList.toggle('active', el === pill);
        });
        render();
    });

    fuzzyCb?.addEventListener('change', () => {
        includeFuzzy = Boolean(fuzzyCb.checked);
        rescan();
        render();
    });

    rescanBtn?.addEventListener('click', () => {
        dismissedIds.clear();
        rescan();
        render();
    });

    groupsContainer?.addEventListener('click', (e) => {
        const dismissBtn = e.target.closest('.dup-dismiss-btn');
        if (dismissBtn) {
            const gid = dismissBtn.dataset.groupId;
            if (gid) {
                dismissedIds.add(gid);
                render();
            }
            return;
        }

        const mergeBtn = e.target.closest('.dup-merge-btn');
        if (mergeBtn) {
            const gid = mergeBtn.dataset.groupId;
            if (gid) handleMergeGroup(gid, mergeBtn);
            return;
        }

        const memberCard = e.target.closest('.dup-member-card');
        if (memberCard) {
            const gid = memberCard.dataset.groupId;
            const avatar = memberCard.dataset.avatar;
            if (gid && avatar) {
                primarySelection.set(gid, avatar);
                render();
            }
        }
    });

    groupsContainer?.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        const memberCard = e.target.closest('.dup-member-card');
        if (!memberCard) return;
        e.preventDefault();
        const gid = memberCard.dataset.groupId;
        const avatar = memberCard.dataset.avatar;
        if (gid && avatar) {
            primarySelection.set(gid, avatar);
            render();
        }
    });

    render();

    requestAnimationFrame(() => {
        modal.classList.add('visible');
    });
}

export default {
    normalizeDupText,
    findLocalDuplicateGroups,
    computeDuplicateMergePlan,
    openDuplicateCleanerModal,
};
