// Card File Operations:
// - parseLocalCardFile: parse .png (V2/V3), .json (V1/V2/V3), or .charx (V3 ZIP) character cards
// - diffCardFields: compute structured field diffs between an existing character and an incoming card
// - openDuplicateCardModal: Fork / Duplicate Card modal (Issue #65)
// - openUpdateFromFileModal: Update Character In-Place from Local File modal (Issue #44)
//
// Pure helpers (`parseLocalCardFile`, `diffCardFields`) avoid top-level DOM/window access
// so they can be imported directly under Node (`node --test`) as well as in the browser.

import { isZipBuffer, parseCharxBuffer } from './charx-parser.js';

// ========================================
// CONSTANTS
// ========================================

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const ST_ILLEGAL_NAME_CHARS = /[<>:"/\\|?*]/;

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

const DIFF_FIELDS = [
    { key: 'name', label: 'Name', type: 'string' },
    { key: 'description', label: 'Description', type: 'string' },
    { key: 'personality', label: 'Personality', type: 'string' },
    { key: 'scenario', label: 'Scenario', type: 'string' },
    { key: 'first_mes', label: 'First Message', type: 'string' },
    { key: 'mes_example', label: 'Example Messages', type: 'string' },
    { key: 'creator_notes', label: 'Creator Notes', type: 'string' },
    { key: 'system_prompt', label: 'System Prompt', type: 'string' },
    { key: 'post_history_instructions', label: 'Post-History Instructions', type: 'string' },
    { key: 'alternate_greetings', label: 'Alternate Greetings', type: 'array' },
    { key: 'tags', label: 'Tags', type: 'tags' },
    { key: 'character_book', label: 'Embedded Lorebook', type: 'lorebook' },
    { key: 'depth_prompt', label: 'Depth Prompt', type: 'depth_prompt' },
    { key: 'creator', label: 'Creator', type: 'string' },
    { key: 'character_version', label: 'Character Version', type: 'string' },
];

// ========================================
// PURE PNG & NORMALIZATION HELPERS
// ========================================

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
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder('utf-8').decode(bytes);
    }
    if (typeof Buffer !== 'undefined') {
        return Buffer.from(clean, 'base64').toString('utf-8');
    }
    throw new Error('Base64 decoding is not available in this environment');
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
    throw new Error('Base64 encoding is not available in this environment');
}

/**
 * Pure PNG character card chunk extractor (prefers V2 `chara`, falls back to V3 `ccv3`).
 * Works in both browser and Node without relying on window globals.
 * @param {ArrayBuffer|Uint8Array} pngBuffer
 * @returns {Object|null}
 */
function extractCardJsonFromPngBuffer(pngBuffer) {
    try {
        const bytes = pngBuffer instanceof Uint8Array ? pngBuffer : new Uint8Array(pngBuffer);
        if (!hasPngSignature(bytes)) return null;

        let pos = 8;
        let v2Raw = null;
        let v3Raw = null;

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
                const maxKw = Math.min(dataEnd, dataStart + 80);
                for (let i = dataStart; i < maxKw; i++) {
                    if (bytes[i] === 0) {
                        keywordEnd = i;
                        break;
                    }
                    keyword += String.fromCharCode(bytes[i]);
                }

                const kwLower = keyword.toLowerCase();
                if (keywordEnd !== -1 && (kwLower === 'chara' || kwLower === 'ccv3')) {
                    let textStart = keywordEnd + 1;
                    let compressed = false;

                    if (type === 'iTXt') {
                        if (textStart + 2 > dataEnd) {
                            pos = chunkEnd;
                            continue;
                        }
                        compressed = bytes[textStart] !== 0;
                        textStart += 2; // compression flag + method
                        while (textStart < dataEnd && bytes[textStart] !== 0) textStart++;
                        textStart++; // language tag NUL
                        while (textStart < dataEnd && bytes[textStart] !== 0) textStart++;
                        textStart++; // translated keyword NUL
                    }

                    if (!compressed && textStart <= dataEnd) {
                        const slice = bytes.subarray(textStart, dataEnd);
                        let b64 = '';
                        const chunkSz = 32768;
                        for (let i = 0; i < slice.length; i += chunkSz) {
                            b64 += String.fromCharCode.apply(null, slice.subarray(i, Math.min(i + chunkSz, slice.length)));
                        }
                        if (kwLower === 'chara' && !v2Raw) v2Raw = b64;
                        else if (kwLower === 'ccv3' && !v3Raw) v3Raw = b64;
                    }
                }
            }

            if (type === 'IEND') break;
            pos = chunkEnd;
        }

        const chosen = v2Raw || v3Raw;
        if (!chosen) return null;
        return JSON.parse(decodeBase64Utf8(chosen));
    } catch {
        return null;
    }
}

// CRC32 table for built-in PNG embedding fallback
let _crcTable = null;
function computeCrc32(bytes) {
    if (!_crcTable) {
        _crcTable = new Uint32Array(256);
        for (let i = 0; i < 256; i++) {
            let c = i;
            for (let j = 0; j < 8; j++) {
                c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
            }
            _crcTable[i] = c;
        }
    }
    let crc = -1;
    for (let i = 0; i < bytes.length; i++) {
        crc = (crc >>> 8) ^ _crcTable[(crc ^ bytes[i]) & 0xff];
    }
    return (crc ^ -1) >>> 0;
}

function buildTextChunk(keyword, text) {
    const kwBytes = new TextEncoder().encode(keyword);
    const txtBytes = new TextEncoder().encode(text);
    const dataLen = kwBytes.length + 1 + txtBytes.length;
    const chunk = new Uint8Array(12 + dataLen);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, dataLen, false);
    chunk[4] = 0x74; // t
    chunk[5] = 0x45; // E
    chunk[6] = 0x58; // X
    chunk[7] = 0x74; // t
    chunk.set(kwBytes, 8);
    chunk[8 + kwBytes.length] = 0;
    chunk.set(txtBytes, 9 + kwBytes.length);
    const crc = computeCrc32(chunk.subarray(4, 8 + dataLen));
    view.setUint32(8 + dataLen, crc, false);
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
            const dataStart = pos + 8;
            let kw = '';
            for (let j = dataStart; j < Math.min(dataStart + 20, dataStart + length); j++) {
                if (bytes[j] === 0) break;
                kw += String.fromCharCode(bytes[j]);
            }
            const low = kw.toLowerCase();
            if (low === 'chara' || low === 'ccv3') skip = true;
        }
        ranges.push({ start: pos, end: chunkEnd, type, skip });
        pos = chunkEnd;
        if (type === 'IEND') break;
    }

    const iendIdx = ranges.findIndex(r => r.type === 'IEND');
    if (iendIdx === -1) throw new Error('Invalid PNG: IEND chunk not found');

    const textChunk = buildTextChunk('chara', encodeBase64Utf8(JSON.stringify(characterJson)));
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
    return out.buffer;
}

function normalizeTagList(raw) {
    if (!raw) return [];
    const arr = typeof raw === 'string' ? raw.split(',') : (Array.isArray(raw) ? raw : []);
    const out = [];
    for (const item of arr) {
        if (item == null) continue;
        const t = String(item).trim();
        if (t) out.push(t);
    }
    return out;
}

function normalizeStringLineEndings(val) {
    return String(val ?? '').replace(/\r\n/g, '\n');
}

function safeClone(val) {
    if (val === undefined) return undefined;
    if (val === null || typeof val !== 'object') return val;
    return JSON.parse(JSON.stringify(val));
}

function hasValidCardShape(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    const isV2OrV3 = typeof raw.spec === 'string' && /^chara_card_v[23]$/i.test(raw.spec) && raw.data && typeof raw.data === 'object';
    if (isV2OrV3) return true;

    const src = (raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data)) ? raw.data : raw;
    const markerKeys = [
        'name', 'char_name', 'description', 'char_persona',
        'first_mes', 'char_greeting', 'personality', 'scenario',
        'world_scenario', 'mes_example', 'example_dialogue', 'character_book',
    ];
    return markerKeys.some(k => src[k] !== undefined && src[k] !== null);
}

