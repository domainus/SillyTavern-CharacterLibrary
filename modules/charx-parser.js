// Pure zero-dependency `.charx` Character Card V3 ZIP parser & builder.
//
// Safe to import directly in both browser ESM and Node 18+ (`node --test`).
// Supports ZIP compression method 0 (STORE) and method 8 (DEFLATE raw via
// DecompressionStream('deflate-raw') with Node `node:zlib` fallback).

// ========================================
// CONSTANTS
// ========================================

const ZIP_LOCAL_HEADER_SIG = 0x04034b50;
const ZIP_CENTRAL_DIR_SIG = 0x02014b50;
const ZIP_EOCD_SIG = 0x06054b50;

const MIME_BY_EXT = Object.freeze({
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    bmp: 'image/bmp',
    avif: 'image/avif',
    svg: 'image/svg+xml',
    ico: 'image/x-icon',
    mp3: 'audio/mpeg',
    wav: 'audio/wav',
    ogg: 'audio/ogg',
    flac: 'audio/flac',
    m4a: 'audio/mp4',
    mp4: 'video/mp4',
    webm: 'video/webm',
    json: 'application/json',
    txt: 'text/plain',
    md: 'text/markdown',
    css: 'text/css',
    html: 'text/html',
});

const EXT_BY_MIME = Object.freeze({
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/bmp': 'bmp',
    'image/avif': 'avif',
    'image/svg+xml': 'svg',
});

// ========================================
// BINARY / CRC32 / DEFLATE HELPERS
// ========================================

function toUint8Array(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return null;
}

/**
 * Returns true if the buffer starts with the standard PKZIP local-file-header signature (`PK\x03\x04`).
 * Accepts `Uint8Array`, `ArrayBuffer`, or any `ArrayBufferView`.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView} uint8
 * @returns {boolean}
 */
export function isZipBuffer(uint8) {
    const bytes = toUint8Array(uint8);
    if (!bytes || bytes.length < 4) return false;
    return bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x03 && bytes[3] === 0x04;
}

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

function decodeUtf8(bytes) {
    return new TextDecoder('utf-8').decode(bytes);
}

function decodeBase64Bytes(base64) {
    const clean = String(base64 || '').replace(/\s+/g, '');
    if (typeof atob === 'function') {
        const binary = atob(clean);
        const out = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            out[i] = binary.charCodeAt(i);
        }
        return out;
    }
    if (typeof Buffer !== 'undefined') {
        const buf = Buffer.from(clean, 'base64');
        return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    }
    throw new Error('Base64 decoding is unavailable in this environment');
}

async function inflateRawBytes(compressedBytes) {
    if (typeof DecompressionStream === 'function') {
        try {
            const ds = new DecompressionStream('deflate-raw');
            const writer = ds.writable.getWriter();
            // Do not await write before reading to avoid stream backpressure deadlocks on large payloads.
            const writeDone = writer.write(compressedBytes).then(() => writer.close());
            const reader = ds.readable.getReader();
            const chunks = [];
            let totalLen = 0;
            while (true) {
                const { done, value } = await reader.read();
                if (done) break;
                const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
                chunks.push(chunk);
                totalLen += chunk.byteLength;
            }
            await writeDone;

            const out = new Uint8Array(totalLen);
            let offset = 0;
            for (const c of chunks) {
                out.set(c, offset);
                offset += c.byteLength;
            }
            return out;
        } catch (err) {
            if (typeof process === 'undefined' || !process.versions?.node) {
                throw err;
            }
        }
    }

    if (typeof process !== 'undefined' && process.versions?.node) {
        const zlib = await import('node:zlib');
        const inflated = zlib.inflateRawSync(compressedBytes);
        return new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
    }

    throw new Error('ZIP deflate decompression is not supported in this runtime');
}

