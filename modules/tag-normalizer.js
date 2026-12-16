// Smart Tag Auto-Normalizer on Import
//
// Pure, zero-DOM core (`TAG_NORMALIZER_STORAGE_KEY`, `DEFAULT_TAG_NORMALIZER_CONFIG`,
// `normalizeImportedTags`, `getTagNormalizerConfig`, `setTagNormalizerConfig`) plus an
// optional browser configuration & live-test modal (`openTagNormalizerModal`).
// Safe to import directly under Node (`node --test`) as well as browser ESM.

// ========================================
// CONSTANTS & DEFAULTS
// ========================================

export const TAG_NORMALIZER_STORAGE_KEY = 'cl_tag_normalizer_v1';

export const DEFAULT_TAG_NORMALIZER_CONFIG = Object.freeze({
    enabled: true,
    trimAndDedupe: true,
    normalizeCase: true,
    applyDefaultAliases: true,
    stripNoiseTags: true,
    customAliases: '',
    customStripTags: '',
});

export const DEFAULT_TAG_ALIASES = Object.freeze({
    // POV tags
    'malepov': 'MalePOV',
    'male-pov': 'MalePOV',
    'male pov': 'MalePOV',
    'male_pov': 'MalePOV',
    'fempov': 'FemPOV',
    'fem-pov': 'FemPOV',
    'fem pov': 'FemPOV',
    'fem_pov': 'FemPOV',
    'female pov': 'FemPOV',
    'female-pov': 'FemPOV',
    'female_pov': 'FemPOV',
    'femalepov': 'FemPOV',
    'anypov': 'AnyPOV',
    'any-pov': 'AnyPOV',
    'any pov': 'AnyPOV',
    'any_pov': 'AnyPOV',

    // Genres & tropes
    'sci fi': 'Sci-Fi',
    'scifi': 'Sci-Fi',
    'sci-fi': 'Sci-Fi',
    'sci_fi': 'Sci-Fi',
    'science fiction': 'Sci-Fi',
    'slice of life': 'Slice of Life',
    'slice-of-life': 'Slice of Life',
    'slice_of_life': 'Slice of Life',
    'sol': 'Slice of Life',
    'slow burn': 'Slow Burn',
    'slowburn': 'Slow Burn',
    'slow-burn': 'Slow Burn',
    'slow_burn': 'Slow Burn',
    'enemies to lovers': 'Enemies to Lovers',
    'enemies-to-lovers': 'Enemies to Lovers',
    'enemies_to_lovers': 'Enemies to Lovers',
    'friends to lovers': 'Friends to Lovers',
    'friends-to-lovers': 'Friends to Lovers',
    'friends_to_lovers': 'Friends to Lovers',
    'roleplay': 'Roleplay',
    'role-play': 'Roleplay',
    'role play': 'Roleplay',
    'rp': 'Roleplay',
    'non-human': 'Non-Human',
    'nonhuman': 'Non-Human',
    'non human': 'Non-Human',
    'non_human': 'Non-Human',
    'demi-human': 'Demi-Human',
    'demihuman': 'Demi-Human',
    'demi human': 'Demi-Human',
    'demi_human': 'Demi-Human',
    'multiple': 'Multiple',
    'multi-char': 'Multiple',
    'multi char': 'Multiple',
    'multi_char': 'Multiple',
    'multichar': 'Multiple',
    'multiple characters': 'Multiple',
    'multiple-characters': 'Multiple',
    'multiple_characters': 'Multiple',
    'lorebook': 'Lorebook',
    'world info': 'Lorebook',
    'world-info': 'Lorebook',
    'world_info': 'Lorebook',
    'worldinfo': 'Lorebook',
    'post apocalyptic': 'Post-Apocalyptic',
    'post-apocalyptic': 'Post-Apocalyptic',
    'post_apocalyptic': 'Post-Apocalyptic',
    'postapocalyptic': 'Post-Apocalyptic',
    'hurt comfort': 'Hurt/Comfort',
    'hurt-comfort': 'Hurt/Comfort',
    'hurt/comfort': 'Hurt/Comfort',
    'monster girl': 'Monster Girl',
    'monstergirl': 'Monster Girl',
    'monster-girl': 'Monster Girl',
    'monster boy': 'Monster Boy',
    'monsterboy': 'Monster Boy',
    'monster-boy': 'Monster Boy',
    'lgbt': 'LGBTQ+',
    'lgbtq': 'LGBTQ+',
    'lgbtq+': 'LGBTQ+',
});