function normalizeParsedCard(raw) {
    if (!hasValidCardShape(raw)) {
        throw new Error('File does not contain valid character card data.');
    }

    const hasDataWrapper = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data);
    const src = hasDataWrapper ? raw.data : raw;
    const pickStr = (...keys) => {
        for (const k of keys) {
            if (typeof src[k] === 'string') return src[k];
            if (hasDataWrapper && typeof raw[k] === 'string') return raw[k];
        }
        return '';
    };

    const rawTags = src.tags !== undefined ? src.tags : (hasDataWrapper ? raw.tags : []);
    const rawAltGreetings = Array.isArray(src.alternate_greetings)
        ? src.alternate_greetings
        : (hasDataWrapper && Array.isArray(raw.alternate_greetings) ? raw.alternate_greetings : []);

    const rawBook = src.character_book !== undefined
        ? src.character_book
        : (hasDataWrapper ? raw.character_book : undefined);

    const rawExt = (src.extensions && typeof src.extensions === 'object' && !Array.isArray(src.extensions))
        ? safeClone(src.extensions)
        : {};

    return {
        name: pickStr('name', 'char_name'),
        description: pickStr('description', 'char_persona'),
        personality: pickStr('personality'),
        scenario: pickStr('scenario', 'world_scenario'),
        first_mes: pickStr('first_mes', 'char_greeting'),
        mes_example: pickStr('mes_example', 'example_dialogue'),
        creator_notes: pickStr('creator_notes', 'creatorcomment'),
        system_prompt: pickStr('system_prompt'),
        post_history_instructions: pickStr('post_history_instructions'),
        alternate_greetings: rawAltGreetings.map(g => String(g ?? '')),
        tags: normalizeTagList(rawTags),
        creator: pickStr('creator'),
        character_version: src.character_version != null
            ? String(src.character_version)
            : (hasDataWrapper && raw.character_version != null ? String(raw.character_version) : ''),
        character_book: (rawBook && typeof rawBook === 'object') ? safeClone(rawBook) : null,
        extensions: rawExt,
    };
}

// ========================================
// PUBLIC PURE HELPERS
// ========================================

/**
 * Parse a local `.png`, `.json`, or `.charx` character card file.
 * Supports V1 flat JSON, V2 (`chara_card_v2`), V3 (`chara_card_v3`), and `.charx` V3 ZIP archives.
 *
 * Accepts either a File/Blob-like object `parseLocalCardFile(file)` OR
 * `parseLocalCardFile(fileName, arrayBufferOrUint8)`.
 *
 * @param {File|Blob|string|{ name?: string, type?: string, arrayBuffer?: Function, text?: Function }} fileOrName
 * @param {ArrayBuffer|Uint8Array|ArrayBufferView|string} [maybeBuffer]
 * @returns {Promise<Object>}
 */
export async function parseLocalCardFile(fileOrName, maybeBuffer) {
    if (!fileOrName) {
        throw new Error('No file provided.');
    }

    let file = null;
    let fileName = '';
    let mime = '';
    let buffer = null;

    if (typeof fileOrName === 'string') {
        fileName = fileOrName.trim();
        if (maybeBuffer instanceof ArrayBuffer) {
            buffer = maybeBuffer;
        } else if (ArrayBuffer.isView(maybeBuffer)) {
            buffer = maybeBuffer.buffer.slice(maybeBuffer.byteOffset, maybeBuffer.byteOffset + maybeBuffer.byteLength);
        } else if (typeof maybeBuffer === 'string') {
            buffer = new TextEncoder().encode(maybeBuffer).buffer;
        }
    } else {
        file = fileOrName;
        fileName = String(file.name || '').trim();
        mime = String(file.type || '').toLowerCase();
        buffer = typeof file.arrayBuffer === 'function'
            ? await file.arrayBuffer()
            : (typeof file.text === 'function' ? new TextEncoder().encode(await file.text()).buffer : null);
    }

    const lowerName = fileName.toLowerCase();

    if (!buffer || buffer.byteLength === 0) {
        throw new Error('Selected file is empty.');
    }

    const bytes = new Uint8Array(buffer);
    const detectedZip = isZipBuffer(bytes);
    const wantsCharx = detectedZip
        || lowerName.endsWith('.charx')
        || mime === 'application/zip'
        || mime === 'application/x-charx';

    if (wantsCharx) {
        if (!detectedZip) {
            throw new Error('Invalid or corrupt .charx file (missing ZIP header).');
        }
        const parsedCharx = await parseCharxBuffer(bytes);
        const cardData = normalizeParsedCard(parsedCharx.card);
        const avatarArrayBuffer = parsedCharx.avatarBytes
            ? parsedCharx.avatarBytes.buffer.slice(
                parsedCharx.avatarBytes.byteOffset,
                parsedCharx.avatarBytes.byteOffset + parsedCharx.avatarBytes.byteLength
            )
            : null;
        return {
            format: 'charx',
            spec: parsedCharx.spec,
            card: parsedCharx.card,
            cardData,
            avatarBytes: parsedCharx.avatarBytes,
            avatarMime: parsedCharx.avatarMime,
            assets: parsedCharx.assets,
            lorebook: parsedCharx.lorebook,
            warnings: parsedCharx.warnings,
            pngBuffer: avatarArrayBuffer,
            isPng: Boolean(avatarArrayBuffer),
            isCharx: true,
            fileName: fileName || 'character.charx',
        };
    }

    const detectedPng = hasPngSignature(bytes);
    const wantsPng = detectedPng || lowerName.endsWith('.png') || mime === 'image/png';
    const wantsJson = !detectedPng && (lowerName.endsWith('.json') || mime === 'application/json' || mime === 'text/json');

    if (wantsPng) {
        if (!detectedPng) {
            throw new Error('Invalid or corrupt PNG file (missing PNG header).');
        }
        const winExtractor = globalThis?.window?.extractCharacterDataFromPng;
        let raw = typeof winExtractor === 'function' ? winExtractor(buffer) : null;
        if (!raw) {
            raw = extractCardJsonFromPngBuffer(buffer);
        }
        if (!raw) {
            throw new Error('No character card metadata found in this PNG. Is it a V2/V3 character card?');
        }
        const cardData = normalizeParsedCard(raw);
        return {
            format: 'png',
            cardData,
            pngBuffer: buffer,
            isPng: true,
            fileName: fileName || 'character.png',
        };
    }

    if (wantsJson || bytes[0] === 0x7b || bytes[0] === 0xef || bytes[0] === 0x20 || bytes[0] === 0x0a || bytes[0] === 0x0d || bytes[0] === 0x09) {
        const text = typeof file?.text === 'function'
            ? await file.text()
            : new TextDecoder('utf-8').decode(bytes);
        let parsed;
        try {
            parsed = JSON.parse(text.replace(/^\uFEFF/, ''));
        } catch (err) {
            throw new Error(`Invalid JSON card file: ${err.message}`);
        }
        const cardData = normalizeParsedCard(parsed);
        return {
            format: 'json',
            cardData,
            pngBuffer: null,
            isPng: false,
            fileName: fileName || 'character.json',
        };
    }

    throw new Error('Unsupported file format. Please select a .png, .json, or .charx character card file.');
}

function getLorebookEntryCount(book) {
    if (!book || typeof book !== 'object') return 0;
    if (Array.isArray(book.entries)) return book.entries.length;
    if (book.entries && typeof book.entries === 'object') return Object.keys(book.entries).length;
    return 0;
}

function canonicalizeForCompare(val) {
    if (val === null || val === undefined || typeof val !== 'object') return val;
    if (Array.isArray(val)) return val.map(canonicalizeForCompare);
    const sorted = {};
    for (const key of Object.keys(val).sort()) {
        if (val[key] !== undefined) {
            sorted[key] = canonicalizeForCompare(val[key]);
        }
    }
    return sorted;
}

function normalizeDepthPrompt(dp) {
    if (!dp || typeof dp !== 'object') return null;
    const prompt = String(dp.prompt ?? '');
    if (!prompt.trim()) return null;
    return {
        prompt,
        depth: Number.isFinite(Number(dp.depth)) ? Number(dp.depth) : 4,
        role: String(dp.role || 'system'),
    };
}

