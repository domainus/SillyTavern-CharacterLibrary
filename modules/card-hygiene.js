// Card Hygiene, Token Breakdown, Linter, Avatar PNG Optimizer & Full Library ZIP Backup
//
// Pure functions (`estimateTokens`, `computeCardTokenBreakdown`, `lintCharacterCard`,
// `createZipBytes`, `createZipBlob`) avoid all top-level DOM/window access so they can
// be imported and tested directly under Node (`node --test`).

// ========================================
// CONSTANTS
// ========================================

const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/g;

const MAX_AVATAR_BYTES_WARN = 2 * 1024 * 1024;      // 2 MB linter threshold
const OPTIMIZE_HIGHLIGHT_BYTES = 1 * 1024 * 1024;   // 1 MB UI highlight threshold
const OPTIMIZE_MAX_DIMENSION = 1024;                 // Max longest side in px

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];

const KNOWN_PROVIDER_EXTENSION_KEYS = [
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
];

const SEVERITY_ORDER = { error: 0, warning: 1, info: 2 };

// Precomputed IEEE 802.3 CRC-32 lookup table (shared by PKZIP and PNG fallback)
const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(bytes) {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i++) {
        crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

// ========================================
// 1. TOKEN ESTIMATOR (PURE)
// ========================================

/**
 * Fast, deterministic token estimator for English, CJK, and mixed text.
 * Uses `Math.ceil(len / 4)` for Latin/ASCII text, normalizes repeated whitespace,
 * and weights CJK ideographs/kana/hangul (~1 token/char). Returns 0 for empty input.
 *
 * @param {string|null|undefined} text
 * @returns {number}
 */
export function estimateTokens(text) {
    if (text == null) return 0;
    const raw = typeof text === 'string' ? text : String(text);
    const normalized = raw
        .trim()
        .replace(/[ \t]+/g, ' ')
        .replace(/\r\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n');
    if (!normalized) return 0;

    const cjkMatches = normalized.match(CJK_CHAR_RE);
    const cjkCount = cjkMatches ? cjkMatches.length : 0;
    const nonCjkLen = normalized.length - cjkCount;

    return Math.ceil(nonCjkLen / 4 + cjkCount);
}

// ========================================
// 2. CARD TOKEN BREAKDOWN (PURE)
// ========================================

function getCardData(char) {
    if (!char || typeof char !== 'object') return {};
    return (char.data && typeof char.data === 'object') ? char.data : char;
}

function readCardField(char, field) {
    if (!char || typeof char !== 'object') return '';
    const d = getCardData(char);
    const val = d[field] !== undefined && d[field] !== null ? d[field] : char[field];
    return typeof val === 'string' ? val : (val != null ? String(val) : '');
}

function readDepthPromptText(char) {
    if (!char || typeof char !== 'object') return '';
    const d = getCardData(char);
    const prompt = d.extensions?.depth_prompt?.prompt
        ?? char.extensions?.depth_prompt?.prompt
        ?? '';
    return typeof prompt === 'string' ? prompt : '';
}

function readAlternateGreetings(char) {
    if (!char || typeof char !== 'object') return [];
    const d = getCardData(char);
    const arr = Array.isArray(d.alternate_greetings)
        ? d.alternate_greetings
        : (Array.isArray(char.alternate_greetings) ? char.alternate_greetings : []);
    return arr.filter(g => typeof g === 'string');
}

function readCardTags(char) {
    if (!char || typeof char !== 'object') return [];
    const d = getCardData(char);
    const raw = Array.isArray(d.tags) && d.tags.length > 0
        ? d.tags
        : (Array.isArray(char.tags) ? char.tags : (Array.isArray(d.tags) ? d.tags : []));
    return raw
        .map(t => (typeof t === 'string' ? t.trim() : ''))
        .filter(Boolean);
}

function readLorebookEntries(char) {
    if (!char || typeof char !== 'object') return [];
    const d = getCardData(char);
    const book = d.character_book ?? char.character_book ?? null;
    if (!book || typeof book !== 'object' || !book.entries) return [];
    if (Array.isArray(book.entries)) return book.entries;
    if (typeof book.entries === 'object') return Object.values(book.entries);
    return [];
}

/**
 * Compute per-field token counts grouped into Permanent, Temporary, and Embedded Lorebook.
 *
 * @param {Object} char - SillyTavern character object (V1 or V2)
 * @returns {{
 *   permanent: { description: number, personality: number, scenario: number, depth_prompt: number, system_prompt: number, post_history_instructions: number, total: number },
 *   temporary: { first_mes: number, alternate_greetings: number, mes_example: number, creator_notes: number, total: number },
 *   lorebook: { entryCount: number, tokens: number },
 *   grandTotal: number
 * }}
 */
export function computeCardTokenBreakdown(char) {
    if (!char || typeof char !== 'object') {
        return {
            permanent: {
                description: 0,
                personality: 0,
                scenario: 0,
                depth_prompt: 0,
                system_prompt: 0,
                post_history_instructions: 0,
                total: 0,
            },
            temporary: {
                first_mes: 0,
                alternate_greetings: 0,
                mes_example: 0,
                creator_notes: 0,
                total: 0,
            },
            lorebook: {
                entryCount: 0,
                tokens: 0,
            },
            grandTotal: 0,
        };
    }

    const d = getCardData(char);

    const description = estimateTokens(readCardField(char, 'description'));
    const personality = estimateTokens(readCardField(char, 'personality'));
    const scenario = estimateTokens(readCardField(char, 'scenario'));
    const depth_prompt = estimateTokens(readDepthPromptText(char));
    const system_prompt = estimateTokens(readCardField(char, 'system_prompt'));
    const post_history_instructions = estimateTokens(readCardField(char, 'post_history_instructions'));
    const permanentTotal = description + personality + scenario + depth_prompt + system_prompt + post_history_instructions;

    const first_mes = estimateTokens(readCardField(char, 'first_mes'));
    const altGreetings = readAlternateGreetings(char);
    let alternate_greetings = 0;
    for (const g of altGreetings) {
        alternate_greetings += estimateTokens(g);
    }
    const mes_example = estimateTokens(readCardField(char, 'mes_example'));
    const creatorNotesText = readCardField(char, 'creator_notes')
        || (typeof d.creatorcomment === 'string' ? d.creatorcomment : '')
        || (typeof char.creatorcomment === 'string' ? char.creatorcomment : '');
    const creator_notes = estimateTokens(creatorNotesText);
    const temporaryTotal = first_mes + alternate_greetings + mes_example + creator_notes;

    const entries = readLorebookEntries(char);
    let lorebookTokens = 0;
    for (const entry of entries) {
        if (entry && typeof entry.content === 'string') {
            lorebookTokens += estimateTokens(entry.content);
        }
    }

    const grandTotal = permanentTotal + temporaryTotal + lorebookTokens;

    return {
        permanent: {
            description,
            personality,
            scenario,
            depth_prompt,
            system_prompt,
            post_history_instructions,
            total: permanentTotal,
        },
        temporary: {
            first_mes,
            alternate_greetings,
            mes_example,
            creator_notes,
            total: temporaryTotal,
        },
        lorebook: {
            entryCount: entries.length,
            tokens: lorebookTokens,
        },
        grandTotal,
    };
}

// ========================================
// 3. CHARACTER CARD LINTER (PURE)
// ========================================

// Broken SillyTavern macro patterns:
// 1. Single-brace {char} or {user} (not inside {{...}})
const SINGLE_BRACE_MACRO_RE = /(?<!\{)\{(char|user)\}(?!\})/gi;
// 2. Mismatched opening double-brace with single closing brace: {{char}, {{random::a::b}
const MISMATCHED_OPEN_MACRO_RE = /(?<!\{)\{\{\s*[a-zA-Z_][\w:.-]*(?:\s*::[^{}\n]*)?\s*\}(?!\})/g;
// 3. Mismatched single opening brace with double closing brace: {char}}, {user}}
const MISMATCHED_CLOSE_MACRO_RE = /(?<!\{)\{\s*[a-zA-Z_][\w-]*\s*\}\}(?!\})/g;
// 4. Stray whitespace inside {{ char }} or {{ user }}
const SPACED_MACRO_RE = /\{\{(?:\s+(?:char|user)\s*|(?:char|user)\s+)\}\}/gi;

// Unreplaced template placeholder patterns
const PLACEHOLDER_PATTERNS = [
    /\[(?:insert|enter|add|your|character|describe|write|replace|todo|placeholder|fill\s+in)[^\]]{0,60}\]/i,
    /\b(?:TODO|FIXME|TBD)\s*:/i,
    /<(?:character\s+name|char\s+name|your\s+name|insert\b[^>]{0,40}|placeholder|name\s+here)>/i,
];

function findMalformedMacros(text) {
    if (!text || typeof text !== 'string') return [];
    const found = [];
    const seen = new Set();

    const collect = (re) => {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(text)) !== null) {
            const snippet = m[0];
            if (!seen.has(snippet)) {
                seen.add(snippet);
                found.push(snippet);
                if (found.length >= 4) return;
            }
        }
    };

    collect(SINGLE_BRACE_MACRO_RE);
    if (found.length < 4) collect(MISMATCHED_OPEN_MACRO_RE);
    if (found.length < 4) collect(MISMATCHED_CLOSE_MACRO_RE);
    if (found.length < 4) collect(SPACED_MACRO_RE);

    return found;
}

