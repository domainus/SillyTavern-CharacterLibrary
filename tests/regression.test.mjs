// Automated Regression Test Suite for SillyTavern-CharacterLibrary
// Run with: node --test tests/regression.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// Minimal browser globals so browser-oriented ESM modules import cleanly in Node
if (typeof globalThis.window === 'undefined') {
    globalThis.window = {
        location: { href: 'http://localhost:8000/scripts/extensions/third-party/SillyTavern-CharacterLibrary/app/library.html', origin: 'http://localhost:8000', pathname: '/app/library.html' },
        addEventListener() {},
        removeEventListener() {},
        registerOverlay() {},
    };
}
if (typeof globalThis.document === 'undefined') {
    globalThis.document = {
        documentElement: { classList: { contains: () => false } },
        body: { appendChild() {}, insertAdjacentHTML() {} },
        head: { appendChild() {} },
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener() {}, appendChild() {}, remove() {} }),
        addEventListener() {},
    };
}
if (typeof globalThis.localStorage === 'undefined') {
    const store = new Map();
    globalThis.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k),
    };
}

// Helper: build a minimal valid PNG with a tEXt chunk (e.g. chara or ccv3)
function crc32(buf) {
    let crc = 0xFFFFFFFF;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let b = 0; b < 8; b++) crc = (crc >>> 1) ^ (crc & 1 ? 0xEDB88320 : 0);
    }
    return (crc ^ 0xFFFFFFFF) >>> 0;
}
function makePngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const body = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(body), 0);
    return Buffer.concat([lenBuf, body, crcBuf]);
}
function buildTestCardPng(cardObj, keyword = 'chara') {
    const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(1, 0);
    ihdr.writeUInt32BE(1, 4);
    ihdr[8] = 8; ihdr[9] = 2;
    const b64 = Buffer.from(JSON.stringify(cardObj), 'utf8').toString('base64');
    const textPayload = Buffer.concat([Buffer.from(keyword, 'latin1'), Buffer.from([0]), Buffer.from(b64, 'latin1')]);
    return Buffer.concat([
        sig,
        makePngChunk('IHDR', ihdr),
        makePngChunk('tEXt', textPayload),
        makePngChunk('IEND', Buffer.alloc(0)),
    ]);
}

// ========================================
// 1. TAG UTILS (#49 Wildcards & #4 ST Tag Sync)
// ========================================

test('tag-utils: wildcard matching (*, ?, #, plain substring)', async () => {
    const { hasWildcard, matchesWildcard, characterMatchesTagPattern } = await import('../modules/tag-utils.js');

    assert.equal(hasWildcard('elf*'), true);
    assert.equal(hasWildcard('s?i-fi'), true);
    assert.equal(hasWildcard('fantasy'), false);

    assert.equal(matchesWildcard('High Elf', '*elf*'), true);
    assert.equal(matchesWildcard('Elf Queen', 'elf*'), true);
    assert.equal(matchesWildcard('Dark Elf', 'elf*'), false);
    assert.equal(matchesWildcard('Sci-Fi', 'sci-??'), true);
    assert.equal(matchesWildcard('#GenshinImpact', '*genshin*'), true);
    assert.equal(matchesWildcard('#GenshinImpact', '#genshin*'), true);
    assert.equal(matchesWildcard('GenshinImpact', '#genshin*'), true);
    assert.equal(matchesWildcard('Dark Fantasy', 'fantasy'), true);

    assert.equal(characterMatchesTagPattern(['RPG', '#DarkElf', 'OC'], '*elf'), true);
    assert.equal(characterMatchesTagPattern(['RPG', 'OC'], '*elf'), false);
});