function sanitizeZipPath(rawPath) {
    const normalized = String(rawPath || '')
        .replace(/\\/g, '/')
        .replace(/^\/+/, '');
    const parts = [];
    for (const seg of normalized.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            parts.pop();
            continue;
        }
        parts.push(seg);
    }
    return parts.join('/');
}

function stripEmbedUriPrefix(uri) {
    if (typeof uri !== 'string') return '';
    // CCv3 spec uses `embeded://` (one 'd'); also accept `embedded://` and `__asset:`/`__asset://`
    const trimmed = uri.trim();
    const match = trimmed.match(/^(?:embeded|embedded):\/\/(.+)$/i);
    if (match) return sanitizeZipPath(match[1]);
    return '';
}

function detectMimeFromBytes(bytes) {
    if (!bytes || bytes.length < 4) return null;
    // PNG: 89 50 4E 47
    if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
        return 'image/png';
    }
    // JPEG: FF D8 FF
    if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
        return 'image/jpeg';
    }
    // GIF: GIF8
    if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
        return 'image/gif';
    }
    // WEBP: RIFF....WEBP
    if (
        bytes.length >= 12
        && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
        && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50
    ) {
        return 'image/webp';
    }
    // AVIF: ....ftypavif
    if (
        bytes.length >= 12
        && bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70
        && bytes[8] === 0x61 && bytes[9] === 0x76 && bytes[10] === 0x69 && bytes[11] === 0x66
    ) {
        return 'image/avif';
    }
    // BMP: BM
    if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
        return 'image/bmp';
    }
    return null;
}

function extractExtFromPath(pathStr) {
    const clean = String(pathStr || '');
    const slash = clean.lastIndexOf('/');
    const base = slash >= 0 ? clean.slice(slash + 1) : clean;
    const dot = base.lastIndexOf('.');
    if (dot <= 0 || dot === base.length - 1) return '';
    return base.slice(dot + 1).toLowerCase();
}

function extractBaseName(pathStr) {
    const clean = String(pathStr || '');
    const slash = clean.lastIndexOf('/');
    const base = slash >= 0 ? clean.slice(slash + 1) : clean;
    const dot = base.lastIndexOf('.');
    return dot > 0 ? base.slice(0, dot) : base;
}

function inferMime(ext, bytes) {
    const detected = detectMimeFromBytes(bytes);
    if (detected) return detected;
    const cleanExt = String(ext || '').replace(/^\./, '').toLowerCase();
    if (cleanExt && Object.prototype.hasOwnProperty.call(MIME_BY_EXT, cleanExt)) {
        return MIME_BY_EXT[cleanExt];
    }
    return 'application/octet-stream';
}

function inferAssetTypeFromPath(pathStr) {
    const parts = String(pathStr || '').toLowerCase().split('/').filter(Boolean);
    if (parts[0] === 'assets' && parts.length >= 2) {
        return parts[1];
    }
    return 'other';
}

// ========================================
// PURE ZIP READER (CENTRAL DIR + LOCAL FALLBACK)
// ========================================

function findEocdOffset(bytes, view) {
    const minOffset = Math.max(0, bytes.length - 65557);
    for (let i = bytes.length - 22; i >= minOffset; i--) {
        if (view.getUint32(i, true) === ZIP_EOCD_SIG) {
            const commentLen = view.getUint16(i + 20, true);
            if (i + 22 + commentLen === bytes.length) {
                return i;
            }
        }
    }
    return -1;
}

