// Anti-Slop / Low-Quality Bot Filter
// Assesses online character cards across all 11 providers + Multi-Site Search
// using fast client-side heuristics (token count, title/tagline quality, slop
// clichés, tag spam, community ratings, rich features, and custom blocklists)
// and hides or dims low-quality cards with transparent reason badges.

import CoreAPI from '../core-api.js';

export const ANTI_SLOP_STORAGE_KEY = 'cl_anti_slop_config_v1';

export const ANTI_SLOP_PRESETS = {
    relaxed: {
        label: 'Relaxed',
        threshold: 35,
        minTokens: 150,
        hideLockedByDefault: false,
    },
    balanced: {
        label: 'Balanced',
        threshold: 48,
        minTokens: 300,
        hideLockedByDefault: false,
    },
    strict: {
        label: 'Strict',
        threshold: 60,
        minTokens: 500,
        hideLockedByDefault: true,
    },
};

export const DEFAULT_ANTI_SLOP_CONFIG = {
    mode: 'hide',          // 'hide' | 'dim' | 'off'
    strictness: 'balanced', // 'relaxed' | 'balanced' | 'strict'
    hideLocked: false,
    showBadges: false,
    customBlocklist: '',
    blockedCreators: '',
};

// Low-effort / placeholder titles
const PLACEHOLDER_TITLE_RE = /^(?:test(?:ing|bot|card|\s*\d*)?|asdf+|qwerty+|untitled|unnamed|wip|work in progress|placeholder|blank|delete(?:\s*me)?|bot\s*\d+|char(?:acter)?\s*\d+|new\s*(?:bot|character)|my\s*first\s*(?:bot|char(?:acter)?)|none|n\/a|aaa+|xxx+|123+|\.{2,}|_+|-+)$/i;