function readExistingField(existingChar, fieldDef) {
    const data = existingChar?.data || {};
    const key = fieldDef.key;

    if (fieldDef.type === 'depth_prompt') {
        return normalizeDepthPrompt(data.extensions?.depth_prompt ?? existingChar?.extensions?.depth_prompt ?? existingChar?.depth_prompt);
    }
    if (fieldDef.type === 'lorebook') {
        const book = data.character_book !== undefined ? data.character_book : existingChar?.character_book;
        return (book && typeof book === 'object' && getLorebookEntryCount(book) > 0) ? book : null;
    }
    if (fieldDef.type === 'tags') {
        const raw = (Array.isArray(data.tags) && data.tags.length > 0)
            ? data.tags
            : (existingChar?.tags !== undefined ? existingChar.tags : data.tags);
        return normalizeTagList(raw);
    }
    if (fieldDef.type === 'array') {
        const raw = Array.isArray(data[key]) ? data[key] : (Array.isArray(existingChar?.[key]) ? existingChar[key] : []);
        return raw.map(v => String(v ?? ''));
    }

    if (data[key] !== undefined && data[key] !== null) return String(data[key]);
    if (existingChar?.[key] !== undefined && existingChar?.[key] !== null) return String(existingChar[key]);
    if (key === 'creator_notes' && typeof existingChar?.creatorcomment === 'string') return existingChar.creatorcomment;
    return '';
}

function readIncomingField(incoming, fieldDef) {
    const key = fieldDef.key;
    if (fieldDef.type === 'depth_prompt') {
        return normalizeDepthPrompt(incoming?.extensions?.depth_prompt ?? incoming?.depth_prompt);
    }
    if (fieldDef.type === 'lorebook') {
        const book = incoming?.character_book;
        return (book && typeof book === 'object' && getLorebookEntryCount(book) > 0) ? book : null;
    }
    if (fieldDef.type === 'tags') {
        return normalizeTagList(incoming?.tags);
    }
    if (fieldDef.type === 'array') {
        return Array.isArray(incoming?.[key]) ? incoming[key].map(v => String(v ?? '')) : [];
    }
    if (incoming?.[key] !== undefined && incoming?.[key] !== null) return String(incoming[key]);
    return '';
}

function isFieldValueEmpty(value, type) {
    if (type === 'array' || type === 'tags') return !Array.isArray(value) || value.length === 0;
    if (type === 'lorebook') return !value || getLorebookEntryCount(value) === 0;
    if (type === 'depth_prompt') return !value || !String(value.prompt || '').trim();
    return !String(value || '').trim();
}

/**
 * Pure helper comparing an existing character (handling both top-level and `char.data`)
 * against an incoming parsed card across all standard V2 fields.
 *
 * @param {Object} existingChar
 * @param {Object} incomingCard - normalized cardData OR wrapped `{ spec, data }`
 * @returns {Array<{ key: string, label: string, oldValue: any, newValue: any, isArray: boolean, isObject: boolean, isClearing: boolean, isAdding: boolean }>}
 */
export function diffCardFields(existingChar, incomingCard) {
    const inc = (incomingCard?.data && typeof incomingCard.data === 'object' && !Array.isArray(incomingCard.data))
        ? incomingCard.data
        : (incomingCard || {});

    const diffs = [];

    for (const fieldDef of DIFF_FIELDS) {
        const oldValue = readExistingField(existingChar, fieldDef);
        const newValue = readIncomingField(inc, fieldDef);
        let changed = false;

        if (fieldDef.type === 'string') {
            changed = normalizeStringLineEndings(oldValue) !== normalizeStringLineEndings(newValue);
        } else if (fieldDef.type === 'array') {
            changed = oldValue.length !== newValue.length
                || oldValue.some((v, idx) => normalizeStringLineEndings(v) !== normalizeStringLineEndings(newValue[idx]));
        } else if (fieldDef.type === 'tags') {
            changed = oldValue.length !== newValue.length
                || oldValue.some((v, idx) => v !== newValue[idx]);
        } else if (fieldDef.type === 'lorebook') {
            if (!oldValue && !newValue) {
                changed = false;
            } else if (!oldValue || !newValue) {
                changed = true;
            } else {
                changed = JSON.stringify(canonicalizeForCompare(oldValue)) !== JSON.stringify(canonicalizeForCompare(newValue));
            }
        } else if (fieldDef.type === 'depth_prompt') {
            if (!oldValue && !newValue) {
                changed = false;
            } else if (!oldValue || !newValue) {
                changed = true;
            } else {
                changed = normalizeStringLineEndings(oldValue.prompt) !== normalizeStringLineEndings(newValue.prompt)
                    || oldValue.depth !== newValue.depth
                    || oldValue.role !== newValue.role;
            }
        }

        if (changed) {
            const oldEmpty = isFieldValueEmpty(oldValue, fieldDef.type);
            const newEmpty = isFieldValueEmpty(newValue, fieldDef.type);
            diffs.push({
                key: fieldDef.key,
                label: fieldDef.label,
                oldValue,
                newValue,
                isArray: fieldDef.type === 'array' || fieldDef.type === 'tags',
                isObject: fieldDef.type === 'lorebook' || fieldDef.type === 'depth_prompt',
                isClearing: !oldEmpty && newEmpty,
                isAdding: oldEmpty && !newEmpty,
            });
        }
    }

    return diffs;
}

// ========================================
// RUNTIME / UI HELPERS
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

function getSetting(deps, key) {
    if (typeof deps?.getSetting === 'function') return deps.getSetting(key);
    return globalThis?.window?.getSetting?.(key);
}

function getCSRFToken(deps) {
    if (typeof deps?.getCSRFToken === 'function') return deps.getCSRFToken();
    return globalThis?.window?.getCSRFToken?.() || '';
}

function showToast(deps, message, type = 'info', duration = 3500) {
    if (typeof deps?.showToast === 'function') return deps.showToast(message, type, duration);
    globalThis?.window?.showToast?.(message, type, duration);
}

function ensurePngExt(name) {
    return /\.png$/i.test(String(name)) ? String(name) : `${name}.png`;
}

function slugifyFileName(name) {
    return String(name || 'character')
        .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
        .replace(/\s+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 80) || 'character';
}

function fallbackGenerateGalleryId() {
    const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    let out = '';
    for (let i = 0; i < 12; i++) {
        out += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return out;
}

function getAvatarPreviewUrl(char, deps) {
    if (typeof deps?.getCharacterAvatarUrl === 'function') return deps.getCharacterAvatarUrl(char.avatar);
    if (typeof globalThis?.window?.getCharacterAvatarUrl === 'function') return globalThis.window.getCharacterAvatarUrl(char.avatar);
    return `/characters/${encodeURIComponent(char.avatar)}`;
}

async function hydrateCharIfNeeded(char, deps) {
    if (!char) return null;
    if (char._slim || !char.data) {
        const hydrator = deps?.hydrateCharacter || globalThis?.window?.hydrateCharacter;
        if (typeof hydrator === 'function') {
            await hydrator(char);
        }
    }
    return char;
}

async function resolveEnsurePng(buffer, deps) {
    if (typeof deps?.ensurePng === 'function') {
        return deps.ensurePng(buffer);
    }
    try {
        const providerUtils = await import('./providers/provider-utils.js');
        if (typeof providerUtils.ensurePng === 'function') {
            return await providerUtils.ensurePng(buffer, globalThis?.window);
        }
    } catch { /* fall through */ }
    const bytes = new Uint8Array(buffer);
    return hasPngSignature(bytes) ? buffer : null;
}

async function resolveApiRequest(deps, endpoint, method = 'GET', data = null) {
    const fn = deps?.apiRequest || globalThis?.window?.apiRequest;
    if (typeof fn === 'function') {
        return fn(endpoint, method, data);
    }
    const csrfToken = getCSRFToken(deps);
    const headers = { 'Content-Type': 'application/json' };
    if (csrfToken) headers['X-CSRF-Token'] = csrfToken;
    return fetch(`/api${endpoint}`, {
        method,
        headers,
        body: data != null ? JSON.stringify(data) : undefined,
    });
}

function collectProviderExtensionKeys() {
    const keys = new Set(KNOWN_PROVIDER_EXTENSION_KEYS);
    try {
        const providers = globalThis?.window?.ProviderRegistry?.getAllProviders?.() || [];
        for (const p of providers) {
            if (p?.id) keys.add(p.id);
        }
    } catch { /* ignore */ }
    return keys;
}

function detectLinkedProviderLabel(char) {
    try {
        const match = globalThis?.window?.ProviderRegistry?.getCharacterProvider?.(char);
        if (match?.provider?.name) return match.provider.name;
    } catch { /* ignore */ }
    const ext = char?.data?.extensions || char?.extensions || {};
    for (const key of collectProviderExtensionKeys()) {
        if (ext[key] && typeof ext[key] === 'object' && Object.keys(ext[key]).length > 0) {
            return key;
        }
    }
    return null;
}

/**
 * Bind backdrop-click dismissal that ONLY closes when BOTH mousedown and click
 * originate on the modal backdrop (prevents text-selection drag-out from closing).
 */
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

function arrayBufferToBase64(buf) {
    if (typeof globalThis?.window?.arrayBufferToBase64 === 'function') {
        return globalThis.window.arrayBufferToBase64(buf);
    }
    const bytes = new Uint8Array(buf);
    let binary = '';
    const chunkSz = 32768;
    for (let i = 0; i < bytes.length; i += chunkSz) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + chunkSz, bytes.length)));
    }
    return btoa(binary);
}