function findPlaceholderMatch(text) {
    if (!text || typeof text !== 'string') return null;
    for (const re of PLACEHOLDER_PATTERNS) {
        const m = text.match(re);
        if (m) return m[0];
    }
    return null;
}

/**
 * Lint a character card for missing fields, malformed SillyTavern macros,
 * unreplaced placeholders, context bloat, tag hygiene, and oversized avatars.
 *
 * @param {Object} char - SillyTavern character object
 * @param {Object} [options={}]
 * @param {number} [options.avatarBytes] - Size of the character PNG in bytes
 * @returns {Array<{ severity: 'error'|'warning'|'info', code: string, field: string, message: string }>}
 */
export function lintCharacterCard(char, options = {}) {
    const issues = [];
    if (!char || typeof char !== 'object') return issues;

    const description = readCardField(char, 'description');
    const personality = readCardField(char, 'personality');
    const scenario = readCardField(char, 'scenario');
    const firstMes = readCardField(char, 'first_mes');
    const mesExample = readCardField(char, 'mes_example');
    const depthPrompt = readDepthPromptText(char);
    const altGreetings = readAlternateGreetings(char);

    // 1. missing_description
    const trimmedDesc = description.trim();
    if (!trimmedDesc) {
        issues.push({
            severity: 'warning',
            code: 'missing_description',
            field: 'description',
            message: 'Description is empty.',
        });
    } else if (trimmedDesc.length < 20) {
        issues.push({
            severity: 'warning',
            code: 'missing_description',
            field: 'description',
            message: `Description is very short (${trimmedDesc.length} chars; recommended at least 20).`,
        });
    }

    // 2. missing_greeting
    if (!firstMes.trim()) {
        issues.push({
            severity: 'warning',
            code: 'missing_greeting',
            field: 'first_mes',
            message: 'First message (greeting) is empty.',
        });
    }

    // 3. malformed_macro & 4. placeholder_text across all key prompt fields
    const fieldsToScan = [
        { field: 'description', text: description },
        { field: 'personality', text: personality },
        { field: 'scenario', text: scenario },
        { field: 'first_mes', text: firstMes },
        { field: 'mes_example', text: mesExample },
        { field: 'depth_prompt.prompt', text: depthPrompt },
    ];
    for (let i = 0; i < altGreetings.length; i++) {
        fieldsToScan.push({ field: `alternate_greetings[${i}]`, text: altGreetings[i] });
    }

    for (const item of fieldsToScan) {
        if (!item.text) continue;

        const badMacros = findMalformedMacros(item.text);
        if (badMacros.length > 0) {
            const sample = badMacros.slice(0, 3).map(s => `"${s}"`).join(', ');
            const extra = badMacros.length > 3 ? ' …' : '';
            issues.push({
                severity: 'error',
                code: 'malformed_macro',
                field: item.field,
                message: `Malformed SillyTavern macro in ${item.field}: ${sample}${extra}. Use {{char}} / {{user}} with no inner spaces.`,
            });
        }

        const placeholder = findPlaceholderMatch(item.text);
        if (placeholder) {
            issues.push({
                severity: 'warning',
                code: 'placeholder_text',
                field: item.field,
                message: `Possible unreplaced placeholder in ${item.field}: "${placeholder}".`,
            });
        }
    }

    // 5. high_permanent_tokens
    const breakdown = computeCardTokenBreakdown(char);
    if (breakdown.permanent.total > 2500) {
        issues.push({
            severity: 'warning',
            code: 'high_permanent_tokens',
            field: 'permanent',
            message: `High permanent context usage (~${breakdown.permanent.total.toLocaleString()} tokens sent every turn; > 2,500 may crowd chat history).`,
        });
    } else if (breakdown.permanent.total > 1500) {
        issues.push({
            severity: 'info',
            code: 'high_permanent_tokens',
            field: 'permanent',
            message: `Elevated permanent context usage (~${breakdown.permanent.total.toLocaleString()} tokens sent every turn).`,
        });
    }

    // 6. no_tags & 8. duplicate_tags
    const tags = readCardTags(char);
    if (tags.length === 0) {
        issues.push({
            severity: 'info',
            code: 'no_tags',
            field: 'tags',
            message: 'Character has no tags.',
        });
    } else {
        const seenLower = new Map();
        const dupes = new Set();
        for (const tag of tags) {
            const key = tag.toLowerCase();
            if (seenLower.has(key)) {
                dupes.add(seenLower.get(key));
            } else {
                seenLower.set(key, tag);
            }
        }
        if (dupes.size > 0) {
            const list = [...dupes].slice(0, 5).join(', ');
            issues.push({
                severity: 'info',
                code: 'duplicate_tags',
                field: 'tags',
                message: `Case-insensitive duplicate tag${dupes.size === 1 ? '' : 's'} detected: ${list}.`,
            });
        }
    }

    // 7. oversized_avatar
    const avatarBytes = Number(options?.avatarBytes);
    if (Number.isFinite(avatarBytes) && avatarBytes > MAX_AVATAR_BYTES_WARN) {
        const mb = (avatarBytes / (1024 * 1024)).toFixed(2);
        issues.push({
            severity: 'warning',
            code: 'oversized_avatar',
            field: 'avatar',
            message: `Avatar PNG is ${mb} MB (over 2 MB). Optimizing can reduce disk usage and load times.`,
        });
    }

    issues.sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9));
    return issues;
}

// ========================================
// 4. ZERO-DEPENDENCY PKZIP WRITER (PURE)
// ========================================

function toDosTimeDate(date) {
    const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
    const year = Math.max(1980, Math.min(2107, d.getFullYear()));
    const dosTime = ((d.getHours() & 0x1f) << 11)
        | ((d.getMinutes() & 0x3f) << 5)
        | ((d.getSeconds() >> 1) & 0x1f);
    const dosDate = (((year - 1980) & 0x7f) << 9)
        | (((d.getMonth() + 1) & 0x0f) << 5)
        | (d.getDate() & 0x1f);
    return { dosTime, dosDate };
}

function normalizeZipEntryName(name) {
    return String(name || 'file')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '')
        || 'file';
}

function toUint8Array(data, encoder) {
    if (data instanceof Uint8Array) return data;
    if (typeof data === 'string') return encoder.encode(data);
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
        return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    if (data == null) return new Uint8Array(0);
    return encoder.encode(String(data));
}

/**
 * Build a standard PKZIP archive (method 0 Store, IEEE CRC-32, UTF-8 filename flag 0x0800)
 * compatible with macOS Finder, Windows Explorer, Linux `unzip`, and Python `zipfile`.
 *
 * @param {Array<{ name: string, data: Uint8Array|ArrayBuffer|string, date?: Date }>} entries
 * @returns {Uint8Array}
 */