test('tag-utils: ST native tag push/pull/merge planners are non-destructive', async () => {
    const {
        computeStTagPushPlan,
        applyStTagPushPlan,
        computeStTagPullPlan,
        getMergedCharacterTags,
    } = await import('../modules/tag-utils.js');

    const stTags = [
        { id: 't1', name: 'Fantasy', color: '#ff0000' },
        { id: 't2', name: 'CuratedOnly', color: '#00ff00' },
    ];
    const stTagMap = {
        'aria.png': ['t2'],
    };
    const chars = [
        { avatar: 'aria.png', name: 'Aria', tags: ['fantasy', 'Elf'] },
        { avatar: 'bob.png', name: 'Bob', data: { tags: ['Sci-Fi'] } },
    ];

    const pushPlan = computeStTagPushPlan(chars, stTags, stTagMap);
    assert.equal(pushPlan.newTags.length, 2); // Elf, Sci-Fi (Fantasy matched case-insensitively!)
    assert.equal(pushPlan.affectedCharacters, 2);
    assert.equal(pushPlan.totalLinksAdded, 3); // aria: t1 + Elf; bob: Sci-Fi

    const applied = applyStTagPushPlan(stTags, stTagMap, pushPlan);
    // Original inputs untouched
    assert.equal(stTags.length, 2);
    assert.deepEqual(stTagMap['aria.png'], ['t2']);
    // CuratedOnly (t2) preserved on aria.png!
    assert.equal(applied.tags.length, 4);
    assert.ok(applied.tag_map['aria.png'].includes('t2'));
    assert.ok(applied.tag_map['aria.png'].includes('t1'));
    assert.equal(applied.tag_map['aria.png'].length, 3);

    const pullPlan = computeStTagPullPlan(chars, stTags, stTagMap);
    assert.equal(pullPlan.length, 1);
    assert.equal(pullPlan[0].avatar, 'aria.png');
    assert.deepEqual(pullPlan[0].addedTags, ['CuratedOnly']);
    assert.deepEqual(pullPlan[0].mergedTags, ['fantasy', 'Elf', 'CuratedOnly']);

    const merged = getMergedCharacterTags(chars[0], stTags, stTagMap);
    assert.deepEqual(merged, ['fantasy', 'Elf', 'CuratedOnly']);
});

// ========================================
// 2. CARD FILE OPS (#65 Duplicate & #44 Update via File)
// ========================================

test('card-file-ops: parseLocalCardFile (V1 JSON, V2 JSON, PNG chara/ccv3, corrupt)', async () => {
    const { parseLocalCardFile, diffCardFields } = await import('../modules/card-file-ops.js');

    // V1 flat JSON
    const v1File = {
        name: 'v1.json',
        text: async () => JSON.stringify({ name: 'Knight', description: 'Brave', first_mes: 'Hail!' }),
    };
    const p1 = await parseLocalCardFile(v1File);
    assert.equal(p1.isPng, false);
    assert.equal(p1.cardData.name, 'Knight');
    assert.equal(p1.cardData.description, 'Brave');

    // V2 PNG with UTF-8 chara chunk
    const pngBuf = buildTestCardPng({
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: 'Sera — Elven Mage',
            description: 'Wise mage',
            tags: ['Elf', 'Magic'],
            alternate_greetings: ['Alt 1'],
            extensions: { depth_prompt: { prompt: 'Stay in character', depth: 3, role: 'system' } },
        },
    }, 'chara');
    const pngFile = {
        name: 'sera.png',
        arrayBuffer: async () => pngBuf.buffer.slice(pngBuf.byteOffset, pngBuf.byteOffset + pngBuf.byteLength),
    };
    const p2 = await parseLocalCardFile(pngFile);
    assert.equal(p2.isPng, true);
    assert.equal(p2.cardData.name, 'Sera — Elven Mage');
    assert.deepEqual(p2.cardData.tags, ['Elf', 'Magic']);
    assert.equal(p2.cardData.extensions.depth_prompt.prompt, 'Stay in character');

    // V3 PNG with ccv3 chunk
    const v3Buf = buildTestCardPng({
        spec: 'chara_card_v3',
        data: { name: 'V3 Bot', description: 'V3 Desc' },
    }, 'ccv3');
    const p3 = await parseLocalCardFile({
        name: 'v3.png',
        arrayBuffer: async () => v3Buf.buffer.slice(v3Buf.byteOffset, v3Buf.byteOffset + v3Buf.byteLength),
    });
    assert.equal(p3.cardData.name, 'V3 Bot');

    // Corrupt JSON rejected
    await assert.rejects(() => parseLocalCardFile({ name: 'bad.json', text: async () => '{bad json' }));

    // Diffing
    const existing = {
        name: 'Sera — Elven Mage',
        description: 'Old desc',
        tags: ['Elf'],
        data: {
            name: 'Sera — Elven Mage',
            description: 'Old desc',
            tags: ['Elf'],
            alternate_greetings: [],
            extensions: { depth_prompt: { prompt: '', depth: 4, role: 'system' } },
        },
    };
    const diffs = diffCardFields(existing, p2.cardData);
    const keys = diffs.map(d => d.key);
    assert.ok(keys.includes('description'));
    assert.ok(keys.includes('tags'));
    assert.ok(keys.includes('alternate_greetings'));
    assert.ok(keys.includes('depth_prompt'));
    assert.ok(!keys.includes('name'));
});