/**
 * Fallback gallery copier when `deps.copyGalleryFolder` is not provided.
 * Lists images in the source gallery folder and uploads copies into the new character's folder.
 */
async function copyGalleryFolderBuiltin(sourceChar, targetChar, deps) {
    const getInfo = deps?.getCharacterGalleryInfo || globalThis?.window?.getCharacterGalleryInfo;
    const getFolder = deps?.getGalleryFolderName || globalThis?.window?.getGalleryFolderName;
    if (typeof getInfo !== 'function' || typeof getFolder !== 'function') {
        return { copied: 0, failed: 0 };
    }

    const info = await getInfo(sourceChar);
    const files = Array.isArray(info?.files) ? info.files : [];
    const sourceFolder = info?.folder;
    const targetFolder = getFolder(targetChar);
    if (!sourceFolder || !targetFolder || sourceFolder === targetFolder || files.length === 0) {
        return { copied: 0, failed: 0 };
    }

    let copied = 0;
    let failed = 0;
    const uploadEndpoint = globalThis?.window?.ENDPOINTS?.IMAGES_UPLOAD || '/images/upload';

    for (const entry of files) {
        const fileName = typeof entry === 'string' ? entry : entry?.name;
        if (!fileName) continue;
        try {
            const resp = await fetch(`/user/images/${encodeURIComponent(sourceFolder)}/${encodeURIComponent(fileName)}`);
            if (!resp.ok) {
                failed++;
                continue;
            }
            const buf = await resp.arrayBuffer();
            const dotIdx = fileName.lastIndexOf('.');
            const baseName = dotIdx > 0 ? fileName.slice(0, dotIdx) : fileName;
            const ext = dotIdx > 0 ? fileName.slice(dotIdx + 1).toLowerCase() : 'png';

            const uploadResp = await resolveApiRequest(deps, uploadEndpoint, 'POST', {
                image: arrayBufferToBase64(buf),
                filename: baseName,
                format: ext,
                ch_name: targetFolder,
            });
            if (uploadResp?.ok) copied++;
            else failed++;
        } catch {
            failed++;
        }
    }
    return { copied, failed };
}

// ========================================
// DIFF PREVIEW FORMATTING
// ========================================

function truncateInline(str, maxLen = 72) {
    const oneLine = String(str ?? '').replace(/\s+/g, ' ').trim();
    if (!oneLine) return '(empty)';
    return oneLine.length > maxLen ? `${oneLine.slice(0, maxLen - 1)}…` : oneLine;
}

function formatDiffSideSummary(diff, side) {
    const val = side === 'old' ? diff.oldValue : diff.newValue;

    if (diff.key === 'tags') {
        const list = Array.isArray(val) ? val : [];
        if (list.length === 0) return { meta: '0 tags', preview: '(none)' };
        const preview = list.slice(0, 6).join(', ') + (list.length > 6 ? ` +${list.length - 6}` : '');
        return { meta: `${list.length} tag${list.length === 1 ? '' : 's'}`, preview };
    }

    if (diff.key === 'alternate_greetings') {
        const list = Array.isArray(val) ? val : [];
        if (list.length === 0) return { meta: '0 greetings', preview: '(none)' };
        return {
            meta: `${list.length} greeting${list.length === 1 ? '' : 's'}`,
            preview: truncateInline(list[0], 64),
        };
    }

    if (diff.key === 'character_book') {
        const count = getLorebookEntryCount(val);
        if (!val || count === 0) return { meta: 'No lorebook', preview: '(none)' };
        const bookName = val.name ? `"${val.name}"` : 'Embedded Lorebook';
        return {
            meta: `${count} entr${count === 1 ? 'y' : 'ies'}`,
            preview: bookName,
        };
    }

    if (diff.key === 'depth_prompt') {
        if (!val || !String(val.prompt || '').trim()) return { meta: 'Empty', preview: '(none)' };
        return {
            meta: `Depth ${val.depth ?? 4} · ${val.role || 'system'}`,
            preview: truncateInline(val.prompt, 64),
        };
    }

    const str = String(val ?? '');
    if (!str.trim()) return { meta: '0 chars', preview: '(empty)' };
    return {
        meta: `${str.length.toLocaleString()} char${str.length === 1 ? '' : 's'}`,
        preview: truncateInline(str, 68),
    };
}

// ========================================
// ISSUE #65: FORK / DUPLICATE CARD MODAL
// ========================================

/**
 * Open the Fork / Duplicate Card modal for a character.
 *
 * @param {Object} char
 * @param {Object} [deps={}]
 * @returns {Promise<void>}
 */