// Low-effort / lazy taglines & descriptions
const LAZY_DESC_RE = /^(?:idk|i\s*don'?t\s*know|nothing|none|n\/a|no\s*description|wip|work\s*in\s*progress|test(?:ing)?|just\s*(?:chat|try\s*it|talk|rp)|read\s*(?:the\s*)?(?:first\s*message|greeting|intro)|see\s*first\s*message|desc(?:ription)?\s*here|made\s*out\s*of\s*boredom|i\s*was\s*bored|my\s*first\s*bot|have\s*fun|enjoy|\.+|-+)$/i;

// High-signal AI-slop / low-effort phrases in descriptions
const SLOP_PHRASE_PATTERNS = [
    /\b(?:made|generated|written)\s+(?:with|by)\s+(?:chatgpt|gpt-?3|gpt-?4|ai)\b/i,
    /\b(?:don'?t|do\s+not)\s+mind\s+the\s+voice\b|\bignore\s+the\s+voice\b/i,
    /\bidk\s+what\s+to\s+(?:put|write|say)\b/i,
    /\bi\s+(?:was|got)\s+bored\s+so\s+i\s+made\b/i,
    /\bshivers?\s+down\s+(?:your|their|his|her)\s+spine\b/i,
    /\bruin\s+you\s+for\s+anyone\s+else\b/i,
    /\btestament\s+to\b.*\btapestry\b|\btapestry\s+of\b/i,
    /\bministrations\b|\bpredatory\s+smirk\b|\bsmirks?\s+darkly\b/i,
    /\b(?:request(?:ed)?\s+bot|bot\s+request)\b.*\b(?:sorry\s+if\s+bad|barely\s+tried)\b/i,
];

// Joke / low-effort tags
const LOW_EFFORT_TAGS = new Set([
    'test', 'testing', 'wip', 'shitpost', 'troll', 'blank', 'placeholder',
    'low effort', 'low-effort', 'trash', 'joke bot', 'spam', 'delete',
]);

// ========================================
// PURE CONFIG & SCORING ENGINE (zero DOM)
// ========================================

/**
 * Parse compact stat strings such as "1.4K", "12,340", "450 tokens", "4.7".
 * @param {string|number} raw
 * @returns {number|null}
 */
export function parseCompactStat(raw) {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (!raw || typeof raw !== 'string') return null;
    const cleaned = raw.trim().replace(/,/g, '');
    const m = cleaned.match(/(\d+(?:\.\d+)?)\s*([kmb])?/i);
    if (!m) return null;
    let val = parseFloat(m[1]);
    if (!Number.isFinite(val)) return null;
    const suffix = (m[2] || '').toLowerCase();
    if (suffix === 'k') val *= 1_000;
    else if (suffix === 'm') val *= 1_000_000;
    else if (suffix === 'b') val *= 1_000_000_000;
    return val;
}

function countEmojis(text) {
    if (!text) return 0;
    const matches = String(text).match(/\p{Extended_Pictographic}/gu);
    return matches ? matches.length : 0;
}

function parseBlocklist(raw) {
    if (!raw || typeof raw !== 'string') return [];
    return raw
        .split(/[,\n]+/)
        .map(s => s.trim().toLowerCase())
        .filter(s => s.length >= 2);
}

function normalizeCreatorHandle(raw) {
    return String(raw || '').trim().replace(/^@+/, '').trim();
}

function parseBlockedCreatorsList(raw) {
    if (!raw) return [];
    const list = Array.isArray(raw) ? raw : String(raw).split(/[,\n]+/);
    const seen = new Set();
    const out = [];
    for (const entry of list) {
        const clean = normalizeCreatorHandle(entry);
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(clean);
    }
    return out;
}

/**
 * Return the list of blocked creator handles from config (or persisted Anti-Slop settings).
 * @param {Object} [config]
 * @returns {string[]}
 */
export function getBlockedCreators(config) {
    const raw = config !== undefined ? config?.blockedCreators : getAntiSlopConfig().blockedCreators;
    return parseBlockedCreatorsList(raw);
}

/**
 * Check whether a creator handle is on the blocked creators list (case-insensitive exact match).
 * @param {string} name
 * @param {Object} [config]
 * @returns {boolean}
 */
export function isCreatorBlocked(name, config) {
    const key = normalizeCreatorHandle(name).toLowerCase();
    if (!key) return false;
    return getBlockedCreators(config).some(c => c.toLowerCase() === key);
}

/**
 * Add a creator handle to the persistent Anti-Slop creator blocklist.
 * @param {string} name
 * @returns {boolean} true if added, false if empty or already blocked
 */
export function blockCreator(name) {
    const clean = normalizeCreatorHandle(name);
    if (!clean) return false;
    const current = getBlockedCreators();
    const key = clean.toLowerCase();
    if (current.some(c => c.toLowerCase() === key)) return false;
    const updated = [...current, clean];
    setAntiSlopConfig({ blockedCreators: updated.join(', ') });
    return true;
}

/**
 * Remove a creator handle from the persistent Anti-Slop creator blocklist.
 * @param {string} name
 * @returns {boolean} true if removed
 */
export function unblockCreator(name) {
    const key = normalizeCreatorHandle(name).toLowerCase();
    if (!key) return false;
    const current = getBlockedCreators();
    const next = current.filter(c => c.toLowerCase() !== key);
    if (next.length === current.length) return false;
    setAntiSlopConfig({ blockedCreators: next.join(', ') });
    return true;
}

/**
 * Assess a character card's quality on a 0–100 scale and return whether it should
 * be flagged as low-quality / slop along with human-readable reasons.
 *
 * @param {Object} card
 * @param {string} [card.name]
 * @param {string} [card.description]
 * @param {string} [card.creator]
 * @param {string[]} [card.tags]
 * @param {number|null} [card.tokens]
 * @param {number|null} [card.rating]        - 0..5 star rating if available
 * @param {number|null} [card.ratingCount]
 * @param {number|null} [card.downloads]
 * @param {number|null} [card.likes]
 * @param {boolean} [card.hasLorebook]
 * @param {boolean} [card.hasAltGreetings]
 * @param {boolean} [card.hasGallery]
 * @param {boolean} [card.isLocked]
 * @param {boolean} [card.inLibrary]
 * @param {boolean} [card.missingAvatar]
 * @param {Object} [config]
 * @returns {{ score: number, isSlop: boolean, grade: 'high'|'ok'|'low'|'slop', reasons: string[], bonuses: string[], exempt: boolean }}
 */
export function assessCardQuality(card = {}, config = DEFAULT_ANTI_SLOP_CONFIG) {
    const cfg = { ...DEFAULT_ANTI_SLOP_CONFIG, ...(config || {}) };
    const preset = ANTI_SLOP_PRESETS[cfg.strictness] || ANTI_SLOP_PRESETS.balanced;
    const threshold = preset.threshold;
    const minTokens = preset.minTokens;

    if (card.inLibrary) {
        return { score: 100, isSlop: false, grade: 'high', reasons: [], bonuses: ['In your library'], exempt: true };
    }

    let score = 65;
    const reasons = [];
    const bonuses = [];

    const name = String(card.name || '').trim();
    const desc = String(card.description || '').trim();
    const creator = String(card.creator || '').trim();
    const tags = Array.isArray(card.tags) ? card.tags.map(t => String(t || '').trim()).filter(Boolean) : [];
    const tokens = (card.tokens != null && Number.isFinite(Number(card.tokens)) && Number(card.tokens) > 0)
        ? Number(card.tokens)
        : null;
    const rating = (card.rating != null && Number.isFinite(Number(card.rating)) && Number(card.rating) > 0)
        ? Number(card.rating)
        : null;
    const ratingCount = Number(card.ratingCount) || 0;
    const downloads = Number(card.downloads) || 0;
    const likes = Number(card.likes) || 0;

    // 0. Blocked creator exact match (case-insensitive)
    if (creator && isCreatorBlocked(creator, cfg)) {
        score -= 70;
        reasons.push(`Blocked creator: "${creator}"`);
    }

    // 1. Custom blocklist (always flags immediately)
    const blockTerms = parseBlocklist(cfg.customBlocklist);
    if (blockTerms.length > 0) {
        const haystack = `${name} ${desc} ${creator} ${tags.join(' ')}`.toLowerCase();
        const hit = blockTerms.find(term => haystack.includes(term));
        if (hit) {
            score -= 55;
            reasons.push(`Blocked keyword: "${hit}"`);
        }
    }

    // 2. Title signals
    if (!name || name.length <= 1 || PLACEHOLDER_TITLE_RE.test(name) || /^[\W_\d]+$/.test(name)) {
        score -= 42;
        reasons.push('Placeholder / test title');
    } else {
        const letters = name.replace(/[^a-zA-Z]/g, '');
        if (letters.length >= 10 && letters === letters.toUpperCase()) {
            score -= 10;
            reasons.push('All-caps title');
        }
        if (countEmojis(name) >= 4 || /[!?]{4,}/.test(name)) {
            score -= 10;
            reasons.push('Emoji / punctuation spam');
        }
    }

    // 3. Token count signals (when site exposes token count)
    if (tokens !== null) {
        if (tokens < 150) {
            score -= 38;
            reasons.push(`Ultra-low tokens (${tokens})`);
        } else if (tokens < minTokens) {
            const penalty = tokens < 250 ? 26 : 18;
            score -= penalty;
            reasons.push(`Low tokens (${tokens} < ${minTokens})`);
        } else if (tokens >= 600 && tokens <= 4500) {
            score += 10;
            bonuses.push(`Well-sized (${tokens} tok)`);
        } else if (tokens > 12000 && !card.hasLorebook) {
            score -= 12;
            reasons.push(`Bloated unindexed card (${tokens} tok)`);
        }
    }

    // 4. Tagline / description quality
    if (card.description !== undefined) {
        if (!desc) {
            score -= 12;
            reasons.push('No description/tagline');
        } else if (LAZY_DESC_RE.test(desc)) {
            score -= 24;
            reasons.push('Low-effort placeholder tagline');
        } else if (desc.length < 18 && desc.toLowerCase() === name.toLowerCase()) {
            score -= 18;
            reasons.push('Description just repeats title');
        } else if (desc.length < 15) {
            score -= 14;
            reasons.push('Very short tagline');
        } else if (desc.length >= 80) {
            score += 8;
            bonuses.push('Detailed tagline');
        }

        // Slop cliché / lazy-bot phrase detection
        let slopHits = 0;
        for (const re of SLOP_PHRASE_PATTERNS) {
            if (re.test(desc)) slopHits++;
        }
        if (slopHits > 0) {
            score -= Math.min(30, slopHits * 18);
            reasons.push('Low-effort / AI-slop phrasing');
        }
    }

    // 5. Tags quality
    if (tags.length === 0) {
        score -= 8;
        reasons.push('No tags');
    } else {
        const lowerTags = tags.map(t => t.toLowerCase());
        const badTag = lowerTags.find(t => LOW_EFFORT_TAGS.has(t));
        if (badTag) {
            score -= 22;
            reasons.push(`Low-effort tag: "${badTag}"`);
        }
        if (tags.length > 25) {
            score -= 14;
            reasons.push(`Tag stuffing (${tags.length} tags)`);
        }
    }

    // 6. Community ratings & engagement
    if (rating !== null && (ratingCount >= 4 || ratingCount === 0)) {
        if (rating < 2.8) {
            score -= 28;
            reasons.push(`Low rating (${rating.toFixed(1)}★)`);
        } else if (rating < 3.4) {
            score -= 12;
            reasons.push(`Below-average rating (${rating.toFixed(1)}★)`);
        } else if (rating >= 4.3 && ratingCount >= 8) {
            score += 10;
            bonuses.push(`High rating (${rating.toFixed(1)}★)`);
        }
    }
    if (downloads >= 500 || likes >= 50) {
        score += 8;
        bonuses.push('Popular');
    }

    // 7. Rich card structure bonuses
    if (card.hasLorebook) {
        score += 12;
        bonuses.push('Has lorebook');
    }
    if (card.hasAltGreetings) {
        score += 8;
        bonuses.push('Alternate greetings');
    }
    if (card.hasGallery) {
        score += 4;
        bonuses.push('Gallery');
    }

    // 8. Hidden/locked definition & missing avatar
    const shouldFlagLocked = Boolean(cfg.hideLocked || preset.hideLockedByDefault);
    if (card.isLocked) {
        if (shouldFlagLocked) {
            score -= 30;
            reasons.push('Hidden / locked definition');
        } else {
            score -= 8;
            reasons.push('Hidden definition');
        }
    }
    if (card.missingAvatar) {
        score -= 10;
        reasons.push('Missing custom avatar');
    }

    const clamped = Math.max(0, Math.min(100, Math.round(score)));
    const isSlop = clamped < threshold;
    const grade = clamped >= 75 ? 'high' : (clamped >= threshold ? 'ok' : (clamped >= 30 ? 'low' : 'slop'));

    return {
        score: clamped,
        isSlop,
        grade,
        reasons,
        bonuses,
        exempt: false,
    };
}

// ========================================
// DEEP CARD DEFINITION QUALITY CHECK (ZERO-DOM)
// ========================================

const PROMPT_INJECTION_PATTERNS = [
    /\bignore\s+(?:all\s+)?(?:previous|prior|above|system)\s+instructions?\b/i,
    /\bdisregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|prompts?|rules?)\b/i,
    /\b(?:override|bypass)\s+(?:all\s+)?(?:safety|system)\s+(?:instructions?|prompts?|filters?)\b/i,
    /\bsystem\s+override\s*:/i,
    /\byou\s+are\s+now\s+(?:in\s+)?(?:developer|dan|jailbreak|unrestricted)\s+mode\b/i,
];

const AD_SPAM_PATTERNS = [
    /\bjoin\s+my\s+discord\b/i,
    /discord\.gg\/[a-z0-9-]+/i,
    /patreon\.com\/[^\s]+/i,
    /ko-fi\.com\/[^\s]+/i,
    /buymeacoffee\.com\/[^\s]+/i,
    /subscribestar\.[a-z]+\/[^\s]+/i,
];

const DEEP_SLOP_PHRASE_PATTERNS = [
    ...SLOP_PHRASE_PATTERNS,
    /\bcouldn'?t\s+help\s+but\b/i,
    /\beyes?\s+darkened\s+with\b/i,
    /\ba\s+mix\s+of\s+\w+\s+and\s+\w+\b/i,
    /\btowering\s+over\s+(?:you|\{\{user\}\})\b/i,
    /\bpins?\s+(?:you|\{\{user\}\})\s+against\s+(?:the\s+)?wall\b/i,
    /\bbarely\s+above\s+a\s+whisper\b/i,
    /\bdangerous\s+glint\b/i,
    /\bozone\s+and\b/i,
    /\bunspoken\s+promise\b/i,
    /\bbreath\s+hitch(?:ed|es|ing)?\b/i,
    /\bsending\s+(?:a\s+)?(?:jolt|shiver|wave)\b/i,
    /\bclaim\s+what'?s\s+(?:his|hers|mine)\b/i,
    /\bmine\.\s*all\s+mine\b/i,
    /\bpossessive\s+(?:grip|growl|smirk)\b/i,
    /\bhusky\s+voice\b/i,
    /\bchuckl(?:ed|es|ing)\s+darkly\b/i,
    /\bpang\s+of\s+(?:guilt|jealousy|regret|longing)\b/i,
];

function detectRepetitiveSentenceLoop(text) {
    if (!text || text.length < 90) return false;
    const chunks = String(text)
        .split(/(?:[.!?]+|\n+)/)
        .map(s => s.replace(/\s+/g, ' ').trim().toLowerCase())
        .filter(s => s.length >= 20);

    if (chunks.length >= 3) {
        const counts = new Map();
        for (const chunk of chunks) {
            const next = (counts.get(chunk) || 0) + 1;
            if (next >= 3) return true;
            counts.set(chunk, next);
        }
        if (chunks.length >= 4) {
            const dupRatio = (chunks.length - counts.size) / chunks.length;
            if (dupRatio >= 0.4) return true;
        }
    }

    // Also catch repeated 6-word loops inside a single run-on paragraph
    const words = String(text).toLowerCase().replace(/[^\p{L}\p{N}\s']/gu, ' ').split(/\s+/).filter(Boolean);
    if (words.length >= 24) {
        const ngramCounts = new Map();
        for (let i = 0; i <= words.length - 6; i++) {
            const gram = words.slice(i, i + 6).join(' ');
            const next = (ngramCounts.get(gram) || 0) + 1;
            if (next >= 3) return true;
            ngramCounts.set(gram, next);
        }
    }
    return false;
}

function countCharacterBookEntries(book) {
    if (!book || typeof book !== 'object') return 0;
    const entries = book.entries;
    if (Array.isArray(entries)) return entries.filter(Boolean).length;
    if (entries && typeof entries === 'object') return Object.keys(entries).length;
    return 0;
}

/**
 * Inspect a full V2/V3 character card definition (on preview or pre-import)
 * and return deep structural quality diagnostics.
 *
 * @param {Object} cardData - V2 wrapper `{ spec, data }` or flat card fields object
 * @param {Object} [config]
 * @returns {{ score: number, grade: 'high'|'ok'|'low'|'slop', verdict: string, issues: string[], strengths: string[] }}
 */
export function assessCardDeepQuality(cardData = {}, config = DEFAULT_ANTI_SLOP_CONFIG) {
    const cfg = { ...DEFAULT_ANTI_SLOP_CONFIG, ...(config || {}) };
    const d = (cardData && typeof cardData === 'object' && cardData.data && typeof cardData.data === 'object')
        ? cardData.data
        : (cardData && typeof cardData === 'object' ? cardData : {});

    const description = String(d.description || '').trim();
    const personality = String(d.personality || '').trim();
    const scenario = String(d.scenario || '').trim();
    const firstMes = String(d.first_mes || '').trim();
    const mesExample = String(d.mes_example || '').trim();
    const creatorNotes = String(d.creator_notes || '').trim();
    const creator = String(d.creator || '').trim();
    const altGreetings = Array.isArray(d.alternate_greetings)
        ? d.alternate_greetings.map(g => String(g || '').trim()).filter(Boolean)
        : [];
    const loreEntryCount = countCharacterBookEntries(d.character_book);

    let score = 74;
    const issues = [];
    const strengths = [];

    // 1. Blocked creator
    if (creator && isCreatorBlocked(creator, cfg)) {
        score -= 50;
        issues.push(`Blocked creator: "${creator}"`);
    }

    // 2. First message (greeting)
    if (!firstMes) {
        score -= 28;
        issues.push('Empty first message (missing greeting)');
    } else if (firstMes.length < 80) {
        score -= 18;
        issues.push(`Very short first message (${firstMes.length} chars)`);
    } else if (firstMes.length >= 250) {
        score += 8;
        strengths.push('Substantial opening greeting');
    }

    // 3. Description / core definition
    const defLength = description.length + personality.length;
    if (!description) {
        if (personality.length >= 100) {
            score -= 10;
            issues.push('Empty description field (definition only in personality)');
        } else {
            score -= 30;
            issues.push('Empty character description');
        }
    } else if (description.length < 100) {
        score -= 20;
        issues.push(`Very short description (${description.length} chars)`);
    } else if (description.length >= 400 || defLength >= 500) {
        score += 8;
        strengths.push('Detailed character description');
    }

    // 4. {{char}} / {{user}} formatting in long definitions
    const combinedDef = [description, personality, scenario].filter(Boolean).join('\n');
    const allPromptText = [description, personality, scenario, firstMes, mesExample].filter(Boolean).join('\n');
    const hasMacros = /\{\{(?:char|user)\}\}/i.test(allPromptText);
    if (combinedDef.length >= 500 && !hasMacros) {
        score -= 8;
        issues.push('Missing {{char}}/{{user}} placeholders in long definition');
    } else if (hasMacros) {
        score += 4;
        strengths.push('Uses {{char}}/{{user}} formatting');
    }

    // 5. Repetitive / copy-paste sentence loops in first_mes or description
    const firstMesLoop = detectRepetitiveSentenceLoop(firstMes);
    const descLoop = detectRepetitiveSentenceLoop(description);
    if (firstMesLoop || descLoop) {
        score -= 24;
        const where = firstMesLoop && descLoop
            ? 'first message and description'
            : (firstMesLoop ? 'first message' : 'description');
        issues.push(`Repetitive / copy-paste sentence loop in ${where}`);
    }

    // 6. Suspicious prompt-injection and ad/spam patterns
    const fullScanText = [description, personality, scenario, firstMes, mesExample, creatorNotes].filter(Boolean).join('\n');
    const hasInjection = PROMPT_INJECTION_PATTERNS.some(re => re.test(fullScanText));
    if (hasInjection) {
        score -= 32;
        issues.push('Suspicious prompt-injection pattern detected');
    }

    const promptAdSpam = AD_SPAM_PATTERNS.some(re => re.test(`${description}\n${firstMes}`));
    const anyAdSpam = promptAdSpam || AD_SPAM_PATTERNS.some(re => re.test(creatorNotes));
    if (anyAdSpam && defLength < 250) {
        score -= 30;
        issues.push('Promotional / ad-only card with minimal definition');
    } else if (promptAdSpam) {
        score -= 14;
        issues.push('Promotional / spam link inside character prompt');
    }

    // 7. Classic AI-slop phrase density in first_mes
    if (firstMes) {
        let slopHits = 0;
        for (const re of DEEP_SLOP_PHRASE_PATTERNS) {
            if (re.test(firstMes)) slopHits++;
        }
        if (slopHits >= 3 || (slopHits >= 2 && firstMes.length < 1200)) {
            score -= Math.min(26, 10 + slopHits * 5);
            issues.push(`High AI-slop cliché density in first message (${slopHits} hits)`);
        } else if (slopHits === 2) {
            score -= 10;
            issues.push('AI-slop cliché phrasing in first message');
        }
    }

    // 8. Rich structural strengths
    if (scenario.length >= 60) {
        score += 5;
        strengths.push('Defined scenario');
    }
    if (mesExample.length >= 80) {
        score += 6;
        strengths.push('Includes example dialogue');
    }
    if (altGreetings.length > 0) {
        score += 6;
        strengths.push(`${altGreetings.length} alternate greeting${altGreetings.length === 1 ? '' : 's'}`);
    }
    if (loreEntryCount > 0) {
        score += 8;
        strengths.push(`Embedded lorebook (${loreEntryCount} ${loreEntryCount === 1 ? 'entry' : 'entries'})`);
    }
    if (creatorNotes.length >= 40 && !(anyAdSpam && defLength < 250)) {
        score += 3;
        strengths.push('Includes creator notes');
    }

    const clamped = Math.max(0, Math.min(100, Math.round(score)));
    const preset = ANTI_SLOP_PRESETS[cfg.strictness] || ANTI_SLOP_PRESETS.balanced;
    const threshold = preset.threshold;
    const grade = clamped >= 75 ? 'high' : (clamped >= threshold ? 'ok' : (clamped >= 30 ? 'low' : 'slop'));
    const verdict = grade === 'high'
        ? 'High Quality'
        : grade === 'ok'
            ? 'Looks Good'
            : grade === 'low'
                ? 'Needs Review'
                : 'Low Quality / Potential Slop';

    return {
        score: clamped,
        grade,
        verdict,
        issues,
        strengths,
    };
}

/**
 * Render a clean, self-contained quality diagnostics banner suitable for
 * injection inside any online character preview modal.
 *
 * @param {{ score: number, grade: string, verdict: string, issues?: string[], strengths?: string[] }|null} deepResult
 * @returns {string}
 */
export function renderDeepQualityBannerHtml(deepResult) {
    if (!deepResult || typeof deepResult !== 'object') return '';
    const score = Number.isFinite(Number(deepResult.score)) ? Math.round(Number(deepResult.score)) : 0;
    const grade = ['high', 'ok', 'low', 'slop'].includes(deepResult.grade) ? deepResult.grade : 'ok';
    const verdict = String(deepResult.verdict || '');
    const issues = Array.isArray(deepResult.issues) ? deepResult.issues : [];
    const strengths = Array.isArray(deepResult.strengths) ? deepResult.strengths : [];

    const palette = {
        high: { border: 'rgba(74, 222, 128, 0.42)', bg: 'rgba(22, 163, 74, 0.14)', accent: '#4ade80', icon: 'fa-solid fa-circle-check' },
        ok:   { border: 'rgba(96, 165, 250, 0.38)', bg: 'rgba(59, 130, 246, 0.12)', accent: '#60a5fa', icon: 'fa-solid fa-shield-halved' },
        low:  { border: 'rgba(251, 191, 36, 0.48)', bg: 'rgba(245, 158, 11, 0.14)', accent: '#fbbf24', icon: 'fa-solid fa-triangle-exclamation' },
        slop: { border: 'rgba(248, 113, 113, 0.5)', bg: 'rgba(239, 68, 68, 0.15)', accent: '#f87171', icon: 'fa-solid fa-shield-virus' },
    }[grade];

    const issuesHtml = issues.length
        ? `<div class="cl-dq-chips cl-dq-issues" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:7px;">${
            issues.map(i => `<span class="cl-dq-chip issue" style="display:inline-flex;align-items:center;gap:4px;font-size:0.75rem;padding:2px 8px;border-radius:999px;background:rgba(239,68,68,0.16);border:1px solid rgba(248,113,113,0.35);color:#fecaca;"><i class="fa-solid fa-exclamation-circle"></i>${esc(i)}</span>`).join('')
        }</div>`
        : '';

    const strengthsHtml = strengths.length
        ? `<div class="cl-dq-chips cl-dq-strengths" style="display:flex;flex-wrap:wrap;gap:6px;margin-top:6px;">${
            strengths.slice(0, 5).map(s => `<span class="cl-dq-chip strength" style="display:inline-flex;align-items:center;gap:4px;font-size:0.75rem;padding:2px 8px;border-radius:999px;background:rgba(34,197,94,0.14);border:1px solid rgba(74,222,128,0.3);color:#bbf7d0;"><i class="fa-solid fa-check"></i>${esc(s)}</span>`).join('')
        }</div>`
        : '';

    return `
        <div class="cl-deep-quality-banner grade-${esc(grade)}" style="margin:10px 0;padding:10px 12px;border-radius:10px;border:1px solid ${palette.border};background:${palette.bg};">
            <div class="cl-dq-header" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
                <span style="display:inline-flex;align-items:center;gap:7px;font-weight:600;font-size:0.86rem;color:${palette.accent};">
                    <i class="${palette.icon}"></i>
                    <span>Deep Quality Check: ${esc(verdict)}</span>
                </span>
                <span class="cl-dq-score" style="font-size:0.78rem;font-weight:700;padding:2px 9px;border-radius:999px;background:rgba(0,0,0,0.32);border:1px solid ${palette.border};color:${palette.accent};">${score}/100</span>
            </div>
            ${issuesHtml}
            ${strengthsHtml}
        </div>
    `.trim();
}

// ========================================
// PERSISTENT CONFIG & RUNTIME STATE
// ========================================

let _configCache = null;
let _revealTemp = false;
let _lastStats = { hidden: 0, total: 0 };

function getBrowserStorage() {
    try {
        if (typeof window !== 'undefined' && window.localStorage) return window.localStorage;
    } catch { /* ignore */ }
    return null;
}

export function getAntiSlopConfig() {
    if (_configCache) return { ..._configCache };
    const store = getBrowserStorage();
    let parsed = null;
    try {
        const raw = store?.getItem(ANTI_SLOP_STORAGE_KEY);
        if (raw) parsed = JSON.parse(raw);
    } catch { /* ignore */ }
    _configCache = {
        ...DEFAULT_ANTI_SLOP_CONFIG,
        ...(parsed && typeof parsed === 'object' ? parsed : {}),
    };
    if (!['hide', 'dim', 'off'].includes(_configCache.mode)) _configCache.mode = 'hide';
    if (!ANTI_SLOP_PRESETS[_configCache.strictness]) _configCache.strictness = 'balanced';
    return { ..._configCache };
}

export function setAntiSlopConfig(partial) {
    const next = { ...getAntiSlopConfig(), ...(partial || {}) };
    if (!['hide', 'dim', 'off'].includes(next.mode)) next.mode = 'hide';
    if (!ANTI_SLOP_PRESETS[next.strictness]) next.strictness = 'balanced';
    _configCache = next;
    _revealTemp = false;
    try {
        getBrowserStorage()?.setItem(ANTI_SLOP_STORAGE_KEY, JSON.stringify(next));
    } catch { /* ignore */ }
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cl-antislop-changed', { detail: next }));
    }
    return { ...next };
}

export function isAntiSlopRevealTemp() {
    return _revealTemp;
}

export function toggleAntiSlopRevealTemp() {
    _revealTemp = !_revealTemp;
    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('cl-antislop-changed', { detail: getAntiSlopConfig() }));
    }
    return _revealTemp;
}