function readZipEntryHeadersFromCentralDir(bytes, view, eocdOffset) {
    const entryCount = view.getUint16(eocdOffset + 10, true);
    const cdSize = view.getUint32(eocdOffset + 12, true);
    const cdOffset = view.getUint32(eocdOffset + 16, true);

    if (cdOffset === 0xffffffff || cdSize === 0xffffffff || entryCount === 0xffff) {
        throw new Error('ZIP64 archives are not supported');
    }
    if (cdOffset + cdSize > bytes.length) {
        throw new Error('Corrupt ZIP central directory (out of bounds)');
    }

    const entries = [];
    let pos = cdOffset;
    const cdEnd = cdOffset + cdSize;

    for (let i = 0; i < entryCount && pos + 46 <= cdEnd; i++) {
        if (view.getUint32(pos, true) !== ZIP_CENTRAL_DIR_SIG) {
            throw new Error('Corrupt ZIP central directory header');
        }
        const flags = view.getUint16(pos + 8, true);
        const method = view.getUint16(pos + 10, true);
        const crc32 = view.getUint32(pos + 16, true);
        const compressedSize = view.getUint32(pos + 20, true);
        const uncompressedSize = view.getUint32(pos + 24, true);
        const nameLen = view.getUint16(pos + 28, true);
        const extraLen = view.getUint16(pos + 30, true);
        const commentLen = view.getUint16(pos + 32, true);
        const localHeaderOffset = view.getUint32(pos + 42, true);

        const nameStart = pos + 46;
        const nameEnd = nameStart + nameLen;
        if (nameEnd > bytes.length) break;

        const rawName = decodeUtf8(bytes.subarray(nameStart, nameEnd));
        pos = nameEnd + extraLen + commentLen;

        if (rawName.endsWith('/')) continue;

        if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== ZIP_LOCAL_HEADER_SIG) {
            throw new Error(`Invalid local file header for "${rawName}"`);
        }
        const localNameLen = view.getUint16(localHeaderOffset + 26, true);
        const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > bytes.length) {
            throw new Error(`Truncated ZIP entry data for "${rawName}"`);
        }

        entries.push({
            rawName,
            path: sanitizeZipPath(rawName),
            flags,
            method,
            crc32,
            compressedSize,
            uncompressedSize,
            dataStart,
            dataEnd,
        });
    }

    return entries;
}

function readZipEntryHeadersFromLocalHeaders(bytes, view) {
    const entries = [];
    let pos = 0;

    while (pos + 30 <= bytes.length) {
        if (view.getUint32(pos, true) !== ZIP_LOCAL_HEADER_SIG) break;
        const flags = view.getUint16(pos + 6, true);
        const method = view.getUint16(pos + 8, true);
        const crc32 = view.getUint32(pos + 14, true);
        const compressedSize = view.getUint32(pos + 18, true);
        const uncompressedSize = view.getUint32(pos + 22, true);
        const nameLen = view.getUint16(pos + 26, true);
        const extraLen = view.getUint16(pos + 28, true);

        const nameStart = pos + 30;
        const dataStart = nameStart + nameLen + extraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > bytes.length) {
            throw new Error('Truncated ZIP local entry');
        }

        const rawName = decodeUtf8(bytes.subarray(nameStart, nameStart + nameLen));
        if (!rawName.endsWith('/')) {
            entries.push({
                rawName,
                path: sanitizeZipPath(rawName),
                flags,
                method,
                crc32,
                compressedSize,
                uncompressedSize,
                dataStart,
                dataEnd,
            });
        }
        pos = dataEnd;
    }

    return entries;
}

async function extractZipEntryBytes(bytes, entry) {
    const slice = bytes.subarray(entry.dataStart, entry.dataEnd);
    if (entry.method === 0) {
        return slice.slice();
    }
    if (entry.method === 8) {
        return await inflateRawBytes(slice);
    }
    throw new Error(`Unsupported ZIP compression method ${entry.method} for "${entry.path}"`);
}

// ========================================
// CARD NORMALIZATION (V3 + V2 COMPATIBLE)
// ========================================

function safeClone(val) {
    if (val === undefined) return undefined;
    if (val === null || typeof val !== 'object') return val;
    return JSON.parse(JSON.stringify(val));
}

function normalizeStringArray(raw) {
    if (!raw) return [];
    const arr = typeof raw === 'string' ? raw.split(',') : (Array.isArray(raw) ? raw : []);
    const out = [];
    for (const item of arr) {
        if (item == null) continue;
        const s = String(item).trim();
        if (s) out.push(s);
    }
    return out;
}