export async function openDuplicateCardModal(char, deps = {}) {
    if (!char || !char.avatar) {
        showToast(deps, 'No character selected to duplicate', 'warning');
        return;
    }

    const hydratedChar = await hydrateCharIfNeeded(char, deps);
    const origName = hydratedChar.data?.name || hydratedChar.name || 'Character';
    const defaultNewName = `${origName} (Copy)`;
    const existingTags = normalizeTagList(hydratedChar.data?.tags?.length ? hydratedChar.data.tags : hydratedChar.tags);
    const lorebook = hydratedChar.data?.character_book || hydratedChar.character_book || null;
    const lorebookCount = getLorebookEntryCount(lorebook);
    const linkedProvider = detectLinkedProviderLabel(hydratedChar);
    const uniqueGalleryEnabled = Boolean(getSetting(deps, 'uniqueGalleryFolders'));
    const hasCustomCopyGallery = typeof deps.copyGalleryFolder === 'function';
    const canCopyGallery = hasCustomCopyGallery || uniqueGalleryEnabled;

    // Remove any stale modal instance
    document.getElementById('duplicateCardModal')?.remove();

    const modal = document.createElement('div');
    modal.id = 'duplicateCardModal';
    modal.className = 'cl-modal cl-modal-drawer cl-drawer-partial cfo-modal';
    modal.innerHTML = `
        <div class="cl-modal-content cfo-modal-content">
            <div class="cl-modal-header">
                <h3><i class="fa-solid fa-clone"></i> Duplicate Character</h3>
                <button type="button" class="cl-modal-close" id="dupCardCloseBtn" aria-label="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="cl-modal-body cfo-body">
                <div class="cfo-char-banner">
                    <img class="cfo-char-thumb" src="${escapeHtml(getAvatarPreviewUrl(hydratedChar, deps))}" alt="" />
                    <div class="cfo-char-meta">
                        <div class="cfo-char-name">${escapeHtml(origName)}</div>
                        <div class="cfo-char-sub">Creates an independent copy with its own avatar file and gallery ID</div>
                    </div>
                </div>

                <div class="cfo-field">
                    <label class="cfo-label" for="dupCardNameInput">New Character Name</label>
                    <input type="text" id="dupCardNameInput" class="cl-input cfo-input" value="${escapeHtml(defaultNewName)}" maxlength="128" autocomplete="off" />
                </div>

                <div class="cfo-options-group">
                    <div class="cfo-section-title">What to include</div>

                    <label class="cfo-check-row">
                        <input type="checkbox" id="dupCopyTags" ${existingTags.length > 0 ? 'checked' : ''} ${existingTags.length === 0 ? 'disabled' : ''} />
                        <span class="cfo-check-content">
                            <span class="cfo-check-title">Copy Tags</span>
                            <span class="cfo-check-desc">${existingTags.length > 0 ? `${existingTags.length} tag${existingTags.length === 1 ? '' : 's'} will be copied` : 'Character has no embedded tags'}</span>
                        </span>
                    </label>

                    <label class="cfo-check-row">
                        <input type="checkbox" id="dupCopyLorebook" ${lorebookCount > 0 ? 'checked' : ''} ${lorebookCount === 0 ? 'disabled' : ''} />
                        <span class="cfo-check-content">
                            <span class="cfo-check-title">Copy Embedded Lorebook</span>
                            <span class="cfo-check-desc">${lorebookCount > 0 ? `${lorebookCount} embedded lorebook entr${lorebookCount === 1 ? 'y' : 'ies'}` : 'No embedded lorebook on this card'}</span>
                        </span>
                    </label>

                    <label class="cfo-check-row">
                        <input type="checkbox" id="dupKeepProvider" ${linkedProvider ? '' : 'disabled'} />
                        <span class="cfo-check-content">
                            <span class="cfo-check-title">Keep Provider Link</span>
                            <span class="cfo-check-desc">${linkedProvider ? `Unchecked keeps this fork independent from ${escapeHtml(linkedProvider)}` : 'Character is not linked to an online provider'}</span>
                        </span>
                    </label>

                    <label class="cfo-check-row">
                        <input type="checkbox" id="dupCopyGallery" ${canCopyGallery ? '' : 'disabled'} />
                        <span class="cfo-check-content">
                            <span class="cfo-check-title">Copy Gallery Media <span class="cfo-inline-meta" id="dupGalleryCountMeta"></span></span>
                            <span class="cfo-check-desc">${canCopyGallery ? 'Duplicates gallery images into the new card\'s own folder' : 'Enable Unique Gallery Folders in Settings to copy gallery media'}</span>
                        </span>
                    </label>

                    <label class="cfo-check-row">
                        <input type="checkbox" id="dupOpenAfter" checked />
                        <span class="cfo-check-content">
                            <span class="cfo-check-title">Open duplicated card after creating</span>
                        </span>
                    </label>
                </div>

                <div class="cfo-error hidden" id="dupCardError"></div>
            </div>
            <div class="cl-modal-footer">
                <button type="button" class="cl-btn cl-btn-secondary" id="dupCardCancelBtn">Cancel</button>
                <button type="button" class="cl-btn cl-btn-primary" id="dupCardConfirmBtn">
                    <i class="fa-solid fa-clone"></i> Duplicate
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    let isWorking = false;
    const onKeyDown = (e) => {
        if (e.key === 'Escape' && !globalThis?.window?.registerOverlay) {
            closeModal();
        }
    };

    const closeModal = () => {
        if (isWorking) return;
        document.removeEventListener('keydown', onKeyDown);
        modal.classList.remove('visible');
        setTimeout(() => modal.remove(), 200);
    };

    registerModalOverlay('duplicateCardModal', closeModal);
    bindBackdropClose(modal, closeModal);
    document.addEventListener('keydown', onKeyDown);

    const nameInput = modal.querySelector('#dupCardNameInput');
    const copyTagsCb = modal.querySelector('#dupCopyTags');
    const copyLorebookCb = modal.querySelector('#dupCopyLorebook');
    const keepProviderCb = modal.querySelector('#dupKeepProvider');
    const copyGalleryCb = modal.querySelector('#dupCopyGallery');
    const galleryMetaEl = modal.querySelector('#dupGalleryCountMeta');
    const openAfterCb = modal.querySelector('#dupOpenAfter');
    const errorEl = modal.querySelector('#dupCardError');
    const confirmBtn = modal.querySelector('#dupCardConfirmBtn');
    const cancelBtn = modal.querySelector('#dupCardCancelBtn');
    const closeBtn = modal.querySelector('#dupCardCloseBtn');

    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);

    // Async probe for gallery image count (non-blocking)
    if (canCopyGallery) {
        const getGalleryInfo = deps.getCharacterGalleryInfo || globalThis?.window?.getCharacterGalleryInfo;
        if (typeof getGalleryInfo === 'function') {
            getGalleryInfo(hydratedChar).then((info) => {
                if (!modal.isConnected) return;
                const count = info?.count || info?.files?.length || 0;
                if (count > 0) {
                    galleryMetaEl.textContent = `(${count} file${count === 1 ? '' : 's'})`;
                } else if (!hasCustomCopyGallery) {
                    galleryMetaEl.textContent = '(empty)';
                    copyGalleryCb.disabled = true;
                }
            }).catch(() => {});
        }
    }

    const setError = (msg) => {
        if (!msg) {
            errorEl.textContent = '';
            errorEl.classList.add('hidden');
            return;
        }
        errorEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> <span>${escapeHtml(msg)}</span>`;
        errorEl.classList.remove('hidden');
    };

    const handleConfirm = async () => {
        if (isWorking) return;
        const newName = (nameInput.value || '').trim();
        if (!newName) {
            setError('Please enter a name for the duplicated character.');
            nameInput.focus();
            return;
        }

        setError('');
        isWorking = true;
        confirmBtn.disabled = true;
        cancelBtn.disabled = true;
        closeBtn.disabled = true;
        confirmBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Duplicating…';

        try {
            // 1. Fetch original avatar PNG and ensure valid PNG bytes
            const avatarResp = await fetch(`/characters/${encodeURIComponent(hydratedChar.avatar)}`);
            if (!avatarResp.ok) {
                throw new Error(`Could not fetch original avatar (HTTP ${avatarResp.status})`);
            }
            const rawAvatarBuf = await avatarResp.arrayBuffer();
            const pngBuffer = await resolveEnsurePng(rawAvatarBuf, deps);
            if (!pngBuffer) {
                throw new Error('Could not convert original avatar image to PNG.');
            }

            // 2. Build clean V2 card JSON
            const srcData = hydratedChar.data || hydratedChar;
            const clonedExt = (srcData.extensions && typeof srcData.extensions === 'object' && !Array.isArray(srcData.extensions))
                ? safeClone(srcData.extensions)
                : {};

            // Never carry over version history UID or original gallery_id
            delete clonedExt.version_uid;
            const hadGalleryId = Boolean(clonedExt.gallery_id);
            delete clonedExt.gallery_id;

            const genGalleryId = deps.generateGalleryId || globalThis?.window?.generateGalleryId;
            if (typeof deps.generateGalleryId === 'function' || uniqueGalleryEnabled || hadGalleryId || copyGalleryCb.checked) {
                clonedExt.gallery_id = typeof genGalleryId === 'function' ? genGalleryId() : fallbackGenerateGalleryId();
            }

            // Strip provider links unless user explicitly opted to keep them
            if (!keepProviderCb.checked) {
                for (const pKey of collectProviderExtensionKeys()) {
                    delete clonedExt[pKey];
                }
            }

            const finalTags = copyTagsCb.checked ? [...existingTags] : [];
            const finalLorebook = (copyLorebookCb.checked && lorebookCount > 0) ? safeClone(lorebook) : undefined;

            const cardDataObj = {
                name: newName,
                description: String(srcData.description ?? hydratedChar.description ?? ''),
                personality: String(srcData.personality ?? hydratedChar.personality ?? ''),
                scenario: String(srcData.scenario ?? hydratedChar.scenario ?? ''),
                first_mes: String(srcData.first_mes ?? hydratedChar.first_mes ?? ''),
                mes_example: String(srcData.mes_example ?? hydratedChar.mes_example ?? ''),
                creator_notes: String(srcData.creator_notes ?? hydratedChar.creatorcomment ?? ''),
                system_prompt: String(srcData.system_prompt ?? ''),
                post_history_instructions: String(srcData.post_history_instructions ?? ''),
                alternate_greetings: Array.isArray(srcData.alternate_greetings) ? safeClone(srcData.alternate_greetings) : [],
                tags: finalTags,
                creator: String(srcData.creator ?? ''),
                character_version: String(srcData.character_version ?? ''),
                extensions: clonedExt,
            };
            if (finalLorebook) {
                cardDataObj.character_book = finalLorebook;
            }
            if (Array.isArray(srcData.group_only_greetings)) {
                cardDataObj.group_only_greetings = safeClone(srcData.group_only_greetings);
            }

            const v2Card = {
                spec: 'chara_card_v2',
                spec_version: '2.0',
                name: cardDataObj.name,
                description: cardDataObj.description,
                personality: cardDataObj.personality,
                scenario: cardDataObj.scenario,
                first_mes: cardDataObj.first_mes,
                mes_example: cardDataObj.mes_example,
                creatorcomment: cardDataObj.creator_notes,
                tags: cardDataObj.tags,
                data: cardDataObj,
            };

            // 3. Embed V2 JSON into PNG
            const embedFn = deps.embedCharacterDataInPng || globalThis?.window?.embedCharacterDataInPng || embedCardJsonInPngFallback;
            const embeddedPng = embedFn(pngBuffer, v2Card);
            if (!embeddedPng) {
                throw new Error('Failed to embed character data into PNG.');
            }

            // 4. Upload to SillyTavern's /api/characters/import endpoint
            const safeFileName = `${slugifyFileName(newName)}.png`;
            const uploadFile = new File([embeddedPng], safeFileName, { type: 'image/png' });
            const formData = new FormData();
            formData.append('avatar', uploadFile);
            formData.append('file_type', 'png');

            const csrfToken = getCSRFToken(deps);
            const importResp = await fetch('/api/characters/import', {
                method: 'POST',
                headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {},
                body: formData,
            });

            const respText = await importResp.text();
            if (!importResp.ok) {
                throw new Error(`Import failed (${importResp.status}): ${respText}`);
            }

            let importResult;
            try {
                importResult = JSON.parse(respText);
            } catch {
                throw new Error(`Unexpected response from server: ${respText.slice(0, 160)}`);
            }
            if (importResult?.error) {
                throw new Error('Server returned an error while importing duplicated character.');
            }

            const newAvatar = ensurePngExt(importResult?.file_name || safeFileName);

            // 5. Restore ST-illegal characters in data.name if needed (matching provider-utils.js)
            if (ST_ILLEGAL_NAME_CHARS.test(newName)) {
                try {
                    const restoreResp = await resolveApiRequest(deps, '/characters/merge-attributes', 'POST', {
                        avatar: newAvatar,
                        data: { name: newName },
                    });
                    if (!restoreResp?.ok) {
                        console.warn('[CardFileOps] Failed to restore special characters in duplicated name');
                    }
                } catch (e) {
                    console.warn('[CardFileOps] Name restore error:', e?.message || e);
                }
            }

            // 6. Optional gallery media copy
            let galleryMsg = '';
            if (copyGalleryCb.checked) {
                confirmBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Copying gallery…';
                const targetStub = { avatar: newAvatar, name: newName, data: cardDataObj };
                try {
                    if (typeof deps.copyGalleryFolder === 'function') {
                        await deps.copyGalleryFolder(hydratedChar, targetStub);
                        galleryMsg = ' (gallery copied)';
                    } else {
                        const res = await copyGalleryFolderBuiltin(hydratedChar, targetStub, deps);
                        if (res.copied > 0) {
                            galleryMsg = ` (${res.copied} gallery file${res.copied === 1 ? '' : 's'} copied)`;
                        }
                    }
                } catch (galErr) {
                    console.warn('[CardFileOps] Gallery copy failed:', galErr);
                    showToast(deps, `Duplicated card, but gallery copy failed: ${galErr.message}`, 'warning', 5000);
                }
            }

            // 7. Add/reload character into library
            let newChar = null;
            const addCharFn = deps.fetchAndAddCharacter || globalThis?.window?.fetchAndAddCharacter;
            const reloadFn = deps.reloadCharacters || globalThis?.window?.fetchCharacters;

            if (typeof addCharFn === 'function') {
                newChar = await addCharFn(newAvatar);
            }
            if (!newChar && typeof reloadFn === 'function') {
                await reloadFn(true);
                newChar = globalThis?.window?.getCharacterByAvatar?.(newAvatar) || null;
            }

            (deps.performSearch || globalThis?.window?.performSearch)?.();
            showToast(deps, `Duplicated "${newName}"${galleryMsg}`, 'success');

            isWorking = false;
            closeModal();

            if (openAfterCb.checked && newChar) {
                const openModalFn = deps.openCharacterModal || globalThis?.window?.openModal;
                if (typeof openModalFn === 'function') {
                    setTimeout(() => openModalFn(newChar), 120);
                }
            }
        } catch (err) {
            console.error('[CardFileOps] Duplicate failed:', err);
            setError(err?.message || 'Failed to duplicate character.');
            isWorking = false;
            confirmBtn.disabled = false;
            cancelBtn.disabled = false;
            closeBtn.disabled = false;
            confirmBtn.innerHTML = '<i class="fa-solid fa-clone"></i> Duplicate';
        }
    };

    confirmBtn.addEventListener('click', handleConfirm);
    nameInput.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleConfirm();
        }
    });

    requestAnimationFrame(() => {
        modal.classList.add('visible');
        nameInput.focus();
        nameInput.select();
    });
}