export function getLastAntiSlopStats() {
    return { ..._lastStats };
}

// ========================================
// DOM EXTRACTOR & UNIVERSAL GRID FILTER
// ========================================

/**
 * Extract structured quality signals from any provider's `.browse-card` DOM node.
 * Works uniformly across all 11 providers without modifying individual card templates.
 * @param {HTMLElement} cardEl
 * @returns {Object}
 */
export function extractCardSignalsFromDom(cardEl) {
    if (!cardEl) return {};
    const nameEl = cardEl.querySelector('.botbooru-card-name-text, .browse-card-name');
    const name = (nameEl?.textContent || '').trim();
    const creatorEl = cardEl.querySelector('.browse-card-creator-link, .browse-card-creator');
    const creator = (
        creatorEl?.dataset?.author
        || creatorEl?.dataset?.creatorName
        || creatorEl?.dataset?.writer
        || creatorEl?.textContent
        || ''
    ).trim().replace(/^by\s+/i, '').replace(/^@+/, '').trim();

    // Tagline/description: many providers store tagline in card.title or a desc element
    const descEl = cardEl.querySelector('.browse-card-desc, .browse-card-tagline, .browse-card-description');
    let description;
    if (descEl) {
        description = (descEl.textContent || '').trim();
    } else if (cardEl.hasAttribute('title')) {
        description = (cardEl.getAttribute('title') || '').trim();
    } else {
        description = undefined;
    }

    const tags = Array.from(cardEl.querySelectorAll('.browse-card-tag'))
        .map(el => (el.dataset?.tag || el.textContent || '').trim())
        .filter(Boolean);

    let tokens = null;
    let rating = null;
    let ratingCount = 0;
    let downloads = 0;
    let likes = 0;

    for (const stat of cardEl.querySelectorAll('.browse-card-stat')) {
        const title = (stat.getAttribute('title') || '').toLowerCase();
        const text = (stat.textContent || '').trim();
        const num = parseCompactStat(text);
        if (num == null) continue;
        if (title.includes('token')) {
            tokens = num;
        } else if (title.includes('rating')) {
            rating = num;
            const rc = title.match(/(\d+)\s*rating/);
            if (rc) ratingCount = Number(rc[1]) || 0;
        } else if (title.includes('download')) {
            downloads = num;
        } else if (title.includes('like') || title.includes('favorite') || title.includes('star')) {
            likes = Math.max(likes, num);
        }
    }

    const hasLorebook = Boolean(
        cardEl.querySelector('.browse-feature-badge .fa-book, .browse-feature-badge .fa-book-atlas, .has-lorebook')
    );
    const hasAltGreetings = Boolean(
        cardEl.querySelector('.browse-feature-badge .fa-comments, .has-greetings')
    );
    const hasGallery = Boolean(
        cardEl.querySelector('.browse-feature-badge .fa-images, .has-gallery')
    );
    const isLocked = Boolean(
        cardEl.querySelector('.browse-feature-badge .fa-lock, .browse-feature-badge .fa-eye-slash, .browse-locked-badge, .has-locked')
    );
    const inLibrary = cardEl.classList.contains('in-library');

    return {
        name,
        creator,
        description,
        tags,
        tokens,
        rating,
        ratingCount,
        downloads,
        likes,
        hasLorebook,
        hasAltGreetings,
        hasGallery,
        isLocked,
        inLibrary,
    };
}