function normalizeCharxCard(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw new Error('card.json does not contain a valid character card object');
    }

    const hasData = raw.data && typeof raw.data === 'object' && !Array.isArray(raw.data);
    const src = hasData ? raw.data : raw;

    const pickStr = (...keys) => {
        for (const k of keys) {
            if (typeof src[k] === 'string') return src[k];
            if (hasData && typeof raw[k] === 'string') return raw[k];
        }
        return '';
    };

    const spec = typeof raw.spec === 'string' && raw.spec.trim()
        ? raw.spec.trim()
        : 'chara_card_v3';
    const specVersion = raw.spec_version != null
        ? String(raw.spec_version)
        : (spec === 'chara_card_v3' ? '3.0' : '2.0');

    const rawAltGreetings = Array.isArray(src.alternate_greetings)
        ? src.alternate_greetings
        : (hasData && Array.isArray(raw.alternate_greetings) ? raw.alternate_greetings : []);

    const rawGroupGreetings = Array.isArray(src.group_only_greetings)
        ? src.group_only_greetings
        : (hasData && Array.isArray(raw.group_only_greetings) ? raw.group_only_greetings : []);

    const rawTags = src.tags !== undefined ? src.tags : (hasData ? raw.tags : []);
    const rawBook = src.character_book !== undefined
        ? src.character_book
        : (hasData ? raw.character_book : null);

    const rawExt = (src.extensions && typeof src.extensions === 'object' && !Array.isArray(src.extensions))
        ? safeClone(src.extensions)
        : {};

    const rawAssets = Array.isArray(src.assets)
        ? safeClone(src.assets)
        : [];

    // Preserve all V3 fields on `data`, then enforce clean V2-compatible fields.
    const extraV3Fields = {};
    if (hasData) {
        for (const [k, v] of Object.entries(src)) {
            if (v !== undefined) extraV3Fields[k] = safeClone(v);
        }
    }

    const normalizedData = {
        ...extraV3Fields,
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
        tags: normalizeStringArray(rawTags),
        creator: pickStr('creator'),
        character_version: src.character_version != null
            ? String(src.character_version)
            : (hasData && raw.character_version != null ? String(raw.character_version) : ''),
        character_book: (rawBook && typeof rawBook === 'object') ? safeClone(rawBook) : null,
        extensions: rawExt,
        assets: rawAssets,
        group_only_greetings: rawGroupGreetings.map(g => String(g ?? '')),
    };

    if (typeof src.nickname === 'string') {
        normalizedData.nickname = src.nickname;
    }

    return {
        spec,
        spec_version: specVersion,
        data: normalizedData,
    };
}

// ========================================
// PUBLIC CHARX PARSER
// ========================================

/**
 * Parse a `.charx` Character Card V3 ZIP archive into normalized V3/V2-compatible
 * card data, main avatar icon bytes, embedded assets, lorebook, and warnings.
 *
 * @param {ArrayBuffer|Uint8Array|ArrayBufferView} arrayBufferOrUint8
 * @returns {Promise<{
 *   spec: string,
 *   card: Object,
 *   avatarBytes: Uint8Array|null,
 *   avatarMime: string|null,
 *   assets: Array<{ path: string, name: string, type: string, ext: string, bytes: Uint8Array, mime: string }>,
 *   lorebook: Object|null,
 *   warnings: string[]
 * }>}
 */