export function createZipBytes(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const encoder = new TextEncoder();
    const defaultDate = new Date();

    const prepared = [];
    let localTotalBytes = 0;
    let centralTotalBytes = 0;

    for (const entry of list) {
        const cleanName = normalizeZipEntryName(entry?.name);
        const nameBytes = encoder.encode(cleanName);
        const dataBytes = toUint8Array(entry?.data, encoder);
        const checksum = crc32(dataBytes);
        const { dosTime, dosDate } = toDosTimeDate(entry?.date || defaultDate);

        const localOffset = localTotalBytes;
        localTotalBytes += 30 + nameBytes.length + dataBytes.length;
        centralTotalBytes += 46 + nameBytes.length;

        prepared.push({
            nameBytes,
            dataBytes,
            checksum,
            dosTime,
            dosDate,
            localOffset,
        });
    }

    const totalSize = localTotalBytes + centralTotalBytes + 22;
    const out = new Uint8Array(totalSize);
    const view = new DataView(out.buffer);
    const UTF8_FLAG = 0x0800;

    let offset = 0;

    // 1. Local File Headers + raw file data
    for (const item of prepared) {
        view.setUint32(offset, 0x04034b50, true);       // Local file header signature
        view.setUint16(offset + 4, 20, true);           // Version needed to extract (2.0)
        view.setUint16(offset + 6, UTF8_FLAG, true);    // General purpose bit flag (UTF-8)
        view.setUint16(offset + 8, 0, true);            // Compression method (0 = Store)
        view.setUint16(offset + 10, item.dosTime, true);// Last mod file time
        view.setUint16(offset + 12, item.dosDate, true);// Last mod file date
        view.setUint32(offset + 14, item.checksum, true); // CRC-32
        view.setUint32(offset + 18, item.dataBytes.length, true); // Compressed size
        view.setUint32(offset + 22, item.dataBytes.length, true); // Uncompressed size
        view.setUint16(offset + 26, item.nameBytes.length, true); // File name length
        view.setUint16(offset + 28, 0, true);           // Extra field length
        offset += 30;

        out.set(item.nameBytes, offset);
        offset += item.nameBytes.length;

        out.set(item.dataBytes, offset);
        offset += item.dataBytes.length;
    }

    const centralDirOffset = offset;

    // 2. Central Directory File Headers
    for (const item of prepared) {
        view.setUint32(offset, 0x02014b50, true);       // Central directory header signature
        view.setUint16(offset + 4, 20, true);           // Version made by (MS-DOS 2.0)
        view.setUint16(offset + 6, 20, true);           // Version needed to extract (2.0)
        view.setUint16(offset + 8, UTF8_FLAG, true);    // General purpose bit flag (UTF-8)
        view.setUint16(offset + 10, 0, true);           // Compression method (0 = Store)
        view.setUint16(offset + 12, item.dosTime, true);// Last mod file time
        view.setUint16(offset + 14, item.dosDate, true);// Last mod file date
        view.setUint32(offset + 16, item.checksum, true); // CRC-32
        view.setUint32(offset + 20, item.dataBytes.length, true); // Compressed size
        view.setUint32(offset + 24, item.dataBytes.length, true); // Uncompressed size
        view.setUint16(offset + 28, item.nameBytes.length, true); // File name length
        view.setUint16(offset + 30, 0, true);           // Extra field length
        view.setUint16(offset + 32, 0, true);           // File comment length
        view.setUint16(offset + 34, 0, true);           // Disk number start
        view.setUint16(offset + 36, 0, true);           // Internal file attributes
        view.setUint32(offset + 38, 0, true);           // External file attributes
        view.setUint32(offset + 42, item.localOffset, true); // Relative offset of local header
        offset += 46;

        out.set(item.nameBytes, offset);
        offset += item.nameBytes.length;
    }

    // 3. End of Central Directory Record (EOCD)
    const count = prepared.length;
    view.setUint32(offset, 0x06054b50, true);           // EOCD signature
    view.setUint16(offset + 4, 0, true);                // Number of this disk
    view.setUint16(offset + 6, 0, true);                // Disk where central directory starts
    view.setUint16(offset + 8, count & 0xffff, true);   // Entries on this disk
    view.setUint16(offset + 10, count & 0xffff, true);  // Total entries
    view.setUint32(offset + 12, centralTotalBytes, true); // Size of central directory
    view.setUint32(offset + 16, centralDirOffset, true);  // Offset of central directory
    view.setUint16(offset + 20, 0, true);               // ZIP comment length

    return out;
}

/**
 * Wrap `createZipBytes(entries)` in an `application/zip` Blob.
 *
 * @param {Array<{ name: string, data: Uint8Array|ArrayBuffer|string, date?: Date }>} entries
 * @returns {Blob}
 */
export function createZipBlob(entries) {
    const bytes = createZipBytes(entries);
    return new Blob([bytes], { type: 'application/zip' });
}

// ========================================
// RUNTIME / PNG / UI HELPERS (BROWSER-SAFE)
// ========================================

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

function getCSRFToken(deps) {
    if (typeof deps?.getCSRFToken === 'function') return deps.getCSRFToken();
    return globalThis?.window?.getCSRFToken?.() || '';
}

function showToast(deps, message, type = 'info', duration = 3500) {
    if (typeof deps?.showToast === 'function') return deps.showToast(message, type, duration);
    globalThis?.window?.showToast?.(message, type, duration);
}

