// Pure, zero-DOM tag utilities: wildcard/glob matching and SillyTavern tag sync planning.
// Safe to import directly from Node (`node --test`) as well as browser ESM.

const REGEX_META_ALL = /[.*+?^${}()|[\]\\]/g;
const REGEX_META_GLOB = /[.+^${}()|[\]\\]/g;

/**
 * Strip a single optional leading `#` prefix from a trimmed tag or pattern.
 * @param {string} str
 * @returns {string}
 */
function stripLeadingHash(str) {
    const trimmed = String(str ?? '').trim();
    return trimmed.startsWith('#') ? trimmed.slice(1).trim() : trimmed;
}

/**
 * Normalize a character's embedded tags into an array of trimmed, non-empty strings.
 * Checks both top-level `char.tags` and V2 `char.data.tags` (array or comma-separated string).
 * @param {Object} char
 * @returns {string[]}
 */
function extractEmbeddedTags(char) {
    if (!char || typeof char !== 'object') return [];

    let raw = null;
    if (Array.isArray(char.tags) && char.tags.length > 0) {
        raw = char.tags;
    } else if (Array.isArray(char.data?.tags) && char.data.tags.length > 0) {
        raw = char.data.tags;
    } else if (typeof char.tags === 'string' && char.tags.trim()) {
        raw = char.tags;
    } else if (typeof char.data?.tags === 'string' && char.data.tags.trim()) {
        raw = char.data.tags;
    } else if (Array.isArray(char.tags)) {
        raw = char.tags;
    } else if (Array.isArray(char.data?.tags)) {
        raw = char.data.tags;
    }

    if (!raw) return [];
    const list = typeof raw === 'string' ? raw.split(',') : raw;
    const out = [];
    for (const item of list) {
        if (item == null) continue;
        const t = String(item).trim();
        if (t) out.push(t);
    }
    return out;
}

/**
 * Build a Map of `String(tag.id) -> trimmed tag.name` from SillyTavern's `tags` array.
 * @param {Array<Object>} stTags
 * @returns {Map<string, string>}
 */
function buildStTagIdMap(stTags) {
    const map = new Map();
    if (!Array.isArray(stTags)) return map;
    for (const tag of stTags) {
        if (!tag || tag.id == null) continue;
        const name = String(tag.name ?? '').trim();
        if (name) map.set(String(tag.id), name);
    }
    return map;
}

/**
 * Returns `true` if `pattern` contains wildcard characters (`*` or `?`).
 * @param {string} pattern
 * @returns {boolean}
 */
export function hasWildcard(pattern) {
    if (typeof pattern !== 'string') return false;
    return pattern.includes('*') || pattern.includes('?');
}

/**
 * Compile a tag search/filter pattern into a case-insensitive RegExp.
 * - If `pattern` contains `*` or `?`, compiles a full-tag glob (`^#?...$`) where `*` -> `.*` and `?` -> `.`.
 * - Otherwise compiles a case-insensitive substring RegExp (escaping all regex metacharacters).
 * - Trims whitespace and handles an optional leading `#` cleanly.
 * @param {string} pattern
 * @returns {RegExp}
 */
export function compileWildcardPattern(pattern) {
    const clean = stripLeadingHash(pattern);
    if (!clean) return /(?:)/i;

    if (hasWildcard(clean)) {
        const body = clean
            .replace(REGEX_META_GLOB, '\\$&')
            .replace(/\*/g, '.*')
            .replace(/\?/g, '.');
        return new RegExp(`^#?${body}$`, 'i');
    }

    const escaped = clean.replace(REGEX_META_ALL, '\\$&');
    return new RegExp(escaped, 'i');
}

/**
 * Check whether a tag value matches a glob or substring pattern (case-insensitive).
 * Handles leading `#` on either `value` or `pattern`.
 * @param {string} value
 * @param {string} pattern
 * @returns {boolean}
 */
export function matchesWildcard(value, pattern) {
    const trimmedValue = String(value ?? '').trim();
    if (!trimmedValue) return false;

    const cleanPattern = stripLeadingHash(pattern);
    if (!cleanPattern) return false;

    const re = compileWildcardPattern(cleanPattern);
    if (re.test(trimmedValue)) return true;

    const strippedValue = stripLeadingHash(trimmedValue);
    return strippedValue !== trimmedValue && strippedValue !== '' && re.test(strippedValue);
}