// ========================================
// ISSUE #44: UPDATE FROM LOCAL FILE MODAL
// ========================================

/**
 * Open the Update Character from Local File (.png / .json) modal.
 * Updates selected fields and/or avatar in-place without deleting chats, gallery,
 * playlists, or version history.
 *
 * @param {Object} char
 * @param {Object} [deps={}]
 * @returns {Promise<void>}
 */
export async function openUpdateFromFileModal(char, deps = {}) {
    if (!char || !char.avatar) {
        showToast(deps, 'No character selected to update', 'warning');
        return;
    }

    const hydratedChar = await hydrateCharIfNeeded(char, deps);
    const charName = hydratedChar.data?.name || hydratedChar.name || hydratedChar.avatar;

    // Remove any stale modal instance
    document.getElementById('updateFromFileModal')?.remove();

    const modal = document.createElement('div');
    modal.id = 'updateFromFileModal';
    modal.className = 'cl-modal cl-modal-drawer cfo-modal cfo-update-modal';
    modal.innerHTML = `
        <div class="cl-modal-content cfo-modal-content cfo-modal-wide">
            <div class="cl-modal-header">
                <h3><i class="fa-solid fa-file-arrow-up"></i> Update from Local File</h3>
                <button type="button" class="cl-modal-close" id="uffCloseBtn" aria-label="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="cl-modal-body cfo-body">
                <div class="cfo-char-banner">
                    <img class="cfo-char-thumb" src="${escapeHtml(getAvatarPreviewUrl(hydratedChar, deps))}" alt="" />
                    <div class="cfo-char-meta">
                        <div class="cfo-char-name">${escapeHtml(charName)}</div>
                        <div class="cfo-char-sub">Update fields &amp; avatar in-place from a .png or .json card file</div>
                    </div>
                </div>

                <div class="cfo-dropzone" id="uffDropzone" tabindex="0" role="button" aria-label="Drop a character card PNG, JSON, or CHARX file, or click to browse">
                    <input type="file" id="uffFileInput" accept=".png,.json,.charx,image/png,application/json,application/zip" hidden />
                    <i class="fa-solid fa-cloud-arrow-up cfo-dropzone-icon"></i>
                    <div class="cfo-dropzone-title">Drop a .png, .json, or .charx character card here</div>
                    <div class="cfo-dropzone-sub">or click to choose a file from your device</div>
                </div>

                <div class="cfo-error hidden" id="uffError"></div>

                <div class="cfo-diff-stage hidden" id="uffDiffStage">
                    <div class="cfo-file-bar">
                        <div class="cfo-file-bar-left">
                            <span class="cfo-file-badge" id="uffFileTypeBadge">PNG</span>
                            <span class="cfo-file-name" id="uffFileName"></span>
                        </div>
                        <button type="button" class="glass-btn cfo-change-file-btn" id="uffChangeFileBtn">
                            <i class="fa-solid fa-folder-open"></i> Change File
                        </button>
                    </div>

                    <div class="cfo-diff-toolbar" id="uffDiffToolbar">
                        <span class="cfo-diff-count" id="uffDiffCount"></span>
                        <div class="cfo-diff-toolbar-btns">
                            <button type="button" class="glass-btn cfo-mini-btn" id="uffSelectAllBtn">Select All</button>
                            <button type="button" class="glass-btn cfo-mini-btn" id="uffSelectNoneBtn">None</button>
                        </div>
                    </div>

                    <div class="cfo-diff-list" id="uffDiffList"></div>

                    <div class="cfo-options-group cfo-update-options">
                        <label class="cfo-check-row hidden" id="uffAvatarRow">
                            <input type="checkbox" id="uffUpdateAvatar" checked />
                            <img class="cfo-avatar-mini" id="uffIncomingAvatarImg" alt="" />
                            <span class="cfo-check-content">
                                <span class="cfo-check-title">Update Avatar Image</span>
                                <span class="cfo-check-desc">Replaces the card portrait in-place without changing the filename</span>
                            </span>
                        </label>

                        <label class="cfo-check-row">
                            <input type="checkbox" id="uffSaveSnapshot" checked />
                            <span class="cfo-check-content">
                                <span class="cfo-check-title">Save Version Snapshot before updating</span>
                                <span class="cfo-check-desc">Captures current card state in Version History so you can roll back anytime</span>
                            </span>
                        </label>
                    </div>
                </div>

                <div class="cfo-info-note">
                    <i class="fa-solid fa-shield-halved"></i>
                    <span>Existing chats, gallery media, playlists, and version snapshots are preserved.</span>
                </div>
            </div>
            <div class="cl-modal-footer">
                <button type="button" class="cl-btn cl-btn-secondary" id="uffCancelBtn">Cancel</button>
                <button type="button" class="cl-btn cl-btn-primary" id="uffApplyBtn" disabled>
                    <i class="fa-solid fa-check"></i> Apply Update
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    let isWorking = false;
    let parsedFile = null;
    let currentDiffs = [];
    let incomingAvatarObjectUrl = null;

    const revokeIncomingPreview = () => {
        if (incomingAvatarObjectUrl) {
            URL.revokeObjectURL(incomingAvatarObjectUrl);
            incomingAvatarObjectUrl = null;
        }
    };

    const onKeyDown = (e) => {
        if (e.key === 'Escape' && !globalThis?.window?.registerOverlay) {
            closeModal();
        }
    };

    const closeModal = () => {
        if (isWorking) return;
        document.removeEventListener('keydown', onKeyDown);
        revokeIncomingPreview();
        modal.classList.remove('visible');
        setTimeout(() => modal.remove(), 200);
    };

    registerModalOverlay('updateFromFileModal', closeModal);
    bindBackdropClose(modal, closeModal);
    document.addEventListener('keydown', onKeyDown);

    const dropzone = modal.querySelector('#uffDropzone');
    const fileInput = modal.querySelector('#uffFileInput');
    const errorEl = modal.querySelector('#uffError');
    const diffStage = modal.querySelector('#uffDiffStage');
    const fileTypeBadge = modal.querySelector('#uffFileTypeBadge');
    const fileNameEl = modal.querySelector('#uffFileName');
    const changeFileBtn = modal.querySelector('#uffChangeFileBtn');
    const diffToolbar = modal.querySelector('#uffDiffToolbar');
    const diffCountEl = modal.querySelector('#uffDiffCount');
    const selectAllBtn = modal.querySelector('#uffSelectAllBtn');
    const selectNoneBtn = modal.querySelector('#uffSelectNoneBtn');
    const diffListEl = modal.querySelector('#uffDiffList');
    const avatarRow = modal.querySelector('#uffAvatarRow');
    const updateAvatarCb = modal.querySelector('#uffUpdateAvatar');
    const incomingAvatarImg = modal.querySelector('#uffIncomingAvatarImg');
    const saveSnapshotCb = modal.querySelector('#uffSaveSnapshot');
    const applyBtn = modal.querySelector('#uffApplyBtn');
    const cancelBtn = modal.querySelector('#uffCancelBtn');
    const closeBtn = modal.querySelector('#uffCloseBtn');

    closeBtn.addEventListener('click', closeModal);
    cancelBtn.addEventListener('click', closeModal);

    const setError = (msg) => {
        if (!msg) {
            errorEl.textContent = '';
            errorEl.classList.add('hidden');
            return;
        }
        errorEl.innerHTML = `<i class="fa-solid fa-circle-exclamation"></i> <span>${escapeHtml(msg)}</span>`;
        errorEl.classList.remove('hidden');
    };

    const getCheckedFieldKeys = () => {
        const checked = [];
        diffListEl.querySelectorAll('input.cfo-diff-cb:checked').forEach((cb) => {
            checked.push(cb.dataset.fieldKey);
        });
        return checked;
    };

    const refreshApplyState = () => {
        if (!parsedFile) {
            applyBtn.disabled = true;
            applyBtn.innerHTML = '<i class="fa-solid fa-check"></i> Apply Update';
            return;
        }
        const checkedCount = getCheckedFieldKeys().length;
        const willUpdateAvatar = parsedFile.isPng && updateAvatarCb.checked;
        const totalActions = checkedCount + (willUpdateAvatar ? 1 : 0);
        applyBtn.disabled = totalActions === 0;

        if (checkedCount > 0 && willUpdateAvatar) {
            applyBtn.innerHTML = `<i class="fa-solid fa-check"></i> Apply ${checkedCount} Field${checkedCount === 1 ? '' : 's'} &amp; Avatar`;
        } else if (checkedCount > 0) {
            applyBtn.innerHTML = `<i class="fa-solid fa-check"></i> Apply ${checkedCount} Field${checkedCount === 1 ? '' : 's'}`;
        } else if (willUpdateAvatar) {
            applyBtn.innerHTML = '<i class="fa-solid fa-image"></i> Update Avatar Only';
        } else {
            applyBtn.innerHTML = '<i class="fa-solid fa-check"></i> Apply Update';
        }
    };

    const renderDiffChecklist = () => {
        if (currentDiffs.length === 0) {
            diffToolbar.classList.add('hidden');
            diffListEl.innerHTML = `
                <div class="cfo-no-diffs">
                    <i class="fa-solid fa-circle-check"></i>
                    <div>
                        <div class="cfo-no-diffs-title">No text field changes detected</div>
                        <div class="cfo-no-diffs-sub">${parsedFile.isPng ? 'All card fields match. You can still update the avatar image below.' : 'Every field in this JSON matches the current character.'}</div>
                    </div>
                </div>
            `;
            return;
        }

        diffToolbar.classList.remove('hidden');
        diffCountEl.textContent = `${currentDiffs.length} changed field${currentDiffs.length === 1 ? '' : 's'}`;

        diffListEl.innerHTML = currentDiffs.map((diff) => {
            const oldSummary = formatDiffSideSummary(diff, 'old');
            const newSummary = formatDiffSideSummary(diff, 'new');
            const badgeClass = diff.isClearing
                ? 'cfo-badge-warn'
                : (diff.isAdding ? 'cfo-badge-add' : 'cfo-badge-mod');
            const badgeText = diff.isClearing
                ? 'Clears field'
                : (diff.isAdding ? 'Added' : 'Modified');
            const defaultChecked = !diff.isClearing;

            return `
                <label class="cfo-diff-item${diff.isClearing ? ' cfo-diff-clearing' : ''}">
                    <input type="checkbox" class="cfo-diff-cb" data-field-key="${escapeHtml(diff.key)}" ${defaultChecked ? 'checked' : ''} />
                    <div class="cfo-diff-item-body">
                        <div class="cfo-diff-item-header">
                            <span class="cfo-diff-field-name">${escapeHtml(diff.label)}</span>
                            <span class="cfo-diff-badge ${badgeClass}">${badgeText}</span>
                        </div>
                        <div class="cfo-diff-compare">
                            <div class="cfo-diff-side cfo-diff-old">
                                <span class="cfo-diff-side-tag">Current (${escapeHtml(oldSummary.meta)})</span>
                                <span class="cfo-diff-snippet">${escapeHtml(oldSummary.preview)}</span>
                            </div>
                            <div class="cfo-diff-side cfo-diff-new">
                                <span class="cfo-diff-side-tag">Incoming (${escapeHtml(newSummary.meta)})</span>
                                <span class="cfo-diff-snippet">${escapeHtml(newSummary.preview)}</span>
                            </div>
                        </div>
                    </div>
                </label>
            `;
        }).join('');
    };

    const handlePickedFile = async (file) => {
        if (!file || isWorking) return;
        setError('');
        try {
            const parsed = await parseLocalCardFile(file);
            parsedFile = parsed;
            currentDiffs = diffCardFields(hydratedChar, parsed.cardData);

            fileTypeBadge.textContent = parsed.isCharx ? 'CHARX' : (parsed.isPng ? 'PNG' : 'JSON');
            fileTypeBadge.className = `cfo-file-badge ${parsed.isPng ? 'is-png' : 'is-json'}${parsed.isCharx ? ' is-charx' : ''}`;
            fileNameEl.textContent = parsed.fileName;

            revokeIncomingPreview();
            if (parsed.isPng && parsed.pngBuffer) {
                incomingAvatarObjectUrl = URL.createObjectURL(new Blob([parsed.pngBuffer], { type: parsed.avatarMime || 'image/png' }));
                incomingAvatarImg.src = incomingAvatarObjectUrl;
                updateAvatarCb.checked = true;
                avatarRow.classList.remove('hidden');
            } else {
                updateAvatarCb.checked = false;
                avatarRow.classList.add('hidden');
            }

            renderDiffChecklist();
            dropzone.classList.add('hidden');
            diffStage.classList.remove('hidden');
            refreshApplyState();
        } catch (err) {
            console.warn('[CardFileOps] File parse failed:', err);
            setError(err?.message || 'Could not parse the selected file.');
        }
    };

    // Dropzone & file picker wiring
    dropzone.addEventListener('click', () => fileInput.click());
    dropzone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            fileInput.click();
        }
    });
    changeFileBtn.addEventListener('click', () => {
        fileInput.value = '';
        fileInput.click();
    });
    fileInput.addEventListener('change', (e) => {
        const file = e.target.files?.[0];
        if (file) handlePickedFile(file);
    });

    const preventDefaults = (e) => {
        e.preventDefault();
        e.stopPropagation();
    };
    ['dragenter', 'dragover'].forEach((evt) => {
        dropzone.addEventListener(evt, (e) => {
            preventDefaults(e);
            dropzone.classList.add('is-dragover');
        });
    });
    ['dragleave', 'drop'].forEach((evt) => {
        dropzone.addEventListener(evt, (e) => {
            preventDefaults(e);
            dropzone.classList.remove('is-dragover');
        });
    });
    dropzone.addEventListener('drop', (e) => {
        const file = e.dataTransfer?.files?.[0];
        if (file) handlePickedFile(file);
    });

    // Checklist controls
    diffListEl.addEventListener('change', (e) => {
        if (e.target.classList.contains('cfo-diff-cb')) refreshApplyState();
    });
    updateAvatarCb.addEventListener('change', refreshApplyState);

    selectAllBtn.addEventListener('click', () => {
        diffListEl.querySelectorAll('input.cfo-diff-cb').forEach((cb) => { cb.checked = true; });
        refreshApplyState();
    });
    selectNoneBtn.addEventListener('click', () => {
        diffListEl.querySelectorAll('input.cfo-diff-cb').forEach((cb) => { cb.checked = false; });
        refreshApplyState();
    });

    // Apply handler
    applyBtn.addEventListener('click', async () => {
        if (isWorking || !parsedFile) return;

        const checkedKeys = new Set(getCheckedFieldKeys());
        const willUpdateAvatar = parsedFile.isPng && updateAvatarCb.checked && Boolean(parsedFile.pngBuffer);
        if (checkedKeys.size === 0 && !willUpdateAvatar) return;

        setError('');
        isWorking = true;
        applyBtn.disabled = true;
        cancelBtn.disabled = true;
        closeBtn.disabled = true;
        changeFileBtn.disabled = true;
        applyBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Applying…';

        try {
            // 1. Optional pre-update version snapshot
            if (saveSnapshotCb.checked) {
                const snapLabel = `Before file update: ${parsedFile.fileName}`;
                try {
                    if (typeof deps.createVersionSnapshot === 'function') {
                        await deps.createVersionSnapshot(hydratedChar, snapLabel);
                    } else if (typeof globalThis?.window?.autoSnapshotBeforeChange === 'function') {
                        await globalThis.window.autoSnapshotBeforeChange(hydratedChar, snapLabel, { embedAvatar: willUpdateAvatar });
                    }
                } catch (snapErr) {
                    console.warn('[CardFileOps] Snapshot before file update failed:', snapErr);
                }
            }

            // 2. Build fieldUpdates for all checked diffs
            const fieldUpdates = {};
            let updatedFieldCount = 0;

            for (const diff of currentDiffs) {
                if (!checkedKeys.has(diff.key)) continue;
                updatedFieldCount++;

                if (diff.key === 'depth_prompt') {
                    const dp = diff.newValue || {};
                    fieldUpdates['depth_prompt.prompt'] = dp.prompt ?? '';
                    fieldUpdates['depth_prompt.depth'] = Number.isFinite(Number(dp.depth)) ? Number(dp.depth) : 4;
                    fieldUpdates['depth_prompt.role'] = dp.role || 'system';
                } else if (diff.key === 'character_book') {
                    fieldUpdates.character_book = diff.newValue ? safeClone(diff.newValue) : null;
                } else if (Array.isArray(diff.newValue)) {
                    fieldUpdates[diff.key] = safeClone(diff.newValue);
                } else {
                    fieldUpdates[diff.key] = diff.newValue;
                }
            }

            // 3. Write card fields in-place
            if (Object.keys(fieldUpdates).length > 0) {
                let writeOk = false;
                if (typeof deps.writeCardFields === 'function') {
                    const res = await deps.writeCardFields(hydratedChar.avatar, fieldUpdates);
                    writeOk = res !== false && res?.ok !== false;
                } else if (typeof globalThis?.window?.applyCardFieldUpdates === 'function') {
                    writeOk = await globalThis.window.applyCardFieldUpdates(hydratedChar.avatar, fieldUpdates);
                } else if (typeof globalThis?.window?.writeCardFields === 'function') {
                    const res = await globalThis.window.writeCardFields(hydratedChar, fieldUpdates);
                    writeOk = Boolean(res?.ok);
                } else {
                    throw new Error('Card write helper is unavailable.');
                }

                if (!writeOk) {
                    throw new Error('Failed to save updated character fields to SillyTavern.');
                }
            }

            // 4. Replace avatar in-place via /api/characters/edit-avatar (preserves chats/snapshots/filename)
            if (willUpdateAvatar) {
                const avatarPngBuf = await resolveEnsurePng(parsedFile.pngBuffer, deps);
                if (!avatarPngBuf) {
                    throw new Error('Could not prepare replacement avatar PNG.');
                }
                const formData = new FormData();
                formData.append('avatar', new File([avatarPngBuf], 'avatar.png', { type: 'image/png' }));
                formData.append('avatar_url', hydratedChar.avatar);

                const csrfToken = getCSRFToken(deps);
                const avatarResp = await fetch('/api/characters/edit-avatar', {
                    method: 'POST',
                    headers: csrfToken ? { 'X-CSRF-Token': csrfToken } : {},
                    body: formData,
                });
                if (!avatarResp.ok) {
                    const errText = await avatarResp.text().catch(() => '');
                    throw new Error(`Avatar update failed (${avatarResp.status}): ${errText}`);
                }

                (deps.bumpAvatarCacheBust || globalThis?.window?.bumpAvatarCacheBust)?.(hydratedChar.avatar);
            }

            // 5. Refresh character in-place
            if (typeof deps.refreshCharacter === 'function') {
                await deps.refreshCharacter(hydratedChar.avatar);
            } else {
                globalThis?.window?.notifySTCharacterEdited?.(hydratedChar.avatar);
                globalThis?.window?.performSearch?.();
            }

            const parts = [];
            if (updatedFieldCount > 0) parts.push(`${updatedFieldCount} field${updatedFieldCount === 1 ? '' : 's'}`);
            if (willUpdateAvatar) parts.push('avatar');
            showToast(deps, `Updated ${parts.join(' and ')} for "${hydratedChar.data?.name || charName}"`, 'success');

            isWorking = false;
            closeModal();
        } catch (err) {
            console.error('[CardFileOps] Update from file failed:', err);
            setError(err?.message || 'Failed to apply update.');
            isWorking = false;
            cancelBtn.disabled = false;
            closeBtn.disabled = false;
            changeFileBtn.disabled = false;
            refreshApplyState();
        }
    });

    requestAnimationFrame(() => {
        modal.classList.add('visible');
    });
}

export default {
    parseLocalCardFile,
    diffCardFields,
    openDuplicateCardModal,
    openUpdateFromFileModal,
};