/**
 * Assess and apply Anti-Slop hiding/dimming/badges to all `.browse-card` elements
 * inside a browse container.
 * @param {HTMLElement} container
 * @returns {{ total: number, flagged: number, hidden: number }}
 */
export function applyAntiSlopToContainer(container) {
    if (!container) return { total: 0, flagged: 0, hidden: 0 };
    const cfg = getAntiSlopConfig();
    const cards = container.querySelectorAll('.browse-card');
    let total = 0;
    let flagged = 0;
    let hidden = 0;

    for (const card of cards) {
        total++;
        card.classList.remove('cl-slop-hidden', 'cl-slop-dimmed');
        card.querySelector('.cl-quality-badge')?.remove();

        if (cfg.mode === 'off') {
            delete card.dataset.qualityScore;
            delete card.dataset.slopFlagged;
            continue;
        }

        const signals = extractCardSignalsFromDom(card);
        const result = assessCardQuality(signals, cfg);
        card.dataset.qualityScore = String(result.score);
        card.dataset.slopFlagged = result.isSlop ? '1' : '0';

        if (result.isSlop) {
            flagged++;
            const effectiveDim = cfg.mode === 'dim' || _revealTemp;
            if (effectiveDim) {
                card.classList.add('cl-slop-dimmed');
            } else {
                card.classList.add('cl-slop-hidden');
                hidden++;
            }
        }

        if (cfg.showBadges || (result.isSlop && (cfg.mode === 'dim' || _revealTemp))) {
            const imgWrap = card.querySelector('.browse-card-image');
            if (imgWrap) {
                const badge = document.createElement('span');
                badge.className = `cl-quality-badge grade-${result.grade}`;
                const reasonText = result.reasons.length
                    ? `Low quality (${result.score}/100): ${result.reasons.join(' · ')}`
                    : `Quality score: ${result.score}/100${result.bonuses.length ? ` (${result.bonuses.join(' · ')})` : ''}`;
                badge.title = reasonText;
                badge.innerHTML = result.isSlop
                    ? `<i class="fa-solid fa-filter"></i> ${result.score}`
                    : `Q:${result.score}`;
                imgWrap.appendChild(badge);
            }
        }
    }

    _lastStats = { total, flagged, hidden };
    updateAntiSlopBarIndicator();
    return { total, flagged, hidden };
}