// ========================================
// 3. ONLINE LOREBOOKS NORMALIZER (Chub, Wyvern, CharaVault, Saucepan)
// ========================================

test('online-lorebooks: normalizes all 4 provider lorebook formats to ST World Info', async () => {
    const {
        sanitizeWorldBookName,
        normalizeLorebookToSillyTavern,
        hasOnlineLorebooks,
    } = await import('../modules/providers/online-lorebooks.js');

    assert.equal(hasOnlineLorebooks('chub'), true);
    assert.equal(hasOnlineLorebooks('wyvern'), true);
    assert.equal(hasOnlineLorebooks('charavault'), true);
    assert.equal(hasOnlineLorebooks('saucepan'), true);
    assert.equal(hasOnlineLorebooks('nonexistent'), false);
    assert.equal(sanitizeWorldBookName('My: Bad/Name*<>?'), 'My Bad Name');

    // CharaVault format ({ content: { entries: [...] } })
    const cvBook = normalizeLorebookToSillyTavern({
        name: 'Vault Lore',
        content: {
            scan_depth: 10,
            token_budget: 1000,
            entries: [
                { name: 'Dragon', keys: ['dragon', 'wyrm'], content: 'Fire-breathing lizard', enabled: true, insertion_order: 50 },
                { name: 'Muted', keys: ['secret'], content: 'Hidden', enabled: false },
            ],
        },
    }, { sourceProvider: 'charavault', sourceId: 42 });
    assert.equal(cvBook._entryCount, 2);
    assert.equal(cvBook.scan_depth, 10);
    assert.deepEqual(cvBook.entries['0'].key, ['dragon', 'wyrm']);
    assert.equal(cvBook.entries['0'].order, 50);
    assert.equal(cvBook.entries['0'].disable, false);
    assert.equal(cvBook.entries['1'].disable, true);
    assert.equal(cvBook.extensions.character_library_source.provider, 'charavault');

    // Saucepan format ({ chapters: [...] })
    const spBook = normalizeLorebookToSillyTavern({
        name: 'Ariral Species',
        short_description: 'Species guide',
        chapters: [
            { title: 'Biology', triggers: ['ariral', 'species'], content: 'Tall feline aliens.' },
        ],
    }, { sourceProvider: 'saucepan', sourceId: 'uuid-1' });
    assert.equal(spBook._entryCount, 1);
    assert.equal(spBook.entries['0'].comment, 'Biology');
    assert.deepEqual(spBook.entries['0'].key, ['ariral', 'species']);
    assert.equal(spBook.entries['0'].content, 'Tall feline aliens.');
});

// ========================================
// 4. PROVIDER UTILS & SITE NORMALIZERS
// ========================================

test('provider-utils: widened Cloudflare detection & proxyEncode', async () => {
    const { isCloudflareBlockPage, proxyEncode } = await import('../modules/providers/provider-utils.js');
    const longHead = '<head>' + 'x'.repeat(3500) + '</head><script src="/cdn-cgi/challenge-platform/h/b"></script>';
    assert.equal(isCloudflareBlockPage(longHead), true);
    assert.equal(isCloudflareBlockPage('<html><body>Normal character page</body></html>'), false);
    assert.ok(!proxyEncode('https://example.com/a(1).png').includes('('));
});