export const DEFAULT_NOISE_TAGS = Object.freeze([
    'character archive',
    'english',
    'en',
    'character',
    'card',
    'bot',
    'imported',
    'rin chat card',
    'chub',
    'janitorai',
    'pygmalion',
    'spicychat',
    'charavault',
]);

const DEFAULT_NOISE_SET = new Set(DEFAULT_NOISE_TAGS);

// Exact canonical casing for known acronyms & stylized multi-part terms.
const CANONICAL_TERMS = Object.freeze({
    'nsfw': 'NSFW',
    'sfw': 'SFW',
    'rpg': 'RPG',
    'ttrpg': 'TTRPG',
    'mmorpg': 'MMORPG',
    'mmo': 'MMO',
    'sci-fi': 'Sci-Fi',
    'pov': 'POV',
    'oc': 'OC',
    'ai': 'AI',
    'bdsm': 'BDSM',
    'au': 'AU',
    'asmr': 'ASMR',
    'bl': 'BL',
    'gl': 'GL',
    'dnd': 'DnD',
    'd&d': 'D&D',
    'npc': 'NPC',
    'vr': 'VR',
    'ar': 'AR',
    '2d': '2D',
    '3d': '3D',
    'vip': 'VIP',
    'ceo': 'CEO',
    'fbi': 'FBI',
    'cia': 'CIA',
    'swat': 'SWAT',
    'scp': 'SCP',
    'cyoa': 'CYOA',
    'usa': 'USA',
    'uk': 'UK',
    'eu': 'EU',
    'wwi': 'WWI',
    'wwii': 'WWII',
    'ww2': 'WW2',
    'lgbt': 'LGBT',
    'lgbtq': 'LGBTQ',
    'lgbtq+': 'LGBTQ+',
    'f4m': 'F4M',
    'm4f': 'M4F',
    'f4a': 'F4A',
    'm4a': 'M4A',
    'a4a': 'A4A',
    'f4f': 'F4F',
    'm4m': 'M4M',
    'm/f': 'M/F',
    'f/m': 'F/M',
    'm/m': 'M/M',
    'f/f': 'F/F',
    'non-human': 'Non-Human',
    'demi-human': 'Demi-Human',
    'post-apocalyptic': 'Post-Apocalyptic',
});

const MINOR_TITLE_WORDS = new Set([
    'a', 'an', 'and', 'as', 'at', 'by', 'de', 'del', 'for', 'from',
    'in', 'into', 'la', 'nor', 'of', 'on', 'onto', 'or', 'per', 'the',
    'to', 'vs', 'with',
]);

// Fallback in-memory config for non-browser runtimes (e.g. Node tests).
let _memoryConfig = { ...DEFAULT_TAG_NORMALIZER_CONFIG };

// ========================================
// PURE NORMALIZATION HELPERS
// ========================================

function coerceConfig(raw) {
    const src = (raw && typeof raw === 'object') ? raw : {};
    return {
        enabled: src.enabled !== undefined ? Boolean(src.enabled) : DEFAULT_TAG_NORMALIZER_CONFIG.enabled,
        trimAndDedupe: src.trimAndDedupe !== undefined ? Boolean(src.trimAndDedupe) : DEFAULT_TAG_NORMALIZER_CONFIG.trimAndDedupe,
        normalizeCase: src.normalizeCase !== undefined ? Boolean(src.normalizeCase) : DEFAULT_TAG_NORMALIZER_CONFIG.normalizeCase,
        applyDefaultAliases: src.applyDefaultAliases !== undefined ? Boolean(src.applyDefaultAliases) : DEFAULT_TAG_NORMALIZER_CONFIG.applyDefaultAliases,
        stripNoiseTags: src.stripNoiseTags !== undefined ? Boolean(src.stripNoiseTags) : DEFAULT_TAG_NORMALIZER_CONFIG.stripNoiseTags,
        customAliases: typeof src.customAliases === 'string' ? src.customAliases : DEFAULT_TAG_NORMALIZER_CONFIG.customAliases,
        customStripTags: typeof src.customStripTags === 'string' ? src.customStripTags : DEFAULT_TAG_NORMALIZER_CONFIG.customStripTags,
    };
}