export async function parseCharxBuffer(arrayBufferOrUint8) {
    const bytes = toUint8Array(arrayBufferOrUint8);
    if (!bytes || bytes.length === 0) {
        throw new Error('Empty .charx buffer');
    }
    if (!isZipBuffer(bytes)) {
        throw new Error('Invalid .charx file: missing PKZIP header');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const warnings = [];

    const eocdOffset = findEocdOffset(bytes, view);
    let headers;
    if (eocdOffset !== -1) {
        headers = readZipEntryHeadersFromCentralDir(bytes, view, eocdOffset);
    } else {
        warnings.push('ZIP end-of-central-directory record missing; fell back to local header scan');
        headers = readZipEntryHeadersFromLocalHeaders(bytes, view);
    }

    if (headers.length === 0) {
        throw new Error('.charx archive contains no files');
    }

    // Locate card.json (prefer root `card.json`, fallback to shortest nested `.../card.json`).
    const cardCandidates = headers
        .filter(h => h.path.toLowerCase() === 'card.json' || h.path.toLowerCase().endsWith('/card.json'))
        .sort((a, b) => a.path.length - b.path.length);

    if (cardCandidates.length === 0) {
        throw new Error('.charx archive is missing card.json');
    }

    const cardEntry = cardCandidates[0];
    const cardJsonBytes = await extractZipEntryBytes(bytes, cardEntry);
    let rawCard;
    try {
        const text = decodeUtf8(cardJsonBytes).replace(/^\uFEFF/, '');
        rawCard = JSON.parse(text);
    } catch (err) {
        throw new Error(`Invalid card.json in .charx archive: ${err.message}`);
    }

    const card = normalizeCharxCard(rawCard);

    // Index V3 data.assets descriptors by embedded path (lowercased) for metadata enrichment.
    const descriptorByPath = new Map();
    const iconDescriptors = [];
    for (const desc of card.data.assets || []) {
        if (!desc || typeof desc !== 'object') continue;
        const embedPath = stripEmbedUriPrefix(desc.uri);
        if (embedPath) {
            descriptorByPath.set(embedPath.toLowerCase(), desc);
        }
        if (String(desc.type || '').toLowerCase() === 'icon') {
            iconDescriptors.push(desc);
        }
    }

    // Extract all non-card.json entries as embedded assets.
    const assets = [];
    const assetByPath = new Map();

    for (const entry of headers) {
        if (entry === cardEntry) continue;
        if (!entry.path) continue;

        let entryBytes;
        try {
            entryBytes = await extractZipEntryBytes(bytes, entry);
        } catch (err) {
            warnings.push(`Skipped "${entry.path}": ${err.message}`);
            continue;
        }

        const desc = descriptorByPath.get(entry.path.toLowerCase()) || null;
        const extFromPath = extractExtFromPath(entry.path);
        const ext = String(desc?.ext || extFromPath || '').replace(/^\./, '').toLowerCase();
        const mime = inferMime(ext, entryBytes);
        const finalExt = ext || EXT_BY_MIME[mime] || '';
        const type = String(desc?.type || inferAssetTypeFromPath(entry.path) || 'other');
        const name = String(desc?.name || extractBaseName(entry.path) || entry.path);

        const asset = {
            path: entry.path,
            name,
            type,
            ext: finalExt,
            bytes: entryBytes,
            mime,
        };
        assets.push(asset);
        assetByPath.set(entry.path.toLowerCase(), asset);
    }

    // Resolve main avatar icon:
    // 1. data.assets icon descriptor named "main" pointing to an embedded file
    // 2. any data.assets icon descriptor pointing to an embedded file
    // 3. any asset under assets/icon/... (preferring name "main")
    // 4. any root-level icon/avatar/main image
    // 5. any data.assets icon descriptor with an inline data:image/...;base64 URI
    let avatarAsset = null;

    const findByDescriptor = (desc) => {
        const p = stripEmbedUriPrefix(desc?.uri);
        if (!p) return null;
        return assetByPath.get(p.toLowerCase()) || null;
    };

    const mainIconDesc = iconDescriptors.find(d => String(d.name || '').toLowerCase() === 'main');
    if (mainIconDesc) avatarAsset = findByDescriptor(mainIconDesc);

    if (!avatarAsset) {
        for (const desc of iconDescriptors) {
            const match = findByDescriptor(desc);
            if (match) {
                avatarAsset = match;
                break;
            }
        }
    }

    if (!avatarAsset) {
        const iconDirAssets = assets.filter(a => a.path.toLowerCase().startsWith('assets/icon/') && a.mime.startsWith('image/'));
        avatarAsset = iconDirAssets.find(a => a.name.toLowerCase() === 'main') || iconDirAssets[0] || null;
    }

    if (!avatarAsset) {
        avatarAsset = assets.find(a =>
            /^(?:icon|avatar|main)\.[a-z0-9]+$/i.test(a.path) && a.mime.startsWith('image/')
        ) || null;
    }

    let avatarBytes = avatarAsset ? avatarAsset.bytes : null;
    let avatarMime = avatarAsset ? avatarAsset.mime : null;

    if (!avatarBytes) {
        for (const desc of iconDescriptors) {
            if (typeof desc?.uri === 'string' && /^data:image\/[^;]+;base64,/i.test(desc.uri)) {
                const match = desc.uri.match(/^data:(image\/[^;]+);base64,(.+)$/i);
                if (match) {
                    try {
                        avatarBytes = decodeBase64Bytes(match[2]);
                        avatarMime = match[1].toLowerCase();
                        break;
                    } catch {
                        warnings.push('Failed to decode inline base64 icon URI');
                    }
                }
            }
        }
    }

    if (!avatarBytes) {
        warnings.push('No icon asset found in .charx archive');
    }

    return {
        spec: card.spec,
        card,
        avatarBytes,
        avatarMime,
        assets,
        lorebook: card.data.character_book || null,
        warnings,
    };
}

// ========================================
// MINIMAL STORED-ZIP CREATOR (FOR TESTS & EXPORT)
// ========================================

function encodeBytes(input) {
    if (input instanceof Uint8Array) return input;
    if (input instanceof ArrayBuffer) return new Uint8Array(input);
    if (ArrayBuffer.isView(input)) {
        return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    if (typeof input === 'string') {
        return new TextEncoder().encode(input);
    }
    return new Uint8Array(0);
}

/**
 * Create a valid stored-method (method 0) `.charx` PKZIP archive.
 * Useful for round-trip unit testing `parseCharxBuffer` and exporting V3 cards.
 *
 * @param {Object|string} card - Character Card V3 object (or JSON string)
 * @param {Uint8Array|ArrayBuffer|null} [avatarBytes=null] - Optional main icon bytes
 * @param {Array<{ path: string, bytes?: Uint8Array|ArrayBuffer|string, data?: Uint8Array|ArrayBuffer|string, content?: Uint8Array|ArrayBuffer|string }>} [extraAssets=[]]
 * @returns {Uint8Array}
 */
export function createCharxZip(card, avatarBytes = null, extraAssets = []) {
    const encoder = new TextEncoder();
    const fileMap = new Map();

    const cardJsonStr = typeof card === 'string' ? card : JSON.stringify(card ?? {}, null, 2);
    fileMap.set('card.json', encoder.encode(cardJsonStr));

    if (avatarBytes) {
        const iconBytes = encodeBytes(avatarBytes);
        if (iconBytes.length > 0) {
            let iconPath = null;
            const rawAssets = card && typeof card === 'object' ? card.data?.assets : null;
            if (Array.isArray(rawAssets)) {
                const iconDesc = rawAssets.find(a => String(a?.type || '').toLowerCase() === 'icon' && String(a?.name || '').toLowerCase() === 'main')
                    || rawAssets.find(a => String(a?.type || '').toLowerCase() === 'icon');
                if (iconDesc?.uri) {
                    const embedded = stripEmbedUriPrefix(iconDesc.uri);
                    if (embedded) iconPath = embedded;
                }
            }
            if (!iconPath) {
                const mime = detectMimeFromBytes(iconBytes);
                const ext = (mime && EXT_BY_MIME[mime]) || 'png';
                iconPath = `assets/icon/images/main.${ext}`;
            }
            fileMap.set(iconPath, iconBytes);
        }
    }

    if (Array.isArray(extraAssets)) {
        for (const item of extraAssets) {
            if (!item || !item.path) continue;
            const cleanPath = sanitizeZipPath(item.path);
            if (!cleanPath) continue;
            const payload = item.bytes ?? item.data ?? item.content ?? new Uint8Array(0);
            fileMap.set(cleanPath, encodeBytes(payload));
        }
    }

    const localParts = [];
    const centralParts = [];
    let localOffset = 0;

    for (const [path, data] of fileMap.entries()) {
        const nameBytes = encoder.encode(path);
        const crc = computeCrc32(data);
        const size = data.byteLength;

        // Local File Header (30 bytes + nameBytes)
        const localHeader = new Uint8Array(30 + nameBytes.length);
        const lView = new DataView(localHeader.buffer);
        lView.setUint32(0, ZIP_LOCAL_HEADER_SIG, true);
        lView.setUint16(4, 20, true);        // version needed 2.0
        lView.setUint16(6, 0x0800, true);    // UTF-8 filename flag
        lView.setUint16(8, 0, true);         // method 0 (STORE)
        lView.setUint16(10, 0, true);        // mod time
        lView.setUint16(12, 0, true);        // mod date
        lView.setUint32(14, crc, true);
        lView.setUint32(18, size, true);
        lView.setUint32(22, size, true);
        lView.setUint16(26, nameBytes.length, true);
        lView.setUint16(28, 0, true);        // extra length
        localHeader.set(nameBytes, 30);

        localParts.push(localHeader, data);

        // Central Directory File Header (46 bytes + nameBytes)
        const cdHeader = new Uint8Array(46 + nameBytes.length);
        const cView = new DataView(cdHeader.buffer);
        cView.setUint32(0, ZIP_CENTRAL_DIR_SIG, true);
        cView.setUint16(4, 20, true);        // version made by
        cView.setUint16(6, 20, true);        // version needed
        cView.setUint16(8, 0x0800, true);    // UTF-8 flag
        cView.setUint16(10, 0, true);        // method 0 (STORE)
        cView.setUint16(12, 0, true);        // mod time
        cView.setUint16(14, 0, true);        // mod date
        cView.setUint32(16, crc, true);
        cView.setUint32(20, size, true);
        cView.setUint32(24, size, true);
        cView.setUint16(28, nameBytes.length, true);
        cView.setUint16(30, 0, true);        // extra len
        cView.setUint16(32, 0, true);        // comment len
        cView.setUint16(34, 0, true);        // disk start
        cView.setUint16(36, 0, true);        // internal attrs
        cView.setUint32(38, 0, true);        // external attrs
        cView.setUint32(42, localOffset, true);
        cdHeader.set(nameBytes, 46);

        centralParts.push(cdHeader);
        localOffset += localHeader.byteLength + data.byteLength;
    }

    const cdSize = centralParts.reduce((sum, p) => sum + p.byteLength, 0);
    const eocd = new Uint8Array(22);
    const eView = new DataView(eocd.buffer);
    eView.setUint32(0, ZIP_EOCD_SIG, true);
    eView.setUint16(4, 0, true);
    eView.setUint16(6, 0, true);
    eView.setUint16(8, fileMap.size, true);
    eView.setUint16(10, fileMap.size, true);
    eView.setUint32(12, cdSize, true);
    eView.setUint32(16, localOffset, true);
    eView.setUint16(20, 0, true);

    const totalSize = localOffset + cdSize + eocd.byteLength;
    const out = new Uint8Array(totalSize);
    let offset = 0;
    for (const part of localParts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    for (const part of centralParts) {
        out.set(part, offset);
        offset += part.byteLength;
    }
    out.set(eocd, offset);

    return out;
}

export default {
    isZipBuffer,
    parseCharxBuffer,
    createCharxZip,
};