function formatBytes(bytes) {
    if (!Number.isFinite(bytes) || bytes < 0) return 'Unknown';
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024).toLocaleString()} KB`;
    return `${bytes} B`;
}

function hasPngSignature(bytes) {
    if (!bytes || bytes.length < 8) return false;
    for (let i = 0; i < 8; i++) {
        if (bytes[i] !== PNG_SIGNATURE[i]) return false;
    }
    return true;
}

function decodeBase64Utf8(base64) {
    const clean = String(base64 || '').replace(/\s+/g, '');
    if (typeof atob === 'function') {
        const binary = atob(clean);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder('utf-8').decode(bytes);
    }
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(clean, 'base64').toString('utf-8');
    }
    throw new Error('Base64 decoding unavailable');
}

function encodeBase64Utf8(str) {
    const bytes = new TextEncoder().encode(String(str));
    if (typeof btoa === 'function') {
        let binary = '';
        const chunkSz = 32768;
        for (let i = 0; i < bytes.length; i += chunkSz) {
            binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunkSz, bytes.length)));
        }
        return btoa(binary);
    }
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(bytes).toString('base64');
    }
    throw new Error('Base64 encoding unavailable');
}

function extractCardJsonFromPngFallback(pngBuffer) {
    try {
        const bytes = pngBuffer instanceof Uint8Array ? pngBuffer : new Uint8Array(pngBuffer);
        if (!hasPngSignature(bytes)) return null;
        let pos = 8;
        while (pos + 12 <= bytes.length) {
            const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
            const length = view.getUint32(0, false);
            const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
            const dataStart = pos + 8;
            const dataEnd = dataStart + length;
            const chunkEnd = dataEnd + 4;
            if (chunkEnd > bytes.length) break;

            if (type === 'tEXt' || type === 'iTXt') {
                let keyword = '';
                let keywordEnd = -1;
                for (let i = dataStart; i < Math.min(dataEnd, dataStart + 40); i++) {
                    if (bytes[i] === 0) {
                        keywordEnd = i;
                        break;
                    }
                    keyword += String.fromCharCode(bytes[i]);
                }
                if (keywordEnd !== -1 && keyword.toLowerCase() === 'chara') {
                    let textStart = keywordEnd + 1;
                    if (type === 'iTXt') {
                        if (bytes[textStart] !== 0) {
                            pos = chunkEnd;
                            continue;
                        }
                        textStart += 2;
                        while (textStart < dataEnd && bytes[textStart] !== 0) textStart++;
                        textStart++;
                        while (textStart < dataEnd && bytes[textStart] !== 0) textStart++;
                        textStart++;
                    }
                    const slice = bytes.subarray(textStart, dataEnd);
                    let b64 = '';
                    const chunkSz = 32768;
                    for (let i = 0; i < slice.length; i += chunkSz) {
                        b64 += String.fromCharCode.apply(null, slice.subarray(i, Math.min(i + chunkSz, slice.length)));
                    }
                    return JSON.parse(decodeBase64Utf8(b64));
                }
            }
            if (type === 'IEND') break;
            pos = chunkEnd;
        }
    } catch { /* ignore */ }
    return null;
}

function createPngTextChunk(keyword, text) {
    const encoder = new TextEncoder();
    const keyBytes = encoder.encode(keyword);
    const valBytes = encoder.encode(text);
    const dataLen = keyBytes.length + 1 + valBytes.length;
    const chunk = new Uint8Array(12 + dataLen);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, dataLen, false);
    chunk[4] = 0x74; // 't'
    chunk[5] = 0x45; // 'E'
    chunk[6] = 0x58; // 'X'
    chunk[7] = 0x74; // 't'
    chunk.set(keyBytes, 8);
    chunk[8 + keyBytes.length] = 0;
    chunk.set(valBytes, 8 + keyBytes.length + 1);
    const checksum = crc32(chunk.subarray(4, 8 + dataLen));
    view.setUint32(8 + dataLen, checksum, false);
    return chunk;
}

function embedCardJsonInPngFallback(pngBuffer, characterJson) {
    const bytes = pngBuffer instanceof Uint8Array ? pngBuffer : new Uint8Array(pngBuffer);
    if (!hasPngSignature(bytes)) throw new Error('Invalid PNG file');

    const ranges = [];
    let pos = 8;
    while (pos + 12 <= bytes.length) {
        const view = new DataView(bytes.buffer, bytes.byteOffset + pos, 8);
        const length = view.getUint32(0, false);
        const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
        const chunkEnd = pos + 12 + length;
        if (chunkEnd > bytes.length) break;

        let skip = false;
        if (type === 'tEXt' || type === 'iTXt' || type === 'zTXt') {
            let kw = '';
            for (let i = pos + 8; i < Math.min(pos + 8 + length, pos + 28); i++) {
                if (bytes[i] === 0) break;
                kw += String.fromCharCode(bytes[i]);
            }
            const kwLower = kw.toLowerCase();
            if (kwLower === 'chara' || kwLower === 'ccv3') skip = true;
        }
        ranges.push({ start: pos, end: chunkEnd, type, skip });
        pos = chunkEnd;
        if (type === 'IEND') break;
    }

    const iendIdx = ranges.findIndex(r => r.type === 'IEND');
    if (iendIdx === -1) throw new Error('Invalid PNG: IEND chunk not found');

    const b64 = encodeBase64Utf8(JSON.stringify(characterJson));
    const textChunk = createPngTextChunk('chara', b64);

    let totalSize = 8 + textChunk.length;
    for (const r of ranges) {
        if (!r.skip) totalSize += (r.end - r.start);
    }

    const out = new Uint8Array(totalSize);
    out.set(bytes.subarray(0, 8), 0);
    let offset = 8;
    for (let i = 0; i < ranges.length; i++) {
        if (i === iendIdx) {
            out.set(textChunk, offset);
            offset += textChunk.length;
        }
        const r = ranges[i];
        if (!r.skip) {
            out.set(bytes.subarray(r.start, r.end), offset);
            offset += (r.end - r.start);
        }
    }
    return out;
}

async function resolveApiRequest(deps, endpoint, method = 'GET', data = null, signal = undefined) {
    const fn = deps?.apiRequest || globalThis?.window?.apiRequest;
    if (typeof fn === 'function' && !signal) {
        return fn(endpoint, method, data);
    }
    const csrfToken = getCSRFToken(deps);
    const headers = {};
    if (data != null) headers['Content-Type'] = 'application/json';
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    return fetch(`/api${endpoint}`, {
        method,
        headers,
        body: data != null ? JSON.stringify(data) : undefined,
        signal,
    });
}

async function probeAvatarSize(avatarUrl, signal) {
    try {
        const headResp = await fetch(avatarUrl, { method: 'HEAD', cache: 'no-store', signal });
        if (headResp.ok) {
            const cl = headResp.headers.get('content-length');
            if (cl != null && cl !== '') {
                const parsed = Number(cl);
                if (Number.isFinite(parsed) && parsed > 0) return parsed;
            }
        }
    } catch (err) {
        if (err?.name === 'AbortError') throw err;
    }

    try {
        const getResp = await fetch(avatarUrl, { method: 'GET', cache: 'no-store', signal });
        if (getResp.ok) {
            const blob = await getResp.blob();
            return blob.size;
        }
    } catch (err) {
        if (err?.name === 'AbortError') throw err;
    }

    return null;
}

async function reencodeAvatarPng(originalBuffer, maxSide = OPTIMIZE_MAX_DIMENSION) {
    const blob = new Blob([originalBuffer], { type: 'image/png' });

    // Prefer createImageBitmap + OffscreenCanvas, fall back to HTMLImageElement + <canvas>
    if (typeof createImageBitmap === 'function') {
        const bitmap = await createImageBitmap(blob);
        try {
            const origW = bitmap.width;
            const origH = bitmap.height;
            const longest = Math.max(origW, origH);
            const scale = longest > maxSide ? (maxSide / longest) : 1;
            const targetW = Math.max(1, Math.round(origW * scale));
            const targetH = Math.max(1, Math.round(origH * scale));

            if (typeof OffscreenCanvas === 'function') {
                const canvas = new OffscreenCanvas(targetW, targetH);
                const ctx = canvas.getContext('2d');
                ctx.imageSmoothingEnabled = true;
                ctx.imageSmoothingQuality = 'high';
                ctx.drawImage(bitmap, 0, 0, targetW, targetH);
                const outBlob = await canvas.convertToBlob({ type: 'image/png' });
                return {
                    buffer: await outBlob.arrayBuffer(),
                    origWidth: origW,
                    origHeight: origH,
                    width: targetW,
                    height: targetH,
                };
            }

            const canvas = document.createElement('canvas');
            canvas.width = targetW;
            canvas.height = targetH;
            const ctx = canvas.getContext('2d');
            ctx.imageSmoothingEnabled = true;
            ctx.imageSmoothingQuality = 'high';
            ctx.drawImage(bitmap, 0, 0, targetW, targetH);
            const outBlob = await new Promise((resolve, reject) => {
                canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Canvas PNG export failed'))), 'image/png');
            });
            return {
                buffer: await outBlob.arrayBuffer(),
                origWidth: origW,
                origHeight: origH,
                width: targetW,
                height: targetH,
            };
        } finally {
            bitmap.close?.();
        }
    }

    // Fallback via Image element
    const objUrl = URL.createObjectURL(blob);
    try {
        const img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Could not decode avatar image'));
            el.src = objUrl;
        });
        const origW = img.naturalWidth || img.width;
        const origH = img.naturalHeight || img.height;
        const longest = Math.max(origW, origH);
        const scale = longest > maxSide ? (maxSide / longest) : 1;
        const targetW = Math.max(1, Math.round(origW * scale));
        const targetH = Math.max(1, Math.round(origH * scale));

        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, targetW, targetH);
        const outBlob = await new Promise((resolve, reject) => {
            canvas.toBlob(b => (b ? resolve(b) : reject(new Error('Canvas PNG export failed'))), 'image/png');
        });
        return {
            buffer: await outBlob.arrayBuffer(),
            origWidth: origW,
            origHeight: origH,
            width: targetW,
            height: targetH,
        };
    } finally {
        URL.revokeObjectURL(objUrl);
    }
}

function downloadBlob(blob, filename, deps) {
    const helper = deps?.downloadBlobAsFile || globalThis?.window?.downloadBlobAsFile;
    if (typeof helper === 'function') {
        helper(blob, filename);
        return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
        a.remove();
        URL.revokeObjectURL(url);
    }, 1000);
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

function registerModalOverlay(id, closeFn) {
    globalThis?.window?.registerOverlay?.({
        id,
        tier: 7,
        static: false,
        close: () => closeFn(),
        visible: (el) => el.classList.contains('visible'),
    });
}

function extractProviderLinks(char) {
    const links = {};
    const ext = char?.data?.extensions || char?.extensions || {};
    const keys = new Set(KNOWN_PROVIDER_EXTENSION_KEYS);
    try {
        const providers = globalThis?.window?.ProviderRegistry?.getAllProviders?.() || [];
        for (const p of providers) {
            if (p?.id) keys.add(p.id);
        }
    } catch { /* ignore */ }

    for (const key of keys) {
        const val = ext[key];
        if (val && typeof val === 'object' && Object.keys(val).length > 0) {
            const entry = {};
            if (val.full_path) entry.full_path = val.full_path;
            if (val.id !== undefined) entry.id = val.id;
            if (val.url) entry.url = val.url;
            if (val.source_url) entry.source_url = val.source_url;
            if (val.slug) entry.slug = val.slug;
            links[key] = Object.keys(entry).length > 0 ? entry : val;
        }
    }
    return links;
}

function sanitizeArchiveFilename(name, fallback = 'item') {
    const cleaned = String(name || '')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 120);
    return cleaned || fallback;
}

// ========================================
// 5. CARD HYGIENE PANEL (UI)
// ========================================

function renderIssuesHtml(issues) {
    if (!issues || issues.length === 0) {
        return `
            <div class="cl-hygiene-clean-badge">
                <i class="fa-solid fa-circle-check"></i>
                <span>No issues detected</span>
            </div>
        `;
    }

    const iconFor = {
        error: 'fa-circle-xmark',
        warning: 'fa-triangle-exclamation',
        info: 'fa-circle-info',
    };

    return `
        <ul class="cl-hygiene-issues">
            ${issues.map(issue => `
                <li class="cl-hygiene-issue cl-hygiene-severity-${escapeHtml(issue.severity)}">
                    <i class="fa-solid ${iconFor[issue.severity] || 'fa-circle-info'} cl-hygiene-issue-icon"></i>
                    <span class="cl-hygiene-issue-body">
                        <span class="cl-hygiene-issue-field">${escapeHtml(issue.field)}</span>
                        <span class="cl-hygiene-issue-msg">${escapeHtml(issue.message)}</span>
                    </span>
                </li>
            `).join('')}
        </ul>
    `;
}

function buildStatusPillHtml(issues) {
    if (!issues || issues.length === 0) {
        return `<span class="cl-hygiene-pill cl-hygiene-pill-clean"><i class="fa-solid fa-check"></i> Clean</span>`;
    }
    const errors = issues.filter(i => i.severity === 'error').length;
    const warnings = issues.filter(i => i.severity === 'warning').length;
    const infos = issues.filter(i => i.severity === 'info').length;

    if (errors > 0) {
        return `<span class="cl-hygiene-pill cl-hygiene-pill-error"><i class="fa-solid fa-circle-xmark"></i> ${errors} error${errors === 1 ? '' : 's'}${warnings ? `, ${warnings} warn` : ''}</span>`;
    }
    if (warnings > 0) {
        return `<span class="cl-hygiene-pill cl-hygiene-pill-warning"><i class="fa-solid fa-triangle-exclamation"></i> ${warnings} warning${warnings === 1 ? '' : 's'}</span>`;
    }
    return `<span class="cl-hygiene-pill cl-hygiene-pill-info"><i class="fa-solid fa-circle-info"></i> ${infos} note${infos === 1 ? '' : 's'}</span>`;
}

/**
 * Render the collapsible Card Health, Token Breakdown & Avatar Optimizer panel
 * inside `container` (used in `#pane-details`).
 *
 * @param {HTMLElement} container
 * @param {Object} char
 * @param {Object} [deps={}]
 * @returns {Promise<void>}
 */