function normalizeLookupKey(str) {
    return String(str ?? '')
        .trim()
        .replace(/^#+/, '')
        .trim()
        .replace(/\s+/g, ' ')
        .toLowerCase();
}

/**
 * Parse custom alias lines of the form `badtag => GoodTag` (or `badtag -> GoodTag`).
 * Blank lines and `//` comment lines are ignored. An empty right-hand side strips the tag.
 * @param {string} text
 * @returns {Map<string, string>}
 */
export function parseCustomAliases(text) {
    const map = new Map();
    if (!text || typeof text !== 'string') return map;

    const lines = text.split(/\r?\n/);
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || line.startsWith('//')) continue;

        let sepIdx = line.indexOf('=>');
        let sepLen = 2;
        if (sepIdx === -1) {
            sepIdx = line.indexOf('->');
            sepLen = 2;
        }
        if (sepIdx <= 0) continue;

        const left = normalizeLookupKey(line.slice(0, sepIdx));
        const right = line.slice(sepIdx + sepLen).trim();
        if (!left) continue;
        map.set(left, right);
    }
    return map;
}

/**
 * Parse comma- or newline-separated custom strip tags into a lowercase Set.
 * @param {string} text
 * @returns {Set<string>}
 */
export function parseCustomStripTags(text) {
    const set = new Set();
    if (!text || typeof text !== 'string') return set;

    for (const part of text.split(/[,\r\n]+/)) {
        const key = normalizeLookupKey(part);
        if (key) set.add(key);
    }
    return set;
}

function hasMixedIntentionalCase(token) {
    // e.g. MalePOV, iPhone, ChaoticGood, McDonald (has both upper and lower, and either
    // an uppercase char after index 0 or starts lowercase followed by uppercase).
    const hasUpper = /[A-Z]/.test(token);
    const hasLower = /[a-z]/.test(token);
    if (!hasUpper || !hasLower) return false;
    return /[A-Z]/.test(token.slice(1));
}

function capitalizeWord(word, isEdgeWord) {
    if (!word) return word;
    const lower = word.toLowerCase();

    if (Object.prototype.hasOwnProperty.call(CANONICAL_TERMS, lower)) {
        return CANONICAL_TERMS[lower];
    }

    if (hasMixedIntentionalCase(word)) {
        return word;
    }

    if (!isEdgeWord && MINOR_TITLE_WORDS.has(lower)) {
        return lower;
    }

    // Capitalize first letter, keep rest lowercase (surrogate-safe for leading symbols/emoji).
    const chars = [...lower];
    for (let i = 0; i < chars.length; i++) {
        if (/\p{L}/u.test(chars[i])) {
            chars[i] = chars[i].toUpperCase();
            return chars.join('');
        }
    }
    return word;
}

/**
 * Normalize casing of a single tag while preserving known acronyms (`NSFW`, `SFW`,
 * `RPG`, `Sci-Fi`, `POV`, `OC`, `AI`, etc.) and intentional CamelCase/mixed-case terms.
 * @param {string} tag
 * @returns {string}
 */
function normalizeTagCase(tag) {
    if (!tag) return '';
    const trimmed = tag.trim();
    if (!trimmed) return '';

    const fullLower = trimmed.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(CANONICAL_TERMS, fullLower)) {
        return CANONICAL_TERMS[fullLower];
    }

    // Split while keeping delimiters (spaces, hyphens, slashes) so punctuation is preserved.
    const parts = trimmed.split(/([\s\-/]+)/);
    const wordIndices = [];
    for (let i = 0; i < parts.length; i++) {
        if (parts[i] && !/^[\s\-/]+$/.test(parts[i])) {
            wordIndices.push(i);
        }
    }

    if (wordIndices.length === 0) return trimmed;
    const firstWordIdx = wordIndices[0];
    const lastWordIdx = wordIndices[wordIndices.length - 1];

    // Check adjacent hyphenated compounds like "sci-fi" inside multi-word tags ("dark sci-fi").
    const out = parts.slice();
    for (let i = 0; i < out.length; i++) {
        if (i + 2 < out.length && (out[i + 1] === '-' || out[i + 1] === '/')) {
            const pairKey = `${out[i]}${out[i + 1]}${out[i + 2]}`.toLowerCase();
            if (Object.prototype.hasOwnProperty.call(CANONICAL_TERMS, pairKey)) {
                out[i] = CANONICAL_TERMS[pairKey];
                out[i + 1] = '';
                out[i + 2] = '';
                i += 2;
                continue;
            }
        }
        if (!out[i] || /^[\s\-/]+$/.test(out[i])) continue;
        const isEdge = i === firstWordIdx || i === lastWordIdx;
        out[i] = capitalizeWord(out[i], isEdge);
    }

    return out.join('');
}