/**
 * Re-apply Anti-Slop to all currently visible browse grids inside `#onlineView`.
 */
export function reapplyAntiSlopActiveGrids() {
    if (typeof document === 'undefined') return;
    const onlineView = document.getElementById('onlineView');
    if (!onlineView) return;
    applyAntiSlopToContainer(onlineView);
}

// ========================================
// INLINE POPOVER UI FOR #onlineActionsBar
// ========================================

function esc(str) {
    return CoreAPI.escapeHtml
        ? CoreAPI.escapeHtml(String(str ?? ''))
        : String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function updateAntiSlopBarIndicator() {
    const btn = document.getElementById('onlineBarAntiSlopBtn');
    if (!btn) return;
    const cfg = getAntiSlopConfig();
    const active = cfg.mode !== 'off';
    btn.classList.toggle('active', active);
    btn.classList.toggle('is-dim', cfg.mode === 'dim');

    const countBadge = _lastStats.flagged > 0 && active
        ? ` <span class="antislop-count-pill">${_revealTemp ? `${_lastStats.flagged} shown` : (cfg.mode === 'hide' ? `${_lastStats.hidden} hidden` : `${_lastStats.flagged} dim`)}</span>`
        : '';
    const label = cfg.mode === 'off'
        ? 'Anti-Slop: Off'
        : `Anti-Slop${countBadge}`;
    btn.innerHTML = `<i class="fa-solid fa-shield-virus"></i> ${label}`;
}

export function closeAntiSlopPopover() {
    document.getElementById('antiSlopPopover')?.remove();
}

export function toggleAntiSlopPopover(anchorBtn) {
    const existing = document.getElementById('antiSlopPopover');
    if (existing) {
        existing.remove();
        return;
    }
    if (!anchorBtn || typeof document === 'undefined') return;

    const cfg = getAntiSlopConfig();
    const pop = document.createElement('div');
    pop.id = 'antiSlopPopover';
    pop.className = 'antislop-popover';
    pop.innerHTML = `
        <div class="antislop-pop-header">
            <strong><i class="fa-solid fa-shield-virus"></i> Anti-Slop Quality Filter</strong>
            <button type="button" class="antislop-pop-close" id="antiSlopCloseBtn" title="Close">&times;</button>
        </div>
        <div class="antislop-pop-section">
            <label class="antislop-pop-label">Action</label>
            <div class="antislop-seg-group" data-seg="mode">
                <button type="button" class="antislop-seg-btn${cfg.mode === 'hide' ? ' active' : ''}" data-val="hide" title="Hide low-quality cards">Hide</button>
                <button type="button" class="antislop-seg-btn${cfg.mode === 'dim' ? ' active' : ''}" data-val="dim" title="Fade low-quality cards and show reasons">Dim</button>
                <button type="button" class="antislop-seg-btn${cfg.mode === 'off' ? ' active' : ''}" data-val="off" title="Disable filtering">Off</button>
            </div>
        </div>
        <div class="antislop-pop-section">
            <label class="antislop-pop-label">Strictness</label>
            <div class="antislop-seg-group" data-seg="strictness">
                <button type="button" class="antislop-seg-btn${cfg.strictness === 'relaxed' ? ' active' : ''}" data-val="relaxed" title="Score < 35 or < 150 tokens">Relaxed</button>
                <button type="button" class="antislop-seg-btn${cfg.strictness === 'balanced' ? ' active' : ''}" data-val="balanced" title="Score < 48 or < 300 tokens">Balanced</button>
                <button type="button" class="antislop-seg-btn${cfg.strictness === 'strict' ? ' active' : ''}" data-val="strict" title="Score < 60, < 500 tokens, or hidden definitions">Strict</button>
            </div>
        </div>
        <div class="antislop-pop-checks">
            <label><input type="checkbox" id="antiSlopHideLockedCb" ${cfg.hideLocked ? 'checked' : ''}> Flag hidden/locked definitions</label>
            <label><input type="checkbox" id="antiSlopShowBadgesCb" ${cfg.showBadges ? 'checked' : ''}> Show quality score badges (Q:0–100)</label>
        </div>
        <div class="antislop-pop-section">
            <label class="antislop-pop-label" for="antiSlopCustomBlockInput">Extra blocked words (comma-separated)</label>
            <input type="text" id="antiSlopCustomBlockInput" class="cl-input antislop-pop-input" placeholder="e.g. mafia, shitpost, test..." value="${esc(cfg.customBlocklist || '')}">
        </div>
        <div class="antislop-pop-section">
            <label class="antislop-pop-label" for="antiSlopBlockedCreatorsInput">Blocked creators (comma-separated)</label>
            <input type="text" id="antiSlopBlockedCreatorsInput" class="cl-input antislop-pop-input" placeholder="e.g. spammer1, badbotmaker..." value="${esc(cfg.blockedCreators || '')}">
        </div>
        <div class="antislop-pop-footer">
            <span class="antislop-pop-stats" id="antiSlopPopStats">
                ${_lastStats.total > 0 ? `${_lastStats.flagged} of ${_lastStats.total} cards flagged` : 'Active on all 11 online sites + Search All'}
            </span>
            ${_lastStats.flagged > 0 && cfg.mode === 'hide' ? `
                <button type="button" class="antislop-reveal-btn" id="antiSlopRevealBtn">
                    ${_revealTemp ? 'Re-hide' : 'Peek Hidden'}
                </button>` : ''}
        </div>
    `;

    document.body.appendChild(pop);

    // Position right below anchor button, clamped inside viewport
    const rect = anchorBtn.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const left = Math.max(12, Math.min(window.innerWidth - popRect.width - 12, rect.right - popRect.width));
    const top = Math.min(window.innerHeight - popRect.height - 12, rect.bottom + 8);
    pop.style.left = `${left}px`;
    pop.style.top = `${Math.max(12, top)}px`;

    const refreshPop = () => {
        reapplyAntiSlopActiveGrids();
        const statsEl = document.getElementById('antiSlopPopStats');
        if (statsEl) {
            statsEl.textContent = _lastStats.total > 0
                ? `${_lastStats.flagged} of ${_lastStats.total} cards flagged`
                : 'Active on all 13 online sites + Search All';
        }
    };

    pop.querySelectorAll('.antislop-seg-group').forEach(group => {
        const key = group.dataset.seg;
        group.addEventListener('click', (e) => {
            const btn = e.target.closest('.antislop-seg-btn');
            if (!btn) return;
            group.querySelectorAll('.antislop-seg-btn').forEach(b => b.classList.toggle('active', b === btn));
            setAntiSlopConfig({ [key]: btn.dataset.val });
            refreshPop();
        });
    });

    document.getElementById('antiSlopHideLockedCb')?.addEventListener('change', (e) => {
        setAntiSlopConfig({ hideLocked: e.target.checked });
        refreshPop();
    });
    document.getElementById('antiSlopShowBadgesCb')?.addEventListener('change', (e) => {
        setAntiSlopConfig({ showBadges: e.target.checked });
        refreshPop();
    });
    let blockTimer = null;
    document.getElementById('antiSlopCustomBlockInput')?.addEventListener('input', (e) => {
        clearTimeout(blockTimer);
        const val = e.target.value;
        blockTimer = setTimeout(() => {
            setAntiSlopConfig({ customBlocklist: val });
            refreshPop();
        }, 250);
    });
    let creatorBlockTimer = null;
    document.getElementById('antiSlopBlockedCreatorsInput')?.addEventListener('input', (e) => {
        clearTimeout(creatorBlockTimer);
        const val = e.target.value;
        creatorBlockTimer = setTimeout(() => {
            setAntiSlopConfig({ blockedCreators: val });
            refreshPop();
        }, 250);
    });
    document.getElementById('antiSlopRevealBtn')?.addEventListener('click', () => {
        const revealed = toggleAntiSlopRevealTemp();
        const rBtn = document.getElementById('antiSlopRevealBtn');
        if (rBtn) rBtn.textContent = revealed ? 'Re-hide' : 'Peek Hidden';
        refreshPop();
    });
    document.getElementById('antiSlopCloseBtn')?.addEventListener('click', closeAntiSlopPopover);

    // Click outside to close
    const onOutside = (e) => {
        if (!pop.isConnected) {
            document.removeEventListener('mousedown', onOutside, true);
            return;
        }
        if (pop.contains(e.target) || anchorBtn.contains(e.target)) return;
        closeAntiSlopPopover();
        document.removeEventListener('mousedown', onOutside, true);
    };
    setTimeout(() => document.addEventListener('mousedown', onOutside, true), 0);
}

if (typeof window !== 'undefined') {
    window.addEventListener('cl-antislop-changed', () => {
        reapplyAntiSlopActiveGrids();
        updateAntiSlopBarIndicator();
    });
    window.AntiSlopFilter = {
        getConfig: getAntiSlopConfig,
        setConfig: setAntiSlopConfig,
        assessCardQuality,
        assessCardDeepQuality,
        renderDeepQualityBannerHtml,
        blockCreator,
        unblockCreator,
        isCreatorBlocked,
        getBlockedCreators,
        reapply: reapplyAntiSlopActiveGrids,
    };
}