test('wyvern-api: convertWyvernLorebook merges ALL attached lorebooks', async () => {
    const { convertWyvernLorebook } = await import('../modules/providers/wyvern/wyvern-api.js');
    const merged = convertWyvernLorebook([
        { name: 'Book A', entries: [{ name: 'E1', keys: ['a'], content: 'one' }] },
        { name: 'Book B', entries: [{ name: 'E2', keys: ['b'], content: 'two' }] },
    ]);
    assert.equal(merged.name, 'Book A / Book B');
    assert.equal(merged.entries.length, 2);
    assert.equal(merged.entries[0].comment, 'E1');
    assert.equal(merged.entries[1].comment, 'E2');
});

test('spicychat-api: hit normalization and hidden-definition import gating', async () => {
    const { normalizeSpicyHit, parseSpicyDetail, isSpicyImportable } = await import('../modules/providers/spicychat/spicychat-api.js');
    const hit = normalizeSpicyHit({
        character_id: 'abc-123',
        name: 'Luna',
        title: 'Moon Mage',
        creator_username: 'alice',
        avatar_url: 'avatars/luna.png',
        tags: ['Fantasy', 'Mage'],
        is_nsfw: false,
        definition_visible: true,
        num_messages: 500,
    });
    assert.equal(hit.id, 'abc-123');
    assert.equal(hit.creator, 'alice');
    assert.equal(hit.avatar, 'https://cdn.nd-api.com/avatars/luna.png');

    const visible = parseSpicyDetail({
        character_id: 'abc-123',
        name: 'Luna',
        definition_visible: true,
        persona: 'Wise moon mage',
        greeting: 'Greetings traveler.',
    }, hit);
    assert.equal(isSpicyImportable(visible), true);

    const hidden = parseSpicyDetail({
        character_id: 'abc-123',
        name: 'Luna',
        definition_visible: false,
        persona: '',
        greeting: 'Greetings traveler.',
    }, hit);
    assert.equal(isSpicyImportable(hidden), false);
});

test('botbooru-api: shared rate-limit cooldown circuit breaker', async () => {
    const { notifyBotbooruRateLimit, getBotbooruCooldownRemainingMs } = await import('../modules/providers/botbooru/botbooru-api.js');
    notifyBotbooruRateLimit(5);
    const rem = getBotbooruCooldownRemainingMs();
    assert.ok(rem >= 3000 && rem <= 5500, `expected cooldown ~5000ms, got ${rem}`);
});

// ========================================
// 5. CL-HELPER ROUTES & VALIDATORS
// ========================================

test('cl-helper: initializes cleanly and validates JannyAI & Saucepan lorebook proxy routes', async () => {
    const mod = await import('../extras/cl-helper/index.js');
    const handlers = new Map();
    const mockRouter = {
        get: (p, fn) => handlers.set(`GET ${p}`, fn),
        post: (p, fn) => handlers.set(`POST ${p}`, fn),
        patch: (p, fn) => handlers.set(`PATCH ${p}`, fn),
        delete: (p, fn) => handlers.set(`DELETE ${p}`, fn),
        use: () => {},
        all: (p, fn) => handlers.set(`ALL ${p}`, fn),
    };
    await mod.init(mockRouter);

    try {
        assert.ok(handlers.has('POST /janny-browser-fetch'), 'missing /janny-browser-fetch');
        assert.ok(handlers.has('POST /saucepan-proxy/*'), 'missing /saucepan-proxy/*');
        assert.ok(handlers.has('GET /botbooru-proxy/*'), 'missing /botbooru-proxy/*');
        assert.ok(handlers.has('POST /janitorai-extract'), 'missing /janitorai-extract');

        // Verify /janny-browser-fetch rejects non-jannyai URLs (SSRF / allowlist guard)
        const jannyHandler = handlers.get('POST /janny-browser-fetch');
        let statusCode = 200;
        let jsonBody = null;
        await jannyHandler(
            { body: { url: 'https://evil.example.com/characters/test' } },
            { status(s) { statusCode = s; return this; }, json(b) { jsonBody = b; return this; } }
        );
        assert.equal(statusCode, 403);
        assert.ok(jsonBody?.error);

        // Verify /saucepan-proxy/* rejects disallowed paths
        const spHandler = handlers.get('POST /saucepan-proxy/*');
        statusCode = 200;
        jsonBody = null;
        await spHandler(
            { method: 'POST', params: { 0: 'api/v1/admin/delete-all' }, url: '/saucepan-proxy/api/v1/admin/delete-all', body: {} },
            { status(s) { statusCode = s; return this; }, json(b) { jsonBody = b; return this; } }
        );
        assert.equal(statusCode, 403);
    } finally {
        if (typeof mod.exit === 'function') await mod.exit();
    }
});