/**
 * Pure tag normalization pipeline for imported character cards.
 * Applies noise stripping, custom & built-in aliases, case normalization,
 * trimming, and case-insensitive order-preserving deduplication.
 *
 * @param {string[]|string|null|undefined} tags
 * @param {Partial<typeof DEFAULT_TAG_NORMALIZER_CONFIG>} [config]
 * @returns {string[]}
 */
export function normalizeImportedTags(tags, config) {
    if (tags == null) return [];
    const rawList = typeof tags === 'string'
        ? tags.split(',')
        : (Array.isArray(tags) ? tags : []);

    const cfg = coerceConfig(config);

    if (!cfg.enabled) {
        const passthrough = [];
        for (const item of rawList) {
            if (item == null) continue;
            const s = String(item);
            if (s.length > 0) passthrough.push(s);
        }
        return passthrough;
    }

    const customAliasMap = parseCustomAliases(cfg.customAliases);
    const customStripSet = parseCustomStripTags(cfg.customStripTags);
    const seen = new Set();
    const result = [];

    for (const item of rawList) {
        if (item == null) continue;
        let tag = String(item);

        if (cfg.trimAndDedupe) {
            tag = tag.trim().replace(/^#+/, '').trim().replace(/\s+/g, ' ');
        }
        if (!tag || !tag.trim()) continue;

        const lookupKey = normalizeLookupKey(tag);
        if (!lookupKey) continue;

        // 1. Pre-alias noise & custom strip check
        if (customStripSet.has(lookupKey)) continue;
        if (cfg.stripNoiseTags && DEFAULT_NOISE_SET.has(lookupKey)) continue;

        // 2. Alias mapping (custom aliases override built-in aliases)
        let aliased = false;
        const spaceAltKey = lookupKey.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();

        if (customAliasMap.has(lookupKey)) {
            tag = customAliasMap.get(lookupKey);
            aliased = true;
        } else if (customAliasMap.has(spaceAltKey)) {
            tag = customAliasMap.get(spaceAltKey);
            aliased = true;
        } else if (cfg.applyDefaultAliases) {
            if (Object.prototype.hasOwnProperty.call(DEFAULT_TAG_ALIASES, lookupKey)) {
                tag = DEFAULT_TAG_ALIASES[lookupKey];
                aliased = true;
            } else if (Object.prototype.hasOwnProperty.call(DEFAULT_TAG_ALIASES, spaceAltKey)) {
                tag = DEFAULT_TAG_ALIASES[spaceAltKey];
                aliased = true;
            }
        }

        if (!tag || !tag.trim()) continue;

        // 3. Post-alias strip check (in case an alias resolved to a stripped tag)
        const postKey = normalizeLookupKey(tag);
        if (!postKey) continue;
        if (customStripSet.has(postKey)) continue;
        if (cfg.stripNoiseTags && !aliased && DEFAULT_NOISE_SET.has(postKey)) continue;

        // 4. Case normalization (preserve explicit alias output casing)
        if (cfg.normalizeCase && !aliased) {
            tag = normalizeTagCase(tag);
        }

        if (cfg.trimAndDedupe) {
            tag = tag.trim();
            if (!tag) continue;
            const dedupeKey = tag.toLowerCase();
            if (seen.has(dedupeKey)) continue;
            seen.add(dedupeKey);
        }

        result.push(tag);
    }

    return result;
}

// ========================================
// PERSISTENT CONFIG (BROWSER + NODE SAFE)
// ========================================

function getSafeStorage() {
    try {
        if (typeof globalThis.window !== 'undefined' && globalThis.window?.localStorage) {
            return globalThis.window.localStorage;
        }
    } catch { /* ignore storage access errors */ }
    return null;
}

/**
 * Load the persisted Tag Normalizer configuration merged with defaults.
 * Safe in both browser and Node environments.
 * @returns {typeof DEFAULT_TAG_NORMALIZER_CONFIG}
 */
export function getTagNormalizerConfig() {
    const storage = getSafeStorage();
    if (storage) {
        try {
            const raw = storage.getItem(TAG_NORMALIZER_STORAGE_KEY);
            if (raw) {
                const parsed = JSON.parse(raw);
                const merged = coerceConfig(parsed);
                _memoryConfig = merged;
                return { ...merged };
            }
        } catch { /* fall through to defaults */ }
    }
    return { ..._memoryConfig };
}

/**
 * Update and persist partial Tag Normalizer configuration.
 * @param {Partial<typeof DEFAULT_TAG_NORMALIZER_CONFIG>} partial
 * @returns {typeof DEFAULT_TAG_NORMALIZER_CONFIG}
 */
export function setTagNormalizerConfig(partial) {
    const current = getTagNormalizerConfig();
    const next = coerceConfig({ ...current, ...(partial && typeof partial === 'object' ? partial : {}) });
    _memoryConfig = next;

    const storage = getSafeStorage();
    if (storage) {
        try {
            storage.setItem(TAG_NORMALIZER_STORAGE_KEY, JSON.stringify(next));
        } catch { /* ignore quota/private-mode errors */ }
    }
    return { ...next };
}

// ========================================
// BROWSER SETTINGS & LIVE-TEST MODAL
// ========================================

const TAG_NORMALIZER_STYLE_ID = 'cl-tag-normalizer-styles';
const TAG_NORMALIZER_MODAL_ID = 'tagNormalizerModal';
const SAMPLE_TEST_TAGS = 'malepov, sci fi, english, chub, SLOWBURN, nsfw, rpg, fantasy, Fantasy, enemies-to-lovers, world info';

function escapeHtml(str) {
    if (typeof globalThis?.window?.escapeHtml === 'function') {
        return globalThis.window.escapeHtml(str);
    }
    return String(str ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function ensureModalStyles() {
    if (typeof document === 'undefined') return;
    if (document.getElementById(TAG_NORMALIZER_STYLE_ID)) return;

    const style = document.createElement('style');
    style.id = TAG_NORMALIZER_STYLE_ID;
    style.textContent = `
        #${TAG_NORMALIZER_MODAL_ID} .tn-modal-content {
            max-width: calc(640px * var(--modal-scale, 1));
            max-height: calc(88vh * var(--modal-scale, 1));
            display: flex;
            flex-direction: column;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-body {
            display: flex;
            flex-direction: column;
            gap: var(--space-md, 14px);
            overflow-y: auto;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-section-title {
            font-size: var(--font-xs, 11px);
            font-weight: 600;
            text-transform: uppercase;
            letter-spacing: 0.06em;
            color: var(--cl-text-secondary, rgba(255, 255, 255, 0.65));
            margin-bottom: 4px;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-toggles {
            display: flex;
            flex-direction: column;
            gap: 6px;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-check-row {
            display: flex;
            align-items: flex-start;
            gap: 10px;
            padding: 8px 12px;
            background: rgba(255, 255, 255, 0.035);
            border: 1px solid rgba(255, 255, 255, 0.08);
            border-radius: var(--radius-md, 10px);
            cursor: pointer;
            transition: background 0.15s ease, border-color 0.15s ease;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-check-row:hover {
            background: rgba(255, 255, 255, 0.06);
            border-color: rgba(var(--accent-rgb, 124, 108, 240), 0.4);
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-check-row input[type="checkbox"] {
            margin-top: 3px;
            accent-color: var(--accent, #7c6cf0);
            flex-shrink: 0;
            cursor: pointer;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-check-title {
            display: block;
            font-size: var(--font-sm, 13px);
            font-weight: 600;
            color: var(--cl-text-primary, #f4f4f8);
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-check-desc {
            display: block;
            font-size: var(--font-xs, 11px);
            color: var(--cl-text-secondary, rgba(255, 255, 255, 0.65));
            margin-top: 2px;
            line-height: 1.35;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-field {
            display: flex;
            flex-direction: column;
            gap: 5px;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-label {
            font-size: var(--font-sm, 13px);
            font-weight: 600;
            color: var(--cl-text-primary, #f4f4f8);
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-hint {
            font-size: var(--font-xs, 11px);
            color: var(--cl-text-secondary, rgba(255, 255, 255, 0.6));
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-textarea,
        #${TAG_NORMALIZER_MODAL_ID} .tn-input {
            width: 100%;
            box-sizing: border-box;
            padding: 8px 10px;
            border-radius: var(--radius-md, 8px);
            border: 1px solid var(--glass-border, rgba(255, 255, 255, 0.14));
            background: rgba(0, 0, 0, 0.25);
            color: var(--cl-text-primary, #f4f4f8);
            font-family: inherit;
            font-size: var(--font-sm, 13px);
            resize: vertical;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-textarea {
            font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
            font-size: 12px;
            min-height: 76px;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-tester {
            padding: 12px;
            border-radius: var(--radius-lg, 12px);
            background: rgba(var(--accent-rgb, 124, 108, 240), 0.08);
            border: 1px solid rgba(var(--accent-rgb, 124, 108, 240), 0.28);
            display: flex;
            flex-direction: column;
            gap: 8px;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-tester-head {
            display: flex;
            align-items: center;
            justify-content: space-between;
            gap: 8px;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-tester-stats {
            font-size: var(--font-xs, 11px);
            color: var(--cl-text-secondary, rgba(255, 255, 255, 0.7));
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-chip-list {
            display: flex;
            flex-wrap: wrap;
            gap: 6px;
            min-height: 28px;
            align-items: center;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-chip {
            display: inline-flex;
            align-items: center;
            padding: 3px 9px;
            border-radius: 999px;
            font-size: 12px;
            font-weight: 500;
            background: rgba(255, 255, 255, 0.09);
            border: 1px solid rgba(255, 255, 255, 0.16);
            color: var(--cl-text-primary, #f4f4f8);
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-empty {
            font-size: var(--font-xs, 12px);
            font-style: italic;
            color: var(--cl-text-secondary, rgba(255, 255, 255, 0.55));
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-footer-split {
            display: flex;
            align-items: center;
            justify-content: space-between;
            width: 100%;
            gap: 8px;
        }
        #${TAG_NORMALIZER_MODAL_ID} .tn-footer-right {
            display: flex;
            align-items: center;
            gap: 8px;
        }
    `;
    document.head.appendChild(style);
}

/**
 * Open the glassmorphic Smart Tag Auto-Normalizer configuration & live-test modal.
 * Safe no-op if called outside a browser DOM environment.
 */
export function openTagNormalizerModal() {
    if (typeof document === 'undefined' || !document.body) return null;

    document.getElementById(TAG_NORMALIZER_MODAL_ID)?.remove();
    ensureModalStyles();

    const initial = getTagNormalizerConfig();

    const modal = document.createElement('div');
    modal.id = TAG_NORMALIZER_MODAL_ID;
    modal.className = 'cl-modal-backdrop';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-labelledby', 'tnModalTitle');

    modal.innerHTML = `
        <div class="cl-modal tn-modal-content">
            <div class="cl-modal-header">
                <h2 id="tnModalTitle"><i class="fa-solid fa-wand-magic-sparkles"></i> Smart Tag Auto-Normalizer</h2>
                <button type="button" class="cl-modal-close" id="tnCloseBtn" aria-label="Close">&times;</button>
            </div>
            <div class="cl-modal-body tn-body">
                <div>
                    <div class="tn-section-title">Normalization Rules</div>
                    <div class="tn-toggles">
                        <label class="tn-check-row">
                            <input type="checkbox" id="tnEnabled" ${initial.enabled ? 'checked' : ''} />
                            <span>
                                <span class="tn-check-title">Enable Smart Tag Auto-Normalizer on Import</span>
                                <span class="tn-check-desc">Automatically clean, canonicalize, and deduplicate tags whenever cards are imported.</span>
                            </span>
                        </label>
                        <label class="tn-check-row">
                            <input type="checkbox" id="tnTrimAndDedupe" ${initial.trimAndDedupe ? 'checked' : ''} />
                            <span>
                                <span class="tn-check-title">Trim Whitespace &amp; Deduplicate</span>
                                <span class="tn-check-desc">Strips stray spaces/leading #, collapses extra spacing, and removes case-insensitive duplicates.</span>
                            </span>
                        </label>
                        <label class="tn-check-row">
                            <input type="checkbox" id="tnNormalizeCase" ${initial.normalizeCase ? 'checked' : ''} />
                            <span>
                                <span class="tn-check-title">Normalize Casing</span>
                                <span class="tn-check-desc">Applies consistent Title Case while preserving acronyms (NSFW, SFW, RPG, Sci-Fi, POV, OC, AI).</span>
                            </span>
                        </label>
                        <label class="tn-check-row">
                            <input type="checkbox" id="tnApplyDefaultAliases" ${initial.applyDefaultAliases ? 'checked' : ''} />
                            <span>
                                <span class="tn-check-title">Apply Built-in Aliases</span>
                                <span class="tn-check-desc">Unifies common synonyms (e.g. malepov &rarr; MalePOV, sci fi &rarr; Sci-Fi, sol &rarr; Slice of Life, world info &rarr; Lorebook).</span>
                            </span>
                        </label>
                        <label class="tn-check-row">
                            <input type="checkbox" id="tnStripNoiseTags" ${initial.stripNoiseTags ? 'checked' : ''} />
                            <span>
                                <span class="tn-check-title">Strip Noise Tags</span>
                                <span class="tn-check-desc">Removes boilerplate site/format tags (english, en, chub, janitorai, character archive, card, bot, imported, etc.).</span>
                            </span>
                        </label>
                    </div>
                </div>

                <div class="tn-field">
                    <label class="tn-label" for="tnCustomAliases">Custom Aliases</label>
                    <textarea class="tn-textarea" id="tnCustomAliases" placeholder="badtag => GoodTag&#10;dark-rom => Dark Romance">${escapeHtml(initial.customAliases)}</textarea>
                    <span class="tn-hint">One rule per line: <code>source =&gt; Target</code> (overrides built-in aliases; leave target blank to strip).</span>
                </div>

                <div class="tn-field">
                    <label class="tn-label" for="tnCustomStripTags">Custom Strip List</label>
                    <input type="text" class="tn-input" id="tnCustomStripTags" placeholder="tag1, tag2, spam" value="${escapeHtml(initial.customStripTags)}" />
                    <span class="tn-hint">Comma-separated tags to always remove on import (case-insensitive).</span>
                </div>

                <div class="tn-tester">
                    <div class="tn-tester-head">
                        <span class="tn-section-title" style="margin-bottom:0;"><i class="fa-solid fa-flask"></i> Live Tag Tester</span>
                        <span class="tn-tester-stats" id="tnTestStats"></span>
                    </div>
                    <input type="text" class="tn-input" id="tnTestInput" value="${escapeHtml(SAMPLE_TEST_TAGS)}" placeholder="Type comma-separated tags to preview normalization..." />
                    <div class="tn-chip-list" id="tnTestOutput"></div>
                </div>
            </div>
            <div class="cl-modal-footer">
                <div class="tn-footer-split">
                    <button type="button" class="cl-btn cl-btn-secondary" id="tnResetBtn">
                        <i class="fa-solid fa-rotate-left"></i> Reset Defaults
                    </button>
                    <div class="tn-footer-right">
                        <button type="button" class="cl-btn cl-btn-secondary" id="tnCancelBtn">Cancel</button>
                        <button type="button" class="cl-btn cl-btn-primary" id="tnSaveBtn">
                            <i class="fa-solid fa-check"></i> Save Rules
                        </button>
                    </div>
                </div>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const enabledCb = modal.querySelector('#tnEnabled');
    const trimCb = modal.querySelector('#tnTrimAndDedupe');
    const caseCb = modal.querySelector('#tnNormalizeCase');
    const aliasesCb = modal.querySelector('#tnApplyDefaultAliases');
    const noiseCb = modal.querySelector('#tnStripNoiseTags');
    const customAliasesEl = modal.querySelector('#tnCustomAliases');
    const customStripEl = modal.querySelector('#tnCustomStripTags');
    const testInputEl = modal.querySelector('#tnTestInput');
    const testOutputEl = modal.querySelector('#tnTestOutput');
    const testStatsEl = modal.querySelector('#tnTestStats');
    const resetBtn = modal.querySelector('#tnResetBtn');
    const cancelBtn = modal.querySelector('#tnCancelBtn');
    const closeBtn = modal.querySelector('#tnCloseBtn');
    const saveBtn = modal.querySelector('#tnSaveBtn');

    const readDraftConfig = () => ({
        enabled: Boolean(enabledCb.checked),
        trimAndDedupe: Boolean(trimCb.checked),
        normalizeCase: Boolean(caseCb.checked),
        applyDefaultAliases: Boolean(aliasesCb.checked),
        stripNoiseTags: Boolean(noiseCb.checked),
        customAliases: String(customAliasesEl.value || ''),
        customStripTags: String(customStripEl.value || ''),
    });

    const applyConfigToForm = (cfg) => {
        enabledCb.checked = Boolean(cfg.enabled);
        trimCb.checked = Boolean(cfg.trimAndDedupe);
        caseCb.checked = Boolean(cfg.normalizeCase);
        aliasesCb.checked = Boolean(cfg.applyDefaultAliases);
        noiseCb.checked = Boolean(cfg.stripNoiseTags);
        customAliasesEl.value = cfg.customAliases || '';
        customStripEl.value = cfg.customStripTags || '';
    };

    const renderLivePreview = () => {
        const draft = readDraftConfig();
        const rawParts = String(testInputEl.value || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean);
        const normalized = normalizeImportedTags(rawParts, draft);

        if (normalized.length === 0) {
            testOutputEl.innerHTML = '<span class="tn-empty">No tags remaining</span>';
        } else {
            testOutputEl.innerHTML = normalized
                .map(t => `<span class="tn-chip">${escapeHtml(t)}</span>`)
                .join('');
        }
        testStatsEl.textContent = `${rawParts.length} in \u2192 ${normalized.length} out`;
    };

    let closed = false;
    const onKeyDown = (e) => {
        if (e.key === 'Escape' && !closed) {
            e.preventDefault();
            closeModal();
        }
    };

    function closeModal() {
        if (closed) return;
        closed = true;
        document.removeEventListener('keydown', onKeyDown);
        modal.classList.remove('visible');
        setTimeout(() => modal.remove(), 200);
    }

    globalThis?.window?.registerOverlay?.({
        id: TAG_NORMALIZER_MODAL_ID,
        tier: 7,
        static: false,
        close: closeModal,
        visible: (el) => el.classList.contains('visible'),
    });

    let mousedownTarget = null;
    modal.addEventListener('mousedown', (e) => { mousedownTarget = e.target; });
    modal.addEventListener('click', (e) => {
        const startedOnBackdrop = mousedownTarget === modal;
        mousedownTarget = null;
        if (startedOnBackdrop && e.target === modal) closeModal();
    });

    document.addEventListener('keydown', onKeyDown);
    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);

    [enabledCb, trimCb, caseCb, aliasesCb, noiseCb].forEach(el => {
        el.addEventListener('change', renderLivePreview);
    });
    [customAliasesEl, customStripEl, testInputEl].forEach(el => {
        el.addEventListener('input', renderLivePreview);
    });

    resetBtn.addEventListener('click', () => {
        applyConfigToForm(DEFAULT_TAG_NORMALIZER_CONFIG);
        renderLivePreview();
    });

    saveBtn.addEventListener('click', () => {
        setTagNormalizerConfig(readDraftConfig());
        globalThis?.window?.showToast?.('Tag Normalizer rules saved', 'success');
        closeModal();
    });

    renderLivePreview();
    requestAnimationFrame(() => modal.classList.add('visible'));
    return modal;
}

if (typeof globalThis.window !== 'undefined') {
    globalThis.window.openTagNormalizerModal = openTagNormalizerModal;
}

export default {
    TAG_NORMALIZER_STORAGE_KEY,
    DEFAULT_TAG_NORMALIZER_CONFIG,
    DEFAULT_TAG_ALIASES,
    DEFAULT_NOISE_TAGS,
    parseCustomAliases,
    parseCustomStripTags,
    normalizeImportedTags,
    getTagNormalizerConfig,
    setTagNormalizerConfig,
    openTagNormalizerModal,
};