export async function renderCardHygienePanel(container, char, deps = {}) {
    if (!container) return;
    if (!char || typeof char !== 'object') {
        container.innerHTML = '';
        return;
    }

    const renderId = (container._hygieneRenderId || 0) + 1;
    container._hygieneRenderId = renderId;

    const breakdown = computeCardTokenBreakdown(char);
    let currentAvatarBytes = null;
    let currentIssues = lintCharacterCard(char);

    const total = breakdown.grandTotal || 0;
    const permPct = total > 0 ? (breakdown.permanent.total / total) * 100 : 0;
    const tempPct = total > 0 ? (breakdown.temporary.total / total) * 100 : 0;
    const lorePct = total > 0 ? (breakdown.lorebook.tokens / total) * 100 : 0;

    const fieldRows = [
        { label: 'Description', group: 'permanent', value: breakdown.permanent.description },
        { label: 'Personality', group: 'permanent', value: breakdown.permanent.personality },
        { label: 'Scenario', group: 'permanent', value: breakdown.permanent.scenario },
        { label: "Character's Note", group: 'permanent', value: breakdown.permanent.depth_prompt },
        { label: 'System Prompt', group: 'permanent', value: breakdown.permanent.system_prompt },
        { label: 'Post-History', group: 'permanent', value: breakdown.permanent.post_history_instructions },
        { label: 'First Message', group: 'temporary', value: breakdown.temporary.first_mes },
        { label: 'Alt Greetings', group: 'temporary', value: breakdown.temporary.alternate_greetings },
        { label: 'Example Dialogue', group: 'temporary', value: breakdown.temporary.mes_example },
        { label: "Creator's Notes", group: 'temporary', value: breakdown.temporary.creator_notes },
        {
            label: `Lorebook (${breakdown.lorebook.entryCount})`,
            group: 'lorebook',
            value: breakdown.lorebook.tokens,
        },
    ];

    container.innerHTML = `
        <details class="detail-collapsible cl-hygiene-panel">
            <summary class="cl-hygiene-summary">
                <span class="cl-hygiene-summary-title">
                    <i class="fa-solid fa-heart-pulse"></i>
                    <span>Card Health &amp; Tokens</span>
                </span>
                <span class="cl-hygiene-pills">
                    <span class="cl-hygiene-pill cl-hygiene-pill-tokens" title="Permanent tokens sent every turn / Grand total">
                        ~${breakdown.permanent.total.toLocaleString()} perm · ~${total.toLocaleString()} total
                    </span>
                    <span class="cl-hygiene-status-slot">${buildStatusPillHtml(currentIssues)}</span>
                    <span class="cl-hygiene-size-slot"></span>
                </span>
            </summary>
            <div class="detail-collapsible-body cl-hygiene-body">
                <div class="cl-hygiene-section">
                    <div class="cl-hygiene-section-header">
                        <span class="cl-hygiene-section-title">Estimated Token Budget</span>
                        <span class="cl-hygiene-grand-total">~${total.toLocaleString()} total tokens</span>
                    </div>

                    <div class="cl-hygiene-token-bar" role="img" aria-label="Token distribution: Permanent ${breakdown.permanent.total}, Temporary ${breakdown.temporary.total}, Lorebook ${breakdown.lorebook.tokens}">
                        ${total > 0 ? `
                            <div class="cl-hygiene-seg cl-hygiene-seg-permanent" style="width: ${permPct.toFixed(2)}%" title="Permanent: ~${breakdown.permanent.total.toLocaleString()} tokens (${Math.round(permPct)}%)"></div>
                            <div class="cl-hygiene-seg cl-hygiene-seg-temporary" style="width: ${tempPct.toFixed(2)}%" title="Temporary: ~${breakdown.temporary.total.toLocaleString()} tokens (${Math.round(tempPct)}%)"></div>
                            <div class="cl-hygiene-seg cl-hygiene-seg-lorebook" style="width: ${lorePct.toFixed(2)}%" title="Embedded Lorebook: ~${breakdown.lorebook.tokens.toLocaleString()} tokens (${Math.round(lorePct)}%)"></div>
                        ` : `<div class="cl-hygiene-seg cl-hygiene-seg-empty" style="width: 100%"></div>`}
                    </div>

                    <div class="cl-hygiene-legend">
                        <span class="cl-hygiene-legend-item">
                            <span class="cl-hygiene-dot cl-hygiene-dot-permanent"></span>
                            Permanent: <strong>${breakdown.permanent.total.toLocaleString()}</strong>
                        </span>
                        <span class="cl-hygiene-legend-item">
                            <span class="cl-hygiene-dot cl-hygiene-dot-temporary"></span>
                            Temporary: <strong>${breakdown.temporary.total.toLocaleString()}</strong>
                        </span>
                        <span class="cl-hygiene-legend-item">
                            <span class="cl-hygiene-dot cl-hygiene-dot-lorebook"></span>
                            Lorebook: <strong>${breakdown.lorebook.tokens.toLocaleString()}</strong>
                        </span>
                    </div>

                    <div class="cl-hygiene-field-grid">
                        ${fieldRows.map(row => `
                            <div class="cl-hygiene-field-item cl-hygiene-group-${row.group}${row.value === 0 ? ' is-zero' : ''}">
                                <span class="cl-hygiene-field-label">${escapeHtml(row.label)}</span>
                                <span class="cl-hygiene-field-value">${row.value.toLocaleString()}</span>
                            </div>
                        `).join('')}
                    </div>
                </div>

                <div class="cl-hygiene-section">
                    <div class="cl-hygiene-section-header">
                        <span class="cl-hygiene-section-title">Card Linter</span>
                    </div>
                    <div class="cl-hygiene-issues-slot">
                        ${renderIssuesHtml(currentIssues)}
                    </div>
                </div>

                ${char.avatar ? `
                    <div class="cl-hygiene-section cl-hygiene-avatar-section">
                        <div class="cl-hygiene-avatar-row">
                            <div class="cl-hygiene-avatar-info">
                                <i class="fa-solid fa-image"></i>
                                <span class="cl-hygiene-avatar-size-text">Checking avatar PNG size…</span>
                            </div>
                            <button type="button" class="glass-btn cl-hygiene-optimize-btn" title="Resize up to 1024px and re-encode PNG in-place while preserving card data, chats, and gallery">
                                <i class="fa-solid fa-compress"></i>
                                <span>Optimize Avatar PNG</span>
                            </button>
                        </div>
                        <div class="cl-hygiene-avatar-result hidden"></div>
                    </div>
                ` : ''}
            </div>
        </details>
    `;

    const statusSlot = container.querySelector('.cl-hygiene-status-slot');
    const sizeSlot = container.querySelector('.cl-hygiene-size-slot');
    const issuesSlot = container.querySelector('.cl-hygiene-issues-slot');
    const avatarSizeText = container.querySelector('.cl-hygiene-avatar-size-text');
    const optimizeBtn = container.querySelector('.cl-hygiene-optimize-btn');
    const optimizeResultEl = container.querySelector('.cl-hygiene-avatar-result');

    const updateAvatarSizeUI = (bytes) => {
        currentAvatarBytes = bytes;
        currentIssues = lintCharacterCard(char, bytes != null ? { avatarBytes: bytes } : {});
        if (statusSlot) statusSlot.innerHTML = buildStatusPillHtml(currentIssues);
        if (issuesSlot) issuesSlot.innerHTML = renderIssuesHtml(currentIssues);

        if (bytes == null) {
            if (sizeSlot) sizeSlot.innerHTML = '';
            if (avatarSizeText) avatarSizeText.textContent = 'Avatar PNG size unavailable';
            return;
        }

        const label = formatBytes(bytes);
        const isOver2MB = bytes > MAX_AVATAR_BYTES_WARN;
        const isOver1MB = bytes > OPTIMIZE_HIGHLIGHT_BYTES;

        if (sizeSlot) {
            const cls = isOver2MB
                ? 'cl-hygiene-pill cl-hygiene-pill-warning'
                : (isOver1MB ? 'cl-hygiene-pill cl-hygiene-pill-info' : 'cl-hygiene-pill cl-hygiene-pill-muted');
            sizeSlot.innerHTML = `<span class="${cls}" title="Avatar PNG file size">${escapeHtml(label)}</span>`;
        }
        if (avatarSizeText) {
            avatarSizeText.textContent = `Avatar PNG: ${label}${isOver1MB ? ' (can be optimized)' : ''}`;
        }
        if (optimizeBtn) {
            optimizeBtn.classList.toggle('cl-hygiene-optimize-recommended', isOver1MB);
        }
    };

    if (optimizeBtn && char.avatar) {
        optimizeBtn.addEventListener('click', async () => {
            if (optimizeBtn.disabled) return;
            optimizeBtn.disabled = true;
            const origBtnHtml = optimizeBtn.innerHTML;
            optimizeBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Optimizing…</span>';
            if (optimizeResultEl) {
                optimizeResultEl.classList.add('hidden');
                optimizeResultEl.textContent = '';
            }

            try {
                const avatarUrl = `/characters/${encodeURIComponent(char.avatar)}?_t=${Date.now()}`;
                const resp = await fetch(avatarUrl, { cache: 'no-store' });
                if (!resp.ok) throw new Error(`Failed to fetch avatar (HTTP ${resp.status})`);
                const originalBuffer = await resp.arrayBuffer();
                const origBytes = originalBuffer.byteLength;

                // Extract existing V2 card JSON from the PNG before re-encoding
                const extractFn = deps.extractCharacterDataFromPng
                    || globalThis?.window?.extractCharacterDataFromPng
                    || extractCardJsonFromPngFallback;
                const extractedCard = extractFn(originalBuffer) || extractCardJsonFromPngFallback(originalBuffer);

                // Resize (max 1024px longest side) & re-encode PNG on offscreen canvas
                const encoded = await reencodeAvatarPng(originalBuffer, OPTIMIZE_MAX_DIMENSION);

                // Re-embed preserved V2 card data into the optimized PNG
                let finalPngBytes = new Uint8Array(encoded.buffer);
                if (extractedCard) {
                    const embedFn = deps.embedCharacterDataInPng
                        || globalThis?.window?.embedCharacterDataInPng
                        || embedCardJsonInPngFallback;
                    const embedded = embedFn(encoded.buffer, extractedCard);
                    if (embedded) {
                        finalPngBytes = embedded instanceof Uint8Array ? embedded : new Uint8Array(embedded);
                    }
                }

                const newBytes = finalPngBytes.byteLength;
                const savedBytes = origBytes - newBytes;

                if (savedBytes <= 0) {
                    const msg = `Avatar is already optimal (${formatBytes(origBytes)}, ${encoded.origWidth}×${encoded.origHeight}).`;
                    if (optimizeResultEl) {
                        optimizeResultEl.textContent = msg;
                        optimizeResultEl.className = 'cl-hygiene-avatar-result cl-hygiene-result-info';
                    }
                    showToast(deps, msg, 'info');
                    return;
                }

                // Upload in-place via POST /api/characters/edit-avatar (preserves chats/gallery/snapshots)
                const formData = new FormData();
                formData.append('avatar', new File([finalPngBytes], 'avatar.png', { type: 'image/png' }));
                formData.append('avatar_url', char.avatar);

                const csrfToken = getCSRFToken(deps);
                const uploadResp = await fetch('/api/characters/edit-avatar', {
                    method: 'POST',
                    headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {},
                    body: formData,
                });
                if (!uploadResp.ok) {
                    const errText = await uploadResp.text().catch(() => '');
                    throw new Error(`Upload failed (HTTP ${uploadResp.status}): ${errText}`);
                }

                // Bust avatar caches and notify app/ST
                (deps.bumpAvatarCacheBust || globalThis?.window?.bumpAvatarCacheBust)?.(char.avatar);
                if (typeof deps.refreshCharacter === 'function') {
                    await deps.refreshCharacter(char.avatar);
                } else {
                    globalThis?.window?.notifySTCharacterEdited?.(char.avatar);
                }

                // Re-probe actual on-disk size after ST re-embeds card JSON
                const verifiedBytes = await probeAvatarSize(`/characters/${encodeURIComponent(char.avatar)}?_t=${Date.now()}`);
                const finalDiskBytes = verifiedBytes ?? newBytes;
                const finalSavedBytes = Math.max(0, origBytes - finalDiskBytes);
                const savedKb = Math.round(finalSavedBytes / 1024);
                const pctSaved = origBytes > 0 ? Math.round((finalSavedBytes / origBytes) * 100) : 0;

                if (container._hygieneRenderId === renderId && container.isConnected) {
                    updateAvatarSizeUI(finalDiskBytes);
                    const dimsNote = (encoded.origWidth !== encoded.width || encoded.origHeight !== encoded.height)
                        ? ` · ${encoded.origWidth}×${encoded.origHeight} → ${encoded.width}×${encoded.height}`
                        : '';
                    const summaryMsg = `Saved ${savedKb.toLocaleString()} KB (${formatBytes(origBytes)} → ${formatBytes(finalDiskBytes)}, -${pctSaved}%${dimsNote})`;
                    if (optimizeResultEl) {
                        optimizeResultEl.innerHTML = `<i class="fa-solid fa-circle-check"></i> <span>${escapeHtml(summaryMsg)}</span>`;
                        optimizeResultEl.className = 'cl-hygiene-avatar-result cl-hygiene-result-success';
                    }
                    showToast(deps, `Avatar optimized: ${summaryMsg}`, 'success', 4500);
                }
            } catch (err) {
                console.error('[CardHygiene] Avatar optimization failed:', err);
                const errMsg = err?.message || 'Avatar optimization failed.';
                if (optimizeResultEl && container._hygieneRenderId === renderId) {
                    optimizeResultEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> <span>${escapeHtml(errMsg)}</span>`;
                    optimizeResultEl.className = 'cl-hygiene-avatar-result cl-hygiene-result-error';
                }
                showToast(deps, errMsg, 'error');
            } finally {
                if (container._hygieneRenderId === renderId && optimizeBtn.isConnected) {
                    optimizeBtn.disabled = false;
                    optimizeBtn.innerHTML = origBtnHtml;
                }
            }
        });
    }

    // Async avatar file size check (non-blocking)
    if (char.avatar) {
        const avatarUrl = `/characters/${encodeURIComponent(char.avatar)}`;
        probeAvatarSize(avatarUrl).then((bytes) => {
            if (container._hygieneRenderId !== renderId || !container.isConnected) return;
            updateAvatarSizeUI(bytes);
        }).catch(() => {
            if (container._hygieneRenderId !== renderId || !container.isConnected) return;
            updateAvatarSizeUI(null);
        });
    }
}

// ========================================
// 6. FULL LIBRARY BACKUP EXPORT MODAL (UI)
// ========================================

/**
 * Open the glassmorphic Backup & ZIP Export modal (`#backupExportModal`).
 * Exports Character PNGs, Linked World Info JSONs, optional Gallery Media,
 * and `manifest.json` into a standard downloadable ZIP archive.
 *
 * @param {Array<Object>} characters - Currently selected or filtered characters
 * @param {Object} [deps={}]
 * @returns {Promise<void>}
 */
export async function openBackupExportModal(characters, deps = {}) {
    const filteredList = Array.isArray(characters) ? characters.filter(Boolean) : [];
    const getAllFn = deps.getAllCharacters || globalThis?.window?.getAllCharacters;
    const allListRaw = typeof getAllFn === 'function' ? getAllFn() : filteredList;
    const allList = Array.isArray(allListRaw) && allListRaw.length > 0 ? allListRaw : filteredList;

    if (allList.length === 0) {
        showToast(deps, 'No characters available to export', 'warning');
        return;
    }

    // Remove any previous modal instance
    document.getElementById('backupExportModal')?.remove();

    const hasDistinctSelection = filteredList.length > 0 && filteredList.length < allList.length;
    const defaultScope = hasDistinctSelection ? 'filtered' : 'all';

    const modal = document.createElement('div');
    modal.id = 'backupExportModal';
    modal.className = 'cl-modal cl-modal-drawer cl-drawer-partial cl-backup-modal';
    modal.innerHTML = `
        <div class="cl-modal-content cl-backup-modal-content">
            <div class="cl-modal-header">
                <h3><i class="fa-solid fa-file-zipper"></i> Backup &amp; Export Library (.zip)</h3>
                <button type="button" class="cl-modal-close" id="backupExportCloseBtn" aria-label="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>

            <div class="cl-modal-body cl-backup-body">
                <div class="cl-backup-section">
                    <div class="cl-backup-section-title">Export Scope</div>
                    <div class="cl-backup-scope-group" role="radiogroup" aria-label="Export Scope">
                        <label class="cl-backup-scope-option${filteredList.length === 0 ? ' is-disabled' : ''}">
                            <input type="radio" name="backupScope" value="filtered" ${defaultScope === 'filtered' ? 'checked' : ''} ${filteredList.length === 0 ? 'disabled' : ''} />
                            <span class="cl-backup-scope-content">
                                <span class="cl-backup-scope-title">Selected / Filtered View</span>
                                <span class="cl-backup-scope-count">${filteredList.length.toLocaleString()} character${filteredList.length === 1 ? '' : 's'}</span>
                            </span>
                        </label>

                        <label class="cl-backup-scope-option">
                            <input type="radio" name="backupScope" value="all" ${defaultScope === 'all' ? 'checked' : ''} />
                            <span class="cl-backup-scope-content">
                                <span class="cl-backup-scope-title">Entire Library</span>
                                <span class="cl-backup-scope-count">${allList.length.toLocaleString()} character${allList.length === 1 ? '' : 's'}</span>
                            </span>
                        </label>
                    </div>
                </div>

                <div class="cl-backup-section">
                    <div class="cl-backup-section-title">Include in Archive</div>
                    <div class="cl-backup-checks">
                        <label class="cl-backup-check-row">
                            <input type="checkbox" id="backupIncCards" checked />
                            <span class="cl-backup-check-content">
                                <span class="cl-backup-check-title">Character Cards (.png)</span>
                                <span class="cl-backup-check-desc">Original character card PNG files with embedded V2 data</span>
                            </span>
                        </label>

                        <label class="cl-backup-check-row">
                            <input type="checkbox" id="backupIncWorlds" checked />
                            <span class="cl-backup-check-content">
                                <span class="cl-backup-check-title">Linked World Info / Lorebooks (.json)</span>
                                <span class="cl-backup-check-desc">Unique lorebooks referenced by exported characters</span>
                            </span>
                        </label>

                        <label class="cl-backup-check-row">
                            <input type="checkbox" id="backupIncGallery" />
                            <span class="cl-backup-check-content">
                                <span class="cl-backup-check-title">Gallery Media Images</span>
                                <span class="cl-backup-check-desc">Per-character gallery images (can significantly increase ZIP size)</span>
                            </span>
                        </label>

                        <label class="cl-backup-check-row">
                            <input type="checkbox" id="backupIncManifest" checked />
                            <span class="cl-backup-check-content">
                                <span class="cl-backup-check-title">Library Metadata Manifest (<code>manifest.json</code>)</span>
                                <span class="cl-backup-check-desc">Export timestamp, tags, playlists, and provider links</span>
                            </span>
                        </label>
                    </div>
                </div>

                <div class="cl-backup-progress hidden" id="backupProgressBox">
                    <div class="cl-backup-progress-header">
                        <span class="cl-backup-progress-status" id="backupProgressStatus">Preparing export…</span>
                        <span class="cl-backup-progress-pct" id="backupProgressPct">0%</span>
                    </div>
                    <div class="cl-backup-progress-track">
                        <div class="cl-backup-progress-fill" id="backupProgressFill" style="width: 0%"></div>
                    </div>
                    <div class="cl-backup-log hidden" id="backupProgressLog"></div>
                </div>
            </div>

            <div class="cl-modal-footer">
                <button type="button" class="cl-btn cl-btn-secondary" id="backupCancelBtn">Cancel</button>
                <button type="button" class="cl-btn cl-btn-primary" id="backupStartBtn">
                    <i class="fa-solid fa-download"></i> Export ZIP
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    let isRunning = false;
    let cancelled = false;
    let abortController = null;

    const closeBtn = modal.querySelector('#backupExportCloseBtn');
    const cancelBtn = modal.querySelector('#backupCancelBtn');
    const startBtn = modal.querySelector('#backupStartBtn');
    const incCardsCb = modal.querySelector('#backupIncCards');
    const incWorldsCb = modal.querySelector('#backupIncWorlds');
    const incGalleryCb = modal.querySelector('#backupIncGallery');
    const incManifestCb = modal.querySelector('#backupIncManifest');
    const progressBox = modal.querySelector('#backupProgressBox');
    const progressStatus = modal.querySelector('#backupProgressStatus');
    const progressPct = modal.querySelector('#backupProgressPct');
    const progressFill = modal.querySelector('#backupProgressFill');
    const progressLog = modal.querySelector('#backupProgressLog');
    const scopeRadios = [...modal.querySelectorAll('input[name="backupScope"]')];

    const onKeyDown = (e) => {
        if (e.key === 'Escape' && !globalThis?.window?.registerOverlay) {
            if (!isRunning) closeModal();
        }
    };

    const closeModal = () => {
        if (isRunning) {
            cancelled = true;
            abortController?.abort();
            return;
        }
        document.removeEventListener('keydown', onKeyDown);
        modal.classList.remove('visible');
        setTimeout(() => modal.remove(), 200);
    };

    registerModalOverlay('backupExportModal', closeModal);
    bindBackdropClose(modal, () => {
        if (!isRunning) closeModal();
    });
    document.addEventListener('keydown', onKeyDown);

    const setProgress = (fraction, label) => {
        const pct = Math.max(0, Math.min(100, Math.round(fraction * 100)));
        progressFill.style.width = `${pct}%`;
        progressPct.textContent = `${pct}%`;
        if (label) progressStatus.textContent = label;
    };

    const appendLog = (text, level = 'info') => {
        progressLog.classList.remove('hidden');
        const line = document.createElement('div');
        line.className = `cl-backup-log-line cl-backup-log-${level}`;
        line.textContent = text;
        progressLog.appendChild(line);
        progressLog.scrollTop = progressLog.scrollHeight;
    };

    const updateStartBtnState = () => {
        if (isRunning) return;
        const anyChecked = incCardsCb.checked || incWorldsCb.checked || incGalleryCb.checked || incManifestCb.checked;
        startBtn.disabled = !anyChecked;
    };

    const setControlsLocked = (locked) => {
        for (const r of scopeRadios) {
            if (r.value === 'filtered' && filteredList.length === 0) continue;
            r.disabled = locked;
        }
        incCardsCb.disabled = locked;
        incWorldsCb.disabled = locked;
        incGalleryCb.disabled = locked;
        incManifestCb.disabled = locked;
        closeBtn.disabled = locked;
    };

    [incCardsCb, incWorldsCb, incGalleryCb, incManifestCb].forEach(cb => {
        cb.addEventListener('change', updateStartBtnState);
    });

    closeBtn.addEventListener('click', closeModal);

    cancelBtn.addEventListener('click', () => {
        if (isRunning) {
            cancelled = true;
            abortController?.abort();
            cancelBtn.disabled = true;
            progressStatus.textContent = 'Cancelling…';
        } else {
            closeModal();
        }
    });

    startBtn.addEventListener('click', async () => {
        if (isRunning) return;

        const includeCards = incCardsCb.checked;
        const includeWorlds = incWorldsCb.checked;
        const includeGallery = incGalleryCb.checked;
        const includeManifest = incManifestCb.checked;
        if (!includeCards && !includeWorlds && !includeGallery && !includeManifest) return;

        const scopeVal = scopeRadios.find(r => r.checked)?.value || defaultScope;
        const targetChars = scopeVal === 'filtered' ? filteredList : allList;

        isRunning = true;
        cancelled = false;
        abortController = new AbortController();
        const { signal } = abortController;

        setControlsLocked(true);
        startBtn.disabled = true;
        startBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Exporting…';
        cancelBtn.textContent = 'Cancel Export';
        progressBox.classList.remove('hidden');
        progressLog.innerHTML = '';
        progressLog.classList.add('hidden');
        setProgress(0, `Preparing ${targetChars.length} character${targetChars.length === 1 ? '' : 's'}…`);

        const entries = [];
        const usedPaths = new Set();
        const addEntry = (path, data) => {
            let finalPath = path;
            if (usedPaths.has(finalPath)) {
                const dot = finalPath.lastIndexOf('.');
                const base = dot > finalPath.lastIndexOf('/') ? finalPath.slice(0, dot) : finalPath;
                const ext = dot > finalPath.lastIndexOf('/') ? finalPath.slice(dot) : '';
                let n = 2;
                while (usedPaths.has(`${base}_${n}${ext}`)) n++;
                finalPath = `${base}_${n}${ext}`;
            }
            usedPaths.add(finalPath);
            entries.push({ name: finalPath, data });
            return finalPath;
        };

        const stats = { cards: 0, worlds: 0, galleryFiles: 0, failed: 0 };
        const worldNames = new Set();
        const manifestChars = [];

        try {
            // Optional pre-check of existing image folders so /api/images/list doesn't mkdir missing folders
            let existingFolders = null;
            if (includeGallery) {
                try {
                    const getFoldersFn = deps.getExistingImageFolders || globalThis?.window?.getExistingImageFolders;
                    if (typeof getFoldersFn === 'function') {
                        const set = await getFoldersFn();
                        if (set && set.size > 0) existingFolders = set;
                    }
                } catch { /* treat as unknown */ }
            }

            const totalSteps = Math.max(1, targetChars.length + (includeWorlds ? 1 : 0) + 1);
            let completedSteps = 0;

            for (let i = 0; i < targetChars.length; i++) {
                if (cancelled) break;
                const char = targetChars[i];
                const displayName = char.data?.name || char.name || char.avatar || `character_${i + 1}`;
                setProgress(completedSteps / totalSteps, `Exporting ${i + 1}/${targetChars.length}: ${displayName}`);

                // 1. Character Card PNG
                let cardPath = null;
                if (includeCards && char.avatar) {
                    try {
                        const resp = await fetch(`/characters/${encodeURIComponent(char.avatar)}`, { signal });
                        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                        const buf = await resp.arrayBuffer();
                        cardPath = addEntry(`cards/${char.avatar}`, new Uint8Array(buf));
                        stats.cards++;
                    } catch (err) {
                        if (cancelled || err?.name === 'AbortError') break;
                        stats.failed++;
                        appendLog(`Card "${displayName}" failed: ${err.message}`, 'error');
                    }
                }

                // Collect linked world name
                const linkedWorld = char.data?.extensions?.world || char.extensions?.world || '';
                if (includeWorlds && typeof linkedWorld === 'string' && linkedWorld.trim()) {
                    worldNames.add(linkedWorld.trim());
                }

                // 2. Gallery Media Images (when checked)
                const exportedGalleryFiles = [];
                if (includeGallery && !cancelled) {
                    const getFolderFn = deps.getGalleryFolderName || globalThis?.window?.getGalleryFolderName;
                    const sanitizeFn = deps.sanitizeFolderName || globalThis?.window?.sanitizeFolderName;
                    const rawFolder = typeof getFolderFn === 'function'
                        ? getFolderFn(char)
                        : (char.data?.extensions?.gallery_id ? `${char.name}_${char.data.extensions.gallery_id}` : char.name);
                    const diskFolder = (typeof sanitizeFn === 'function' ? sanitizeFn(rawFolder) : rawFolder) || rawFolder;

                    if (diskFolder && (!existingFolders || existingFolders.has(diskFolder))) {
                        try {
                            const listResp = await resolveApiRequest(deps, '/images/list', 'POST', { folder: diskFolder, type: 7 }, signal);
                            if (listResp?.ok) {
                                const fileList = await listResp.json();
                                const names = Array.isArray(fileList)
                                    ? fileList.map(f => (typeof f === 'string' ? f : f?.name)).filter(Boolean)
                                    : [];

                                for (const fileName of names) {
                                    if (cancelled) break;
                                    try {
                                        const imgResp = await fetch(
                                            `/user/images/${encodeURIComponent(diskFolder)}/${encodeURIComponent(fileName)}`,
                                            { signal }
                                        );
                                        if (!imgResp.ok) throw new Error(`HTTP ${imgResp.status}`);
                                        const imgBuf = await imgResp.arrayBuffer();
                                        addEntry(`gallery/${diskFolder}/${fileName}`, new Uint8Array(imgBuf));
                                        exportedGalleryFiles.push(fileName);
                                        stats.galleryFiles++;
                                    } catch (imgErr) {
                                        if (cancelled || imgErr?.name === 'AbortError') break;
                                        stats.failed++;
                                        appendLog(`Gallery "${displayName}/${fileName}" failed: ${imgErr.message}`, 'warn');
                                    }
                                }
                            }
                        } catch (galErr) {
                            if (cancelled || galErr?.name === 'AbortError') break;
                            appendLog(`Gallery list for "${displayName}" failed: ${galErr.message}`, 'warn');
                        }
                    }
                }

                // 3. Manifest record for this character
                if (includeManifest) {
                    const charPlaylists = (deps.getPlaylistsForChar || globalThis?.window?.playlistsGetForChar)?.(char.avatar) || [];
                    manifestChars.push({
                        avatar: char.avatar || '',
                        name: displayName,
                        creator: char.data?.creator || char.creator || '',
                        tags: readCardTags(char),
                        fav: char.fav === true || char.fav === 'true' || char.data?.extensions?.fav === true || char.data?.extensions?.fav === 'true',
                        create_date: char.create_date || '',
                        linkedWorld: typeof linkedWorld === 'string' ? linkedWorld : '',
                        playlists: charPlaylists.map(p => ({ uid: p.uid || '', name: p.name || '' })),
                        providerLinks: extractProviderLinks(char),
                        ...(cardPath ? { cardFile: cardPath } : {}),
                        ...(includeGallery && exportedGalleryFiles.length > 0 ? { galleryFiles: exportedGalleryFiles } : {}),
                    });
                }

                completedSteps++;
            }

            // 4. Linked World Info / Lorebooks (.json)
            const manifestWorlds = [];
            if (includeWorlds && !cancelled && worldNames.size > 0) {
                setProgress(completedSteps / totalSteps, `Fetching ${worldNames.size} linked lorebook${worldNames.size === 1 ? '' : 's'}…`);

                // Filter against existing world list if available (avoids phantom empty worlds from deleted refs)
                let existingWorlds = null;
                try {
                    const listWorldsFn = deps.listWorldInfoFiles || globalThis?.window?.listWorldInfoFiles;
                    if (typeof listWorldsFn === 'function') {
                        const wl = await listWorldsFn();
                        if (Array.isArray(wl) && wl.length > 0) {
                            existingWorlds = new Set(wl.map(w => String(w.file_id || w.name || '').toLowerCase()));
                        }
                    }
                } catch { /* fail open */ }

                const getWorldFn = deps.getWorldInfoData || globalThis?.window?.getWorldInfoData;
                for (const worldName of worldNames) {
                    if (cancelled) break;
                    if (existingWorlds && !existingWorlds.has(worldName.toLowerCase())) {
                        appendLog(`Lorebook "${worldName}" not found; skipped`, 'warn');
                        continue;
                    }
                    try {
                        let worldData = null;
                        if (typeof getWorldFn === 'function') {
                            worldData = await getWorldFn(worldName);
                        } else {
                            const wResp = await resolveApiRequest(deps, '/worldinfo/get', 'POST', { name: worldName }, signal);
                            if (wResp?.ok) worldData = await wResp.json();
                        }
                        if (!worldData) {
                            appendLog(`Lorebook "${worldName}" returned empty; skipped`, 'warn');
                            continue;
                        }
                        const safeName = sanitizeArchiveFilename(worldName, 'lorebook');
                        const filePath = addEntry(`lorebooks/${safeName}.json`, JSON.stringify(worldData, null, 2));
                        manifestWorlds.push({ name: worldName, file: filePath });
                        stats.worlds++;
                    } catch (wErr) {
                        if (cancelled || wErr?.name === 'AbortError') break;
                        stats.failed++;
                        appendLog(`Lorebook "${worldName}" failed: ${wErr.message}`, 'warn');
                    }
                }
                completedSteps++;
            }

            if (cancelled) {
                setProgress(1, 'Export cancelled');
                appendLog('Export cancelled by user; no archive was downloaded.', 'warn');
                return;
            }

            // 5. Library Metadata Manifest
            if (includeManifest) {
                const allPlaylists = (deps.getPlaylists || globalThis?.window?.playlistsGetAll)?.() || [];
                const exportedAvatarSet = new Set(targetChars.map(c => c.avatar).filter(Boolean));
                const playlistsSummary = Array.isArray(allPlaylists)
                    ? allPlaylists.map(pl => ({
                        uid: pl.uid || pl.id || '',
                        name: pl.name || '',
                        icon: pl.icon || '',
                        characters: Array.isArray(pl.characters)
                            ? pl.characters.filter(av => exportedAvatarSet.has(av))
                            : [],
                    }))
                    : [];

                const manifestObj = {
                    version: 1,
                    generator: 'SillyTavern-CharacterLibrary',
                    exportedAt: new Date().toISOString(),
                    scope: scopeVal,
                    counts: {
                        characters: targetChars.length,
                        cards: stats.cards,
                        lorebooks: stats.worlds,
                        galleryFiles: stats.galleryFiles,
                    },
                    playlists: playlistsSummary,
                    worlds: manifestWorlds,
                    characters: manifestChars,
                };
                addEntry('manifest.json', JSON.stringify(manifestObj, null, 2));
            }

            // 6. Build ZIP & download
            setProgress(0.95, `Packaging ${entries.length} file${entries.length === 1 ? '' : 's'} into ZIP…`);
            const zipBlob = createZipBlob(entries);
            const dateStamp = new Date().toISOString().slice(0, 10);
            const fileName = `character-library-backup-${dateStamp}.zip`;
            downloadBlob(zipBlob, fileName, deps);

            setProgress(1, `Downloaded ${fileName} (${formatBytes(zipBlob.size)})`);
            const summaryParts = [];
            if (stats.cards) summaryParts.push(`${stats.cards} card${stats.cards === 1 ? '' : 's'}`);
            if (stats.worlds) summaryParts.push(`${stats.worlds} lorebook${stats.worlds === 1 ? '' : 's'}`);
            if (stats.galleryFiles) summaryParts.push(`${stats.galleryFiles} gallery file${stats.galleryFiles === 1 ? '' : 's'}`);
            if (includeManifest) summaryParts.push('manifest.json');
            const summaryLine = `Exported ${summaryParts.join(', ')} (${formatBytes(zipBlob.size)})`;
            appendLog(summaryLine, 'success');
            showToast(deps, summaryLine, 'success', 4500);
        } catch (err) {
            if (cancelled || err?.name === 'AbortError') {
                setProgress(1, 'Export cancelled');
                appendLog('Export cancelled by user.', 'warn');
            } else {
                console.error('[CardHygiene] Backup export failed:', err);
                setProgress(1, 'Export failed');
                appendLog(err?.message || 'Backup export failed.', 'error');
                showToast(deps, `Backup export failed: ${err?.message || err}`, 'error');
            }
        } finally {
            isRunning = false;
            abortController = null;
            setControlsLocked(false);
            cancelBtn.disabled = false;
            cancelBtn.textContent = 'Close';
            startBtn.innerHTML = '<i class="fa-solid fa-download"></i> Export ZIP';
            updateStartBtnState();
        }
    });

    requestAnimationFrame(() => {
        modal.classList.add('visible');
    });
}

export default {
    estimateTokens,
    computeCardTokenBreakdown,
    lintCharacterCard,
    createZipBytes,
    createZipBlob,
    renderCardHygienePanel,
    openBackupExportModal,
};