/**
 * Check whether any tag in `tagsArray` matches `pattern`.
 * @param {string[]|string} tagsArray
 * @param {string} pattern
 * @returns {boolean}
 */
export function characterMatchesTagPattern(tagsArray, pattern) {
    const cleanPattern = stripLeadingHash(pattern);
    if (!cleanPattern) return false;

    let tags = tagsArray;
    if (typeof tags === 'string') {
        tags = tags.split(',');
    }
    if (!Array.isArray(tags) || tags.length === 0) return false;

    const re = compileWildcardPattern(cleanPattern);
    for (const rawTag of tags) {
        const trimmed = String(rawTag ?? '').trim();
        if (!trimmed) continue;
        if (re.test(trimmed)) return true;
        const stripped = stripLeadingHash(trimmed);
        if (stripped !== trimmed && stripped !== '' && re.test(stripped)) return true;
    }
    return false;
}

/**
 * Pure, non-destructive planner for pushing embedded card tags into SillyTavern's
 * global `tags` list and per-character `tag_map`.
 *
 * - Matches existing ST tags case-insensitively by `name.trim().toLowerCase()`.
 * - Creates new ST tag objects only for tag names not already present in `stTags`.
 * - Records only missing tag IDs per `char.avatar` in `tagMapAdditions`, never removing
 *   any existing ST tag from `stTagMap`.
 *
 * @param {Array<Object>} characters
 * @param {Array<Object>} [stTags=[]]
 * @param {Object<string, string[]>} [stTagMap={}]
 * @returns {{ newTags: Array<Object>, tagMapAdditions: Object<string, string[]>, affectedCharacters: number, totalLinksAdded: number }}
 */
export function computeStTagPushPlan(characters, stTags = [], stTagMap = {}) {
    const nameToId = new Map();
    const usedIds = new Set();

    if (Array.isArray(stTags)) {
        for (const tag of stTags) {
            if (!tag || tag.id == null) continue;
            const idStr = String(tag.id);
            usedIds.add(idStr);
            const key = String(tag.name ?? '').trim().toLowerCase();
            if (key && !nameToId.has(key)) {
                nameToId.set(key, idStr);
            }
        }
    }

    const newTags = [];
    const tagMapAdditions = {};
    let totalLinksAdded = 0;
    const baseTimestamp = Date.now();
    let nextIdx = 0;

    const allocateTagId = () => {
        let candidate = String(baseTimestamp + nextIdx);
        nextIdx++;
        while (usedIds.has(candidate)) {
            candidate = String(baseTimestamp + nextIdx);
            nextIdx++;
        }
        usedIds.add(candidate);
        return candidate;
    };

    const charList = Array.isArray(characters) ? characters : [];
    for (const char of charList) {
        if (!char || !char.avatar) continue;
        const embedded = extractEmbeddedTags(char);
        if (embedded.length === 0) continue;

        const existingForAvatar = Array.isArray(stTagMap?.[char.avatar])
            ? stTagMap[char.avatar].map(id => String(id))
            : [];
        const existingSet = new Set(existingForAvatar);
        const addedSet = new Set(tagMapAdditions[char.avatar] || []);
        const additionsForChar = tagMapAdditions[char.avatar] || [];

        for (const rawTag of embedded) {
            const name = rawTag.trim();
            if (!name) continue;
            const lower = name.toLowerCase();

            let tagId = nameToId.get(lower);
            if (!tagId) {
                tagId = allocateTagId();
                nameToId.set(lower, tagId);
                newTags.push({
                    id: tagId,
                    name,
                    color: '',
                    color2: '',
                    folder_type: 1,
                    filter_state: 0,
                    bogus_folder: false,
                });
            }

            if (!existingSet.has(tagId) && !addedSet.has(tagId)) {
                addedSet.add(tagId);
                additionsForChar.push(tagId);
                totalLinksAdded++;
            }
        }

        if (additionsForChar.length > 0) {
            tagMapAdditions[char.avatar] = additionsForChar;
        }
    }

    return {
        newTags,
        tagMapAdditions,
        affectedCharacters: Object.keys(tagMapAdditions).length,
        totalLinksAdded,
    };
}

/**
 * Purely apply a push plan to copies of `stTags` and `stTagMap`.
 * Never mutates the inputs and never removes existing tags or tag links.
 *
 * @param {Array<Object>} [stTags=[]]
 * @param {Object<string, string[]>} [stTagMap={}]
 * @param {{ newTags?: Array<Object>, tagMapAdditions?: Object<string, string[]>|Map<string, string[]> }} plan
 * @returns {{ tags: Array<Object>, tag_map: Object<string, string[]> }}
 */