// ========================================
// 6. STATIC REPO INTEGRITY (JSON, Classic Script, CSS, ESM Exports)
// ========================================

test('repo integrity: JSON valid, app/library.js classic script valid, CSS balanced, zero missing ESM exports', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'manifest.json'), 'utf8'));
    assert.ok(manifest.version);
    assert.ok(manifest.homePage?.includes('domainus/SillyTavern-CharacterLibrary'));

    const helperPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'extras/cl-helper/package.json'), 'utf8'));
    assert.ok(helperPkg.version);

    // app/library.js must parse as a classic browser <script>
    new vm.Script(fs.readFileSync(path.join(ROOT, 'app/library.js'), 'utf8'), { filename: 'app/library.js' });

    function walk(dir, out = []) {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
            if (ent.name === '.git' || ent.name === 'vendor' || ent.name === 'node_modules') continue;
            const p = path.join(dir, ent.name);
            if (ent.isDirectory()) walk(p, out);
            else out.push(p);
        }
        return out;
    }
    const allFiles = walk(ROOT);

    // CSS brace balance
    for (const f of allFiles.filter(x => x.endsWith('.css'))) {
        const txt = fs.readFileSync(f, 'utf8')
            .replace(/\/\*[\s\S]*?\*\//g, '')
            .replace(/(["'])(?:\\.|(?!\1).)*\1/g, '');
        let depth = 0;
        for (const ch of txt) {
            if (ch === '{') depth++;
            else if (ch === '}') depth--;
            assert.ok(depth >= 0, `Negative CSS brace depth in ${path.relative(ROOT, f)}`);
        }
        assert.equal(depth, 0, `Unbalanced CSS braces in ${path.relative(ROOT, f)}`);
    }

    // ESM named import/export resolution
    const exportCache = new Map();
    function getExports(filePath) {
        if (exportCache.has(filePath)) return exportCache.get(filePath);
        const src = fs.readFileSync(filePath, 'utf8');
        const names = new Set();
        for (const m of src.matchAll(/\bexport\s+(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z0-9_$]+)/g)) {
            names.add(m[1]);
        }
        for (const m of src.matchAll(/\bexport\s*\{([^}]+)\}(?:\s*from\s*['"]([^'"]+)['"])?/g)) {
            for (const part of m[1].split(',')) {
                const cleaned = part.trim();
                if (!cleaned) continue;
                const asMatch = cleaned.match(/\bas\s+([A-Za-z0-9_$]+)$/);
                names.add(asMatch ? asMatch[1] : cleaned.split(/\s+/)[0]);
            }
        }
        for (const m of src.matchAll(/\bexport\s+\*\s+from\s*['"]([^'"]+)['"]/g)) {
            const target = path.resolve(path.dirname(filePath), m[1]);
            if (fs.existsSync(target)) {
                for (const n of getExports(target)) names.add(n);
            }
        }
        exportCache.set(filePath, names);
        return names;
    }

    for (const f of allFiles.filter(x => x.endsWith('.js') && !x.includes('cl-janitor-bridge') && !x.includes('extras/'))) {
        const src = fs.readFileSync(f, 'utf8');
        for (const m of src.matchAll(/\bimport\s+\{([^}]+)\}\s+from\s*['"](\.[^'"]+)['"]/g)) {
            const target = path.resolve(path.dirname(f), m[2]);
            assert.ok(fs.existsSync(target), `Missing import target ${m[2]} from ${path.relative(ROOT, f)}`);
            const exports = getExports(target);
            for (const part of m[1].split(',')) {
                const cleaned = part.replace(/\/\/.*$/gm, '').trim();
                if (!cleaned) continue;
                const orig = cleaned.split(/\s+as\s+/)[0].trim();
                assert.ok(exports.has(orig), `Missing named export "${orig}" imported by ${path.relative(ROOT, f)} from ${path.relative(ROOT, target)}`);
            }
        }
    }
});