export function applyStTagPushPlan(stTags = [], stTagMap = {}, plan) {
    const tags = Array.isArray(stTags) ? stTags.map(t => ({ ...t })) : [];
    const seenTagIds = new Set(tags.map(t => String(t.id)));

    if (Array.isArray(plan?.newTags)) {
        for (const nt of plan.newTags) {
            if (!nt || nt.id == null) continue;
            const idStr = String(nt.id);
            if (!seenTagIds.has(idStr)) {
                seenTagIds.add(idStr);
                tags.push({ ...nt });
            }
        }
    }

    const tag_map = {};
    if (stTagMap && typeof stTagMap === 'object') {
        for (const [avatar, ids] of Object.entries(stTagMap)) {
            tag_map[avatar] = Array.isArray(ids) ? [...ids] : [];
        }
    }

    const additions = plan?.tagMapAdditions;
    const entries = additions instanceof Map
        ? Array.from(additions.entries())
        : (additions && typeof additions === 'object' ? Object.entries(additions) : []);

    for (const [avatar, addIds] of entries) {
        if (!Array.isArray(addIds) || addIds.length === 0) continue;
        const current = Array.isArray(tag_map[avatar]) ? [...tag_map[avatar]] : [];
        const existingSet = new Set(current.map(id => String(id)));
        for (const id of addIds) {
            const idStr = String(id);
            if (!existingSet.has(idStr)) {
                existingSet.add(idStr);
                current.push(id);
            }
        }
        tag_map[avatar] = current;
    }

    return { tags, tag_map };
}

/**
 * Pure planner for pulling SillyTavern `tag_map` tags into each character's embedded `data.tags`.
 * Emits an entry only for characters that gain at least one new tag (case-insensitive).
 * Never removes existing embedded tags.
 *
 * @param {Array<Object>} characters
 * @param {Array<Object>} [stTags=[]]
 * @param {Object<string, string[]>} [stTagMap={}]
 * @returns {Array<{ avatar: string, name: string, addedTags: string[], mergedTags: string[] }>}
 */
export function computeStTagPullPlan(characters, stTags = [], stTagMap = {}) {
    const idToName = buildStTagIdMap(stTags);
    const plan = [];
    const charList = Array.isArray(characters) ? characters : [];

    for (const char of charList) {
        if (!char || !char.avatar) continue;
        const stIds = stTagMap?.[char.avatar];
        if (!Array.isArray(stIds) || stIds.length === 0) continue;

        const existing = extractEmbeddedTags(char);
        const existingLower = new Set(existing.map(t => t.toLowerCase()));
        const addedTags = [];

        for (const rawId of stIds) {
            const name = idToName.get(String(rawId));
            if (!name) continue;
            const lower = name.toLowerCase();
            if (!existingLower.has(lower)) {
                existingLower.add(lower);
                addedTags.push(name);
            }
        }

        if (addedTags.length > 0) {
            plan.push({
                avatar: char.avatar,
                name: char.data?.name || char.name || char.avatar,
                addedTags,
                mergedTags: [...existing, ...addedTags],
            });
        }
    }

    return plan;
}

/**
 * Return the deduplicated (case-insensitive, preserving embedded card tag casing first)
 * union of a character's embedded tags and its SillyTavern `tag_map` tag names.
 *
 * @param {Object} char
 * @param {Array<Object>} [stTags=[]]
 * @param {Object<string, string[]>} [stTagMap={}]
 * @returns {string[]}
 */
export function getMergedCharacterTags(char, stTags = [], stTagMap = {}) {
    if (!char || typeof char !== 'object') return [];

    const seen = new Set();
    const merged = [];

    for (const tag of extractEmbeddedTags(char)) {
        const lower = tag.toLowerCase();
        if (!seen.has(lower)) {
            seen.add(lower);
            merged.push(tag);
        }
    }

    const stIds = char.avatar ? stTagMap?.[char.avatar] : null;
    if (Array.isArray(stIds) && stIds.length > 0) {
        const idToName = buildStTagIdMap(stTags);
        for (const rawId of stIds) {
            const name = idToName.get(String(rawId));
            if (!name) continue;
            const lower = name.toLowerCase();
            if (!seen.has(lower)) {
                seen.add(lower);
                merged.push(name);
            }
        }
    }

    return merged;
}
