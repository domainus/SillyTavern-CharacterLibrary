// Automated Regression Test Suite for SillyTavern-CharacterLibrary
// Run with: node --test tests/regression.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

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
// 5b. V7.5.0 POWER TOOLS (Multi-Search, Lorebook Diff, Smart Collections, Duplicate Cleaner, Card Hygiene, CT SvelteKit)
// ========================================

test('multi-search: mergeMultiSearchResults sorts and dedupes cross-site cards with alsoOn', async () => {
    const { normalizeSearchKey, mergeMultiSearchResults, MULTI_SEARCH_ADAPTERS } = await import('../modules/providers/multi-search.js');
    assert.ok(Object.keys(MULTI_SEARCH_ADAPTERS).length >= 10);
    assert.equal(normalizeSearchKey('Séra — Mage!', '@Alice'), 'sera mage::alice');

    const merged = mergeMultiSearchResults([
        {
            providerId: 'chub',
            providerName: 'ChubAI',
            items: [
                { id: '1', name: 'Aria', creator: 'Alice', likes: 500, downloads: 1000, url: 'https://chub.ai/characters/alice/aria' },
                { id: '2', name: 'Zed', creator: 'Bob', likes: 50, downloads: 10, url: 'https://chub.ai/characters/bob/zed' },
            ],
        },
        {
            providerId: 'wyvern',
            providerName: 'Wyvern',
            items: [
                { id: 'w1', name: 'Aria', creator: 'Alice', likes: 120, downloads: 80, url: 'https://app.wyvern.chat/characters/w1' },
            ],
        },
    ], { sort: 'popular', dedupe: true });

    assert.equal(merged.length, 2);
    assert.equal(merged[0].name, 'Aria');
    assert.equal(merged[0].providerId, 'chub');
    assert.equal(merged[0].alsoOn.length, 1);
    assert.equal(merged[0].alsoOn[0].providerId, 'wyvern');
});

test('online-lorebooks: diffLorebookEntries detects added, modified, removed, unchanged', async () => {
    const { diffLorebookEntries } = await import('../modules/providers/online-lorebooks.js');
    const localWorld = {
        entries: {
            '0': { uid: 0, comment: 'Dragon', key: ['dragon'], content: 'Old lore' },
            '1': { uid: 1, comment: 'Tavern', key: ['tavern'], content: 'Same lore' },
            '2': { uid: 2, comment: 'LocalCustom', key: ['custom'], content: 'User note' },
        },
    };
    const remoteWorld = {
        entries: {
            '0': { uid: 0, comment: 'Dragon', key: ['dragon', 'wyrm'], content: 'Updated lore' },
            '1': { uid: 1, comment: 'Tavern', key: ['tavern'], content: 'Same lore' },
            '2': { uid: 2, comment: 'NewCity', key: ['city'], content: 'Brand new' },
        },
    };
    const diff = diffLorebookEntries(localWorld, remoteWorld);
    assert.equal(diff.hasChanges, true);
    assert.equal(diff.added.length, 1);
    assert.equal(diff.added[0].comment, 'NewCity');
    assert.equal(diff.modified.length, 1);
    assert.equal(diff.modified[0].remote.comment, 'Dragon');
    assert.equal(diff.removed.length, 1);
    assert.equal(diff.removed[0].comment, 'LocalCustom');
    assert.equal(diff.unchangedCount, 1);
});

test('smart-collections: built-in rules, custom collections, chat stats & sorting', async () => {
    const {
        BUILT_IN_COLLECTIONS,
        evaluateCollection,
        formatChatStatsBadge,
        sortCharactersByChatActivity,
    } = await import('../modules/smart-collections.js');

    assert.ok(BUILT_IN_COLLECTIONS.length >= 6);
    const now = Date.parse('2026-12-15T12:00:00Z');
    const chatStatsMap = new Map([
        ['a.png', { chatCount: 3, messageCount: 142, lastChatAt: now - 2 * 86400_000 }],
        ['b.png', { chatCount: 0, messageCount: 0, lastChatAt: 0 }],
    ]);
    const chars = [
        { avatar: 'a.png', name: 'Alpha', description: 'Long enough description text here', first_mes: 'Hi', tags: ['Elf'], data: { extensions: { world: 'MyWorld' } } },
        { avatar: 'b.png', name: 'Beta', description: '', first_mes: '', tags: [] },
    ];

    const never = evaluateCollection(chars, { rule: 'never_chatted' }, { chatStatsMap, nowMs: now });
    assert.deepEqual(never.map(c => c.avatar), ['b.png']);

    const withLb = evaluateCollection(chars, { rule: 'has_lorebook' }, { chatStatsMap, nowMs: now });
    assert.deepEqual(withLb.map(c => c.avatar), ['a.png']);

    const cleanup = evaluateCollection(chars, { rule: 'needs_cleanup' }, { chatStatsMap, nowMs: now });
    assert.deepEqual(cleanup.map(c => c.avatar), ['b.png']);

    const badge = formatChatStatsBadge(chatStatsMap.get('a.png'), now);
    assert.ok(badge.includes('3 chats') && badge.includes('142 msgs'));
    assert.equal(formatChatStatsBadge(chatStatsMap.get('b.png'), now), '');

    const sorted = sortCharactersByChatActivity(chars, chatStatsMap, 'most_messages');
    assert.equal(sorted[0].avatar, 'a.png');
});

test('duplicate-cleaner: groups exact/link/description duplicates and plans non-destructive merge', async () => {
    const { findLocalDuplicateGroups, computeDuplicateMergePlan } = await import('../modules/duplicate-cleaner.js');
    const chars = [
        { avatar: 'a1.png', name: 'Lyra', creator: 'Nyx', description: 'A celestial oracle', first_mes: 'Hello', tags: ['Fantasy'], data: { alternate_greetings: ['Alt 1'] } },
        { avatar: 'a2.png', name: 'Lyra', creator: 'nyx', description: 'A celestial oracle', personality: 'Calm', first_mes: 'Hello', tags: ['fantasy', 'Oracle'], data: { alternate_greetings: ['Alt 1', 'Alt 2'] } },
        { avatar: 'b1.png', name: 'UniqueBot', creator: 'Someone', description: 'Totally different character', first_mes: 'Yo', tags: ['Sci-Fi'] },
    ];
    const groups = findLocalDuplicateGroups(chars);
    assert.equal(groups.length, 1);
    assert.equal(groups[0].members.length, 2);
    assert.ok(groups[0].confidence >= 90);

    const plan = computeDuplicateMergePlan(chars[0], chars[1]);
    assert.equal(plan.hasChanges, true);
    assert.deepEqual(plan.addedTags, ['Oracle']);
    assert.ok(plan.filledFields.includes('personality'));
    assert.deepEqual(plan.addedGreetings, ['Alt 2']);
});

test('card-hygiene: token breakdown, linter rules, and valid PKZIP generation', async () => {
    const {
        estimateTokens,
        computeCardTokenBreakdown,
        lintCharacterCard,
        createZipBytes,
    } = await import('../modules/card-hygiene.js');

    assert.ok(estimateTokens('Hello world this is a test') > 0);
    const card = {
        name: 'BrokenBot',
        description: 'Hi {char}, [insert backstory here]',
        personality: '',
        first_mes: '',
        tags: ['RPG', 'rpg'],
        data: {
            description: 'Hi {char}, [insert backstory here]',
            first_mes: '',
            tags: ['RPG', 'rpg'],
            character_book: { entries: [{ content: 'World lore entry content here' }] },
        },
    };
    const breakdown = computeCardTokenBreakdown(card);
    assert.ok(breakdown.permanent.total > 0);
    assert.equal(breakdown.lorebook.entryCount, 1);
    assert.ok(breakdown.grandTotal >= breakdown.permanent.total + breakdown.lorebook.tokens);

    const issues = lintCharacterCard(card, { avatarBytes: 3 * 1024 * 1024 });
    const codes = new Set(issues.map(i => i.code));
    assert.ok(codes.has('malformed_macro'));
    assert.ok(codes.has('missing_greeting'));
    assert.ok(codes.has('placeholder_text'));
    assert.ok(codes.has('oversized_avatar'));
    assert.ok(codes.has('duplicate_tags'));

    const zip = createZipBytes([
        { name: 'manifest.json', data: '{"ok":true}' },
        { name: 'cards/test.txt', data: new Uint8Array([1, 2, 3, 4]) },
    ]);
    assert.equal(zip[0], 0x50); // 'P'
    assert.equal(zip[1], 0x4b); // 'K'
    assert.equal(zip[2], 0x03);
    assert.equal(zip[3], 0x04);
});

test('chartavern-api: decodes SvelteKit devalue __data.json search envelope', async () => {
    const { decodeCtSvelteKitSearch } = await import('../modules/providers/chartavern/chartavern-api.js');
    const mockEnvelope = {
        type: 'data',
        nodes: [
            { type: 'data', data: [{ user: 1 }, null] },
            {
                type: 'data',
                data: [
                    { searchResults: 1 },
                    { hits: 2, totalHits: 3, totalPages: 4, page: 4 },
                    [5],
                    42,
                    1,
                    { path: 6, name: 7, isNSFW: 8 },
                    'author/hero',
                    'Hero',
                    false,
                ],
            },
        ],
    };
    const decoded = decodeCtSvelteKitSearch(mockEnvelope);
    assert.equal(decoded.totalHits, 42);
    assert.equal(decoded.hits.length, 1);
    assert.equal(decoded.hits[0].path, 'author/hero');
    assert.equal(decoded.hits[0].name, 'Hero');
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

// ---------------------------------------------------------------------------
// v7.6.0: Background download queue, BotBooru lorebooks, icons & CharaVault proxy
// ---------------------------------------------------------------------------

test('BackgroundImportQueue dedupes, paces, retries, cancels, and clears finished jobs', async () => {
    const { BackgroundImportQueue } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/background-import-queue.js')).href
    );

    const sleeps = [];
    const executed = [];
    let attempt = 0;

    const queue = new BackgroundImportQueue({
        delayFor: (pid) => (pid === 'botbooru' ? 50 : 10),
        sleep: async (ms) => { sleeps.push(ms); },
        maxRetries: 0,
    });

    const r1 = queue.enqueue({
        id: '101',
        name: 'Card One',
        providerId: 'chub',
        providerName: 'ChubAI',
        kind: 'card',
        run: async () => {
            executed.push('101');
            return { ok: true };
        },
    });
    assert.equal(r1.queued, true);

    // Duplicate while active is rejected
    const dup = queue.enqueue({
        id: '101',
        name: 'Card One',
        providerId: 'chub',
        providerName: 'ChubAI',
        kind: 'card',
        run: async () => ({ ok: true }),
    });
    assert.equal(dup.queued, false);
    assert.equal(dup.duplicate, true);

    // Job that fails first time then succeeds on retry
    const r2 = queue.enqueue({
        id: '202',
        name: 'Flaky Card',
        providerId: 'chub',
        providerName: 'ChubAI',
        kind: 'card',
        run: async () => {
            attempt++;
            if (attempt === 1) return { ok: false, error: 'temporary error' };
            executed.push('202');
            return { ok: true };
        },
    });
    assert.equal(r2.queued, true);

    // Job we cancel before it starts
    const r3 = queue.enqueue({
        id: '303',
        name: 'Cancelled Card',
        providerId: 'botbooru',
        providerName: 'Botbooru',
        kind: 'card',
        run: async () => {
            executed.push('303');
            return { ok: true };
        },
    });
    assert.equal(queue.cancelItem(r3.item.uid), true);

    // Wait for pump to finish
    for (let i = 0; i < 30 && queue.getSnapshot().active > 0; i++) {
        await new Promise(r => setTimeout(r, 10));
    }

    let snap = queue.getSnapshot();
    assert.equal(snap.done, 1);
    assert.equal(snap.failed, 1);
    assert.equal(snap.cancelled, 1);
    assert.deepEqual(executed, ['101']);

    // Retry failed job
    assert.equal(queue.retryItem(r2.item.uid), true);
    for (let i = 0; i < 30 && queue.getSnapshot().active > 0; i++) {
        await new Promise(r => setTimeout(r, 10));
    }
    snap = queue.getSnapshot();
    assert.equal(snap.done, 2);
    assert.equal(snap.failed, 0);
    assert.deepEqual(executed, ['101', '202']);

    queue.clearFinished();
    assert.equal(queue.getSnapshot().total, 0);
});

test('Online Lorebooks includes all 5 providers including BotBooru', async () => {
    const { hasOnlineLorebooks, LOREBOOK_ADAPTERS } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/online-lorebooks.js')).href
    );
    for (const pid of ['chub', 'wyvern', 'botbooru', 'charavault', 'saucepan']) {
        assert.equal(hasOnlineLorebooks(pid), true, `Expected lorebooks adapter for ${pid}`);
        assert.equal(typeof LOREBOOK_ADAPTERS[pid].search, 'function');
        assert.equal(typeof LOREBOOK_ADAPTERS[pid].fetchDetail, 'function');
    }
});

test('SpicyChat and CharaVault providers use inline SVG data URI icons', () => {
    const spicySrc = fs.readFileSync(path.join(ROOT, 'modules/providers/spicychat/spicychat-provider.js'), 'utf8');
    const cvSrc = fs.readFileSync(path.join(ROOT, 'modules/providers/charavault/charavault-provider.js'), 'utf8');
    assert.match(spicySrc, /data:image\/svg\+xml/);
    assert.match(cvSrc, /data:image\/svg\+xml/);
    assert.doesNotMatch(spicySrc, /spicychat\.ai\/favicon\.ico/);
});

test('cl-helper exposes charavault-proxy and botbooru lorebooks allowlist', () => {
    const helperSrc = fs.readFileSync(path.join(ROOT, 'extras/cl-helper/index.js'), 'utf8');
    assert.match(helperSrc, /router\.get\(['"]\/charavault-proxy\/\*['"]/);
    assert.match(helperSrc, /api\\\/lorebooks/);
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'extras/cl-helper/package.json'), 'utf8'));
    assert.match(pkg.version, /^1\.(1[3-9]|[2-9]\d)\.\d+$/);
});

// ---------------------------------------------------------------------------
// v7.7.0: Multi-site lorebook search, queue auto-retry/persistence,
//         companion lorebooks, and proactive setup prompts
// ---------------------------------------------------------------------------

test('mergeMultiLorebookResults merges, sorts, and dedupes lorebooks across all 5 sites', async () => {
    const { mergeMultiLorebookResults } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/online-lorebooks.js')).href
    );

    const groups = [
        {
            providerId: 'chub',
            providerName: 'ChubAI',
            items: [
                { id: 1, name: 'Eldoria Atlas', stars: 120, entryCount: 45, tokenCount: 8200, url: 'https://chub.ai/lorebooks/1' },
                { id: 2, name: 'Cyberpunk Neon', stars: 50, entryCount: 12, tokenCount: 2000, url: 'https://chub.ai/lorebooks/2' },
            ],
        },
        {
            providerId: 'botbooru',
            providerName: 'Botbooru',
            items: [
                { id: 9, name: 'Eldoria Atlas!', stars: 40, entryCount: 80, tokenCount: 14000, url: 'https://botbooru.com/lorebook/9' },
                { id: 10, name: 'Arcane Academy', stars: 300, entryCount: 30, tokenCount: 5000, url: 'https://botbooru.com/lorebook/10' },
            ],
        },
    ];

    const deduped = mergeMultiLorebookResults(groups, { sort: 'stars', dedupe: true });
    assert.equal(deduped.length, 3);
    assert.equal(deduped[0].name, 'Arcane Academy');
    const eldoria = deduped.find(x => x.name.startsWith('Eldoria Atlas'));
    assert.ok(eldoria);
    assert.equal(eldoria.alsoOn.length, 1);

    const byEntries = mergeMultiLorebookResults(groups, { sort: 'entries', dedupe: false });
    assert.equal(byEntries.length, 4);
    assert.equal(byEntries[0].entryCount, 80);
});

test('BackgroundImportQueue auto-retries transient errors with backoff and persists across reloads', async () => {
    const { BackgroundImportQueue, isTransientDownloadError } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/background-import-queue.js')).href
    );

    assert.equal(isTransientDownloadError(new Error('HTTP 429 Too Many Requests')), true);
    assert.equal(isTransientDownloadError(new Error('Failed to fetch')), true);
    assert.equal(isTransientDownloadError(new Error('Character not found (404)')), false);

    // In-memory localStorage mock
    const mem = new Map();
    const mockStorage = {
        getItem: (k) => (mem.has(k) ? mem.get(k) : null),
        setItem: (k, v) => mem.set(k, String(v)),
        removeItem: (k) => mem.delete(k),
    };

    const backoffSleeps = [];
    let transientAttempts = 0;

    const q1 = new BackgroundImportQueue({
        delayFor: () => 0,
        baseBackoffMs: 100,
        maxBackoffMs: 1000,
        maxRetries: 2,
        sleep: async (ms) => { backoffSleeps.push(ms); },
        storage: mockStorage,
    });

    q1.enqueue({
        id: 't1',
        name: 'Rate-Limited Card',
        providerId: 'botbooru',
        providerName: 'Botbooru',
        kind: 'card',
        descriptor: { providerId: 'botbooru', card: { key: 't1', name: 'Rate-Limited Card' } },
        run: async () => {
            transientAttempts++;
            if (transientAttempts < 3) return { ok: false, error: 'HTTP 429 rate limit' };
            return { ok: true };
        },
    });

    // Non-transient error fails immediately and stays persisted for retry after reload
    q1.enqueue({
        id: 'f1',
        name: 'Broken Card',
        providerId: 'chub',
        providerName: 'ChubAI',
        kind: 'card',
        descriptor: { providerId: 'chub', card: { key: 'f1', name: 'Broken Card' } },
        run: async () => ({ ok: false, error: '404 Not Found' }),
    });

    for (let i = 0; i < 40 && q1.getSnapshot().active > 0; i++) {
        await new Promise(r => setTimeout(r, 10));
    }

    assert.equal(transientAttempts, 3);
    assert.deepEqual(backoffSleeps, [100, 200]);
    assert.equal(q1.getSnapshot().done, 1);
    assert.equal(q1.getSnapshot().failed, 1);

    // Simulate reload: fresh queue restores persisted failed job and retries it via registered runner
    const ranRestored = [];
    const q2 = new BackgroundImportQueue({
        delayFor: () => 0,
        sleep: async () => {},
        storage: mockStorage,
    });
    q2.registerRunner('card', async (desc) => {
        ranRestored.push(desc.card.key);
        return { ok: true };
    });
    const restored = q2.restoreFromStorage();
    assert.equal(restored.restored, 1);
    assert.equal(restored.failed, 1);
    assert.equal(q2.retryAllFailed(), 1);
    for (let i = 0; i < 30 && q2.getSnapshot().active > 0; i++) {
        await new Promise(r => setTimeout(r, 10));
    }
    assert.deepEqual(ranRestored, ['f1']);
    assert.equal(q2.getSnapshot().done, 1);
});

test('Companion lorebooks support & proactive provider setup prompts', async () => {
    const { supportsCompanionLorebooks } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/online-lorebooks.js')).href
    );
    const { getProviderSetupPrompt } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/provider-registry.js')).href
    );

    assert.equal(supportsCompanionLorebooks('chub'), true);
    assert.equal(supportsCompanionLorebooks('wyvern'), true);
    assert.equal(supportsCompanionLorebooks('charavault'), true);
    assert.equal(supportsCompanionLorebooks('saucepan'), true);
    assert.equal(supportsCompanionLorebooks('jannyai'), false);

    // Saucepan without token prompts for sign-in; with token + helper returns null
    const spPrompt = getProviderSetupPrompt('saucepan', { getSetting: () => '', helperAvailable: true });
    assert.equal(spPrompt?.settingsSectionId, 'settingsSaucepanSection');
    assert.equal(spPrompt?.secondaryAction?.mode, 'lorebooks');
    assert.equal(getProviderSetupPrompt('saucepan', { getSetting: (k) => (k === 'saucepanToken' ? 'tok' : ''), helperAvailable: true }), null);

    // JanitorAI without bridge/token/email/helper prompts for setup; with bridge returns null
    const jaiPrompt = getProviderSetupPrompt('janitorai', { getSetting: () => '', helperAvailable: false, janitorBridge: false });
    assert.equal(jaiPrompt?.settingsSectionId, 'settingsJanitoraiSection');
    assert.equal(getProviderSetupPrompt('janitorai', { getSetting: () => '', helperAvailable: false, janitorBridge: true }), null);

    // DataCat without cl-helper prompts for cl-helper
    const dcPrompt = getProviderSetupPrompt('datacat', { getSetting: () => '', helperAvailable: false });
    assert.equal(dcPrompt?.settingsSectionId, 'settingsDatacatSection');
    assert.equal(getProviderSetupPrompt('datacat', { getSetting: () => '', helperAvailable: true }), null);
});

// ---------------------------------------------------------------------------
// v7.8.0: Anti-Slop / Low-Quality Bot Filter
// ---------------------------------------------------------------------------

test('Anti-Slop assessCardQuality flags low-effort slop and rewards well-crafted cards', async () => {
    const { assessCardQuality, parseCompactStat } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/anti-slop-filter.js')).href
    );

    assert.equal(parseCompactStat('1.5K'), 1500);
    assert.equal(parseCompactStat('420 tokens'), 420);

    // Clear slop: placeholder title + ultra-low tokens + lazy tagline
    const slop = assessCardQuality({
        name: 'test bot 1',
        description: 'idk just chat',
        tags: ['test'],
        tokens: 80,
    }, { strictness: 'balanced' });
    assert.equal(slop.isSlop, true);
    assert.ok(slop.score < 35);
    assert.ok(slop.reasons.length >= 3);

    // Classic AI-slop phrasing + low tokens
    const aiSlop = assessCardQuality({
        name: 'DARK MAFIA BOSS!!! 🔥🔥🔥🔥',
        description: 'Made with ChatGPT. He smirks darkly and sends shivers down your spine.',
        tags: ['male'],
        tokens: 180,
    }, { strictness: 'balanced' });
    assert.equal(aiSlop.isSlop, true);

    // Rich, well-written card should score high and never be flagged
    const quality = assessCardQuality({
        name: 'Lyra, Archivist of the Sunken Library',
        description: 'An obsessive historian mapping forgotten underwater ruins who hires you as a diver to recover a pre-cataclysm codex.',
        tags: ['fantasy', 'adventure', 'slowburn', 'oc'],
        tokens: 1850,
        rating: 4.8,
        ratingCount: 42,
        downloads: 1200,
        hasLorebook: true,
        hasAltGreetings: true,
    }, { strictness: 'strict' });
    assert.equal(quality.isSlop, false);
    assert.equal(quality.grade, 'high');
    assert.ok(quality.score >= 85);

    // Cards already in library are always exempt
    const owned = assessCardQuality({ name: 'test', tokens: 10, inLibrary: true }, { strictness: 'strict' });
    assert.equal(owned.isSlop, false);
    assert.equal(owned.exempt, true);

    // Custom blocklist flags matching cards immediately
    const blocked = assessCardQuality({
        name: 'Nice Character',
        description: 'A detailed mafia story spanning many decades of intrigue and diplomacy across coastal cities.',
        tags: ['drama'],
        tokens: 1200,
    }, { strictness: 'relaxed', customBlocklist: 'mafia, shitpost' });
    assert.equal(blocked.isSlop, true);
    assert.ok(blocked.reasons.some(r => r.includes('mafia')));
});

// ---------------------------------------------------------------------------
// v8.0.0: RisuRealm, AICharacterCards, Tag Normalizer, .charx V3,
//         JanitorAI Bridge mode, Deep Quality + Creator Blocklist,
//         Followed Creators Feed & Update Dashboard
// ---------------------------------------------------------------------------

test('RisuRealm SvelteKit decoder and AICharacterCards normalizer + 6th lorebook catalog', async () => {
    const { decodeRisuSvelteKit, normalizeRisuHit } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/risurealm/risurealm-api.js')).href
    );
    const { normalizeAiccCard } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/aicharactercards/aicc-api.js')).href
    );
    const { hasOnlineLorebooks } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/online-lorebooks.js')).href
    );

    const decoded = decodeRisuSvelteKit({
        type: 'data',
        nodes: [null, { type: 'data', data: [{ cards: 1 }, [2], { id: 3, name: 4, img: 5, download: 6 }, 'uuid-1', 'Knight', 'hash123', '420'] }],
    });
    assert.equal(decoded.cards.length, 1);
    const normRisu = normalizeRisuHit(decoded.cards[0]);
    assert.equal(normRisu.id, 'uuid-1');
    assert.equal(normRisu.downloads, 420);
    assert.match(normRisu.avatarUrl, /sv\.risuai\.xyz\/resource\/hash123/);

    const normAicc = normalizeAiccCard({
        id: 5218,
        title: 'Heroine',
        author: 'Maker',
        imageUrl: '/uploads/card.webp',
        tags: [{ id: 1, name: 'Fantasy' }],
        downloadCount: 99,
        tokenCount: 1400,
        isNsfw: false,
    });
    assert.equal(normAicc.id, '5218');
    assert.equal(normAicc.name, 'Heroine');
    assert.equal(normAicc.avatarUrl, 'https://api.aicharactercards.com/uploads/card.webp');
    assert.deepEqual(normAicc.tags, ['Fantasy']);
    assert.equal(hasOnlineLorebooks('aicharactercards'), true);
});

test('Tag Auto-Normalizer cleans, aliases, strips noise, and deduplicates tags', async () => {
    const { normalizeImportedTags } = await import(
        pathToFileURL(path.join(ROOT, 'modules/tag-normalizer.js')).href
    );
    const out = normalizeImportedTags(
        ['#malepov', 'Male-POV', 'scifi', 'Character Archive', 'English', 'nsfw', 'slowburn', 'mycustom'],
        {
            enabled: true,
            trimAndDedupe: true,
            normalizeCase: true,
            applyDefaultAliases: true,
            stripNoiseTags: true,
            customAliases: 'mycustom => Custom Hero',
            customStripTags: '',
        },
    );
    assert.deepEqual(out, ['MalePOV', 'Sci-Fi', 'NSFW', 'Slow Burn', 'Custom Hero']);
});

test('CHARX V3 ZIP roundtrip creates and parses card.json, avatar, and assets', async () => {
    const { createCharxZip, parseCharxBuffer, isZipBuffer } = await import(
        pathToFileURL(path.join(ROOT, 'modules/charx-parser.js')).href
    );
    const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const cardV3 = {
        spec: 'chara_card_v3',
        spec_version: '3.0',
        data: {
            name: 'V3 Explorer',
            description: 'A detailed V3 character.',
            first_mes: 'Hello {{user}}!',
            tags: ['Sci-Fi'],
            assets: [{ type: 'icon', uri: 'embeded://assets/icon/main.png', name: 'main', ext: 'png' }],
            character_book: { name: 'Ship Lore', entries: [{ keys: ['ship'], content: 'Starship hull details.' }] },
        },
    };
    const zipBytes = createCharxZip(cardV3, fakePng, [
        { path: 'assets/emotion/happy.png', bytes: fakePng },
    ]);
    assert.equal(isZipBuffer(zipBytes), true);
    const parsed = await parseCharxBuffer(zipBytes);
    assert.equal(parsed.spec, 'chara_card_v3');
    assert.equal(parsed.card.data.name, 'V3 Explorer');
    assert.equal(parsed.avatarBytes.length, fakePng.length);
    assert.ok(parsed.lorebook);
    assert.ok(parsed.assets.some(a => a.path === 'assets/emotion/happy.png'));
});

test('Deep Card Quality, Creator Blocklist, Followed Feed merge, and Update Dashboard summary', async () => {
    const { assessCardQuality, assessCardDeepQuality } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/anti-slop-filter.js')).href
    );
    const { mergeFollowedFeedItems } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/followed-feed.js')).href
    );
    const { summarizeUpdateSweep } = await import(
        pathToFileURL(path.join(ROOT, 'modules/update-dashboard.js')).href
    );

    const blockedCreatorRes = assessCardQuality(
        { name: 'Great Card', creator: 'SpamAuthor', tokens: 1200, description: 'Long detailed story description spanning multiple lines.' },
        { blockedCreators: 'spamauthor' },
    );
    assert.equal(blockedCreatorRes.isSlop, true);
    assert.ok(blockedCreatorRes.reasons.some(r => r.includes('Blocked creator')));

    const badDeep = assessCardDeepQuality({
        description: 'short',
        first_mes: 'hi',
    });
    assert.ok(badDeep.issues.length >= 2);
    assert.ok(badDeep.score < 50);

    const goodDeep = assessCardDeepQuality({
        description: '{{char}} is a veteran navigator who charted the eastern archipelago alongside {{user}} after the monsoon treaty collapsed, keeping meticulous logs of tides, reefs, and harbor politics.',
        first_mes: '*{{char}} taps the brass compass against the chart table as rain rattles the cabin glass.* "If {{user}} still wants passage before dawn, we leave before the harbor master wakes."',
        alternate_greetings: ['Alt greeting 1'],
        character_book: { entries: [{ keys: ['reef'], content: 'details' }] },
    });
    assert.ok(goodDeep.score >= 75);

    const feed = mergeFollowedFeedItems([
        { providerId: 'chub', items: [{ id: 'a', name: 'Older', createdAt: '2026-01-01T00:00:00Z' }] },
        { providerId: 'wyvern', items: [{ id: 'b', name: 'Newer', createdAt: '2026-06-01T00:00:00Z' }] },
    ]);
    assert.equal(feed[0].id, 'b');

    const summary = summarizeUpdateSweep(
        [{ hasUpdates: true }, { hasUpdates: false }, { error: 'timeout' }],
        [{ hasUpdates: true }],
    );
    assert.equal(summary.totalChecked, 4);
    assert.equal(summary.cardsWithUpdates, 1);
    assert.equal(summary.lorebooksWithUpdates, 1);
    assert.equal(summary.errors, 1);
});

// ---------------------------------------------------------------------------
// v8.1.0: Command Palette filtering & Site Rail / Card Hover Bar contracts
// ---------------------------------------------------------------------------

test('Command Palette filterPaletteCommands ranks prefix, substring, and keyword matches', async () => {
    const { filterPaletteCommands } = await import(
        pathToFileURL(path.join(ROOT, 'modules/command-palette.js')).href
    );
    const sample = [
        { id: '1', label: 'Search All 13 Sites', category: 'Online', keywords: 'multi unified' },
        { id: '2', label: 'Switch Provider → RisuRealm', category: 'Provider', keywords: 'risurealm' },
        { id: '3', label: 'Tag Auto-Normalizer Rules', category: 'Tool', keywords: 'clean tags alias' },
    ];
    assert.equal(filterPaletteCommands(sample, '').length, 3);
    const r1 = filterPaletteCommands(sample, 'risu');
    assert.equal(r1.length, 1);
    assert.equal(r1[0].id, '2');
    const r2 = filterPaletteCommands(sample, 'clean alias');
    assert.equal(r2.length, 1);
    assert.equal(r2[0].id, '3');
    assert.equal(filterPaletteCommands(sample, 'nonexistentxyz').length, 0);
});

// ---------------------------------------------------------------------------
// v8.2.0: 100x Faster Library Loading (zero-pixel PNG scanner, slim index, IndexedDB cache)
// ---------------------------------------------------------------------------

test('cl-helper extractPngCardJsonFast skips IDAT pixels & buildSlimCharacterIndex caches with ETag', async () => {
    const os = await import('node:os');
    const { extractPngCardJsonFast, buildSlimCharacterIndex, init } = await import(
        pathToFileURL(path.join(ROOT, 'extras/cl-helper/index.js')).href
    );
    const { isSlimSnapshotUsable } = await import(
        pathToFileURL(path.join(ROOT, 'modules/library-cache.js')).href
    );

    assert.equal(isSlimSnapshotUsable(null), false);
    assert.equal(isSlimSnapshotUsable({ version: 1, characters: [{ avatar: 'a.png' }] }), true);

    // Build a synthetic PNG containing a 1 MB IDAT pixel chunk + tEXt chara + tEXt ccv3
    function makeChunk(type, dataBuf) {
        const out = Buffer.allocUnsafe(12 + dataBuf.length);
        out.writeUInt32BE(dataBuf.length, 0);
        out.write(type, 4, 4, 'ascii');
        dataBuf.copy(out, 8);
        out.writeUInt32BE(0, 8 + dataBuf.length); // dummy CRC
        return out;
    }
    function makeCardPng(v2Obj, v3Obj = null, idatBytes = 1024 * 1024) {
        const sig = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]);
        const ihdr = makeChunk('IHDR', Buffer.alloc(13));
        const idat = makeChunk('IDAT', Buffer.alloc(idatBytes, 0xAB));
        const parts = [sig, ihdr, idat];
        if (v2Obj) {
            const b64 = Buffer.from(JSON.stringify(v2Obj), 'utf8').toString('base64');
            parts.push(makeChunk('tEXt', Buffer.concat([Buffer.from('chara\0', 'latin1'), Buffer.from(b64, 'latin1')])));
        }
        if (v3Obj) {
            const b64 = Buffer.from(JSON.stringify(v3Obj), 'utf8').toString('base64');
            parts.push(makeChunk('tEXt', Buffer.concat([Buffer.from('ccv3\0', 'latin1'), Buffer.from(b64, 'latin1')])));
        }
        parts.push(makeChunk('IEND', Buffer.alloc(0)));
        return Buffer.concat(parts);
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cl-slim-test-'));
    const charsDir = path.join(tmpRoot, 'characters');
    const chatsDir = path.join(tmpRoot, 'chats');
    fs.mkdirSync(charsDir, { recursive: true });
    fs.mkdirSync(path.join(chatsDir, 'Lyra'), { recursive: true });

    try {
        const v2Card = { name: 'Lyra Old', description: 'short' };
        const v3Card = {
            spec: 'chara_card_v3',
            spec_version: '3.0',
            data: {
                name: 'Lyra Archivist',
                creator: 'maris_rp',
                tags: ['Fantasy', 'Slow Burn'],
                description: 'A'.repeat(400),
                first_mes: 'B'.repeat(400),
                extensions: { fav: true, chub: { full_path: 'maris_rp/lyra', id: 12345 } },
            },
        };
        const pngPath = path.join(charsDir, 'Lyra.png');
        fs.writeFileSync(pngPath, makeCardPng(v2Card, v3Card));
        fs.writeFileSync(path.join(chatsDir, 'Lyra', 'chat1.jsonl'), '{}\n');

        // 1. Direct zero-pixel chunk parse (ccv3 wins over chara)
        const parsed = await extractPngCardJsonFast(pngPath);
        assert.equal(parsed?.data?.name, 'Lyra Archivist');
        assert.equal(parsed?.data?.extensions?.chub?.full_path, 'maris_rp/lyra');

        // 2. Cold buildSlimCharacterIndex
        const cold = await buildSlimCharacterIndex(charsDir, chatsDir);
        assert.equal(cold.count, 1);
        assert.equal(cold.parsedCount, 1);
        assert.equal(cold.characters[0].name, 'Lyra Archivist');
        assert.equal(cold.characters[0].fav, true);
        assert.equal(cold.characters[0]._tokenEstimate, 200);
        assert.equal(cold.characters[0]._slimReady, true);
        assert.equal(cold.characters[0].data.extensions.chub.id, 12345);
        assert.ok(cold.characters[0].date_last_chat > 0);
        assert.equal(cold.characters[0].description, undefined);

        // 3. Warm buildSlimCharacterIndex hits cache with 0 re-parses & identical ETag
        const warm = await buildSlimCharacterIndex(charsDir, chatsDir);
        assert.equal(warm.parsedCount, 0);
        assert.equal(warm.cacheHits, 1);
        assert.equal(warm.etag, cold.etag);

        // 4. Verify /characters-slim route serves 200 then 304 Not Modified on matching If-None-Match
        const routes = new Map();
        const mockRouter = {
            get: (p, h) => routes.set(`GET ${p}`, h),
            post: (p, h) => routes.set(`POST ${p}`, h),
            patch: (p, h) => routes.set(`PATCH ${p}`, h),
            put: (p, h) => routes.set(`PUT ${p}`, h),
            delete: (p, h) => routes.set(`DELETE ${p}`, h),
            all: () => {},
            use: () => {},
        };
        await init(mockRouter);
        const slimHandler = routes.get('GET /characters-slim');
        assert.equal(typeof slimHandler, 'function');

        let status1 = 0;
        let headers1 = {};
        let body1 = null;
        await slimHandler(
            { headers: {}, query: {}, user: { directories: { characters: charsDir, chats: chatsDir } } },
            {
                setHeader: (k, v) => { headers1[k.toLowerCase()] = v; },
                status: (c) => { status1 = c; return { send: (b) => { body1 = b; }, json: (b) => { body1 = b; }, end: () => {} }; },
            },
        );
        assert.equal(status1, 200);
        assert.equal(headers1.etag, cold.etag);
        const parsedBody1 = typeof body1 === 'string' ? JSON.parse(body1) : body1;
        assert.equal(parsedBody1.count, 1);

        let status2 = 0;
        await slimHandler(
            { headers: { 'if-none-match': cold.etag }, query: {}, user: { directories: { characters: charsDir, chats: chatsDir } } },
            {
                setHeader: () => {},
                status: (c) => { status2 = c; return { end: () => {}, send: () => {}, json: () => {} }; },
            },
        );
        assert.equal(status2, 304);
    } finally {
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
});

// ---------------------------------------------------------------------------
// v8.3.0: Slim payload stripping + fetchWithProxy LRU/TTL cache & in-flight dedup
// ---------------------------------------------------------------------------

test('v8.3.0: stripHeavyExtensionsForSlim keeps provider links and strips regex_scripts/tavern_helper', async () => {
    const { stripHeavyExtensionsForSlim } = await import(
        pathToFileURL(path.join(ROOT, 'extras/cl-helper/index.js')).href
    );
    const cleaned = stripHeavyExtensionsForSlim({
        fav: true,
        chub: { full_path: 'author/card', id: 42 },
        world: 'MyLorebook',
        regex_scripts: Array.from({ length: 50 }, (_, i) => ({ id: i, script: 'X'.repeat(500) })),
        tavern_helper: { huge: 'Y'.repeat(20000) },
        depth_prompt: { prompt: 'secret' },
        opaque_huge_plugin: 'Z'.repeat(30000),
        small_custom_flag: { enabled: true },
    });
    assert.equal(cleaned.fav, true);
    assert.equal(cleaned.chub.id, 42);
    assert.equal(cleaned.world, 'MyLorebook');
    assert.equal(cleaned.small_custom_flag.enabled, true);
    assert.equal(cleaned.regex_scripts, undefined);
    assert.equal(cleaned.tavern_helper, undefined);
    assert.equal(cleaned.depth_prompt, undefined);
    assert.equal(cleaned.opaque_huge_plugin, undefined);
});

test('v8.3.0: fetchWithProxy caches safe GETs, deduplicates concurrent requests, and bypasses auth/noCache', async () => {
    const { fetchWithProxy, clearProxyResponseCache, getProxyCacheStats } = await import(
        pathToFileURL(path.join(ROOT, 'modules/providers/provider-utils.js')).href
    );
    clearProxyResponseCache();
    const origFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => {
        calls++;
        await new Promise(r => setTimeout(r, 15));
        return new Response(JSON.stringify({ ok: true, n: calls }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
        });
    };
    try {
        const url = 'https://example.test/api/catalog?page=1';
        // 1. Concurrent identical GETs share 1 upstream call (in-flight dedup)
        const [r1, r2] = await Promise.all([fetchWithProxy(url), fetchWithProxy(url)]);
        assert.equal(calls, 1);
        assert.deepEqual(await r1.json(), { ok: true, n: 1 });
        assert.deepEqual(await r2.json(), { ok: true, n: 1 });

        // 2. Subsequent GET hits LRU cache (0 upstream calls)
        const r3 = await fetchWithProxy(url);
        assert.equal(calls, 1);
        assert.deepEqual(await r3.json(), { ok: true, n: 1 });
        assert.ok(getProxyCacheStats().hits >= 1);

        // 3. Authenticated GET or noCache: true always bypasses cache
        await fetchWithProxy(url, { headers: { Authorization: 'Bearer tok' } });
        assert.equal(calls, 2);
        await fetchWithProxy(url, { noCache: true });
        assert.equal(calls, 3);
    } finally {
        globalThis.fetch = origFetch;
        clearProxyResponseCache();
    }
});

// ---------------------------------------------------------------------------
// v8.3.1: Basic-Auth-safe /safe-proxy + slim Smart Collections accuracy
// ---------------------------------------------------------------------------

test('v8.3.1: cl-helper /safe-proxy blocks SSRF, strips WWW-Authenticate, and never leaks HTTP 401', async () => {
    const { isPublicSafeProxyUrl, init } = await import(
        pathToFileURL(path.join(ROOT, 'extras/cl-helper/index.js')).href
    );
    assert.equal(isPublicSafeProxyUrl('https://api.chub.ai/api/characters/search'), true);
    assert.equal(isPublicSafeProxyUrl('http://127.0.0.1:8000/api/settings/get'), false);
    assert.equal(isPublicSafeProxyUrl('http://localhost:8000/'), false);
    assert.equal(isPublicSafeProxyUrl('http://192.168.1.10/'), false);
    assert.equal(isPublicSafeProxyUrl('http://100.64.235.163:8000/'), false);
    assert.equal(isPublicSafeProxyUrl('file:///etc/passwd'), false);

    const routes = new Map();
    const mockRouter = {
        get: (p, h) => routes.set(`GET ${p}`, h),
        post: (p, h) => routes.set(`POST ${p}`, h),
        patch: () => {}, put: () => {}, delete: () => {}, all: () => {}, use: () => {},
    };
    await init(mockRouter);
    const handler = routes.get('POST /safe-proxy');
    assert.equal(typeof handler, 'function');

    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response('unauthorized', {
        status: 401,
        headers: { 'www-authenticate': 'Basic realm="Upstream"', 'content-type': 'text/plain' },
    });
    try {
        let wireStatus = 0;
        const outHeaders = {};
        await handler(
            { body: { url: 'https://api.chub.ai/test', method: 'GET', headers: { Authorization: 'Bearer secret' } } },
            {
                setHeader: (k, v) => { outHeaders[k.toLowerCase()] = v; },
                status: (c) => { wireStatus = c; return { send: () => {}, json: () => {} }; },
            },
        );
        assert.equal(wireStatus, 200);
        assert.equal(outHeaders['x-cl-upstream-status'], '401');
        assert.equal(outHeaders['www-authenticate'], undefined);
    } finally {
        globalThis.fetch = origFetch;
    }
});

test('v8.3.1: Smart Collections Needs Cleanup and Has Lorebook honor slim boolean flags', async () => {
    const { evaluateCollection, BUILT_IN_COLLECTIONS } = await import(
        pathToFileURL(path.join(ROOT, 'modules/smart-collections.js')).href
    );
    const slimClean = { avatar: 'a.png', tags: ['Fantasy'], _hasDescription: true, _hasFirstMes: true, _hasLorebook: true };
    const slimDirty = { avatar: 'b.png', tags: ['Fantasy'], _hasDescription: false, _hasFirstMes: true, _hasLorebook: false };
    const cleanupCol = BUILT_IN_COLLECTIONS.find(c => c.id === 'builtin:needs_cleanup');
    const loreCol = BUILT_IN_COLLECTIONS.find(c => c.id === 'builtin:has_lorebook');
    assert.deepEqual(evaluateCollection([slimClean, slimDirty], cleanupCol).map(c => c.avatar), ['b.png']);
    assert.deepEqual(evaluateCollection([slimClean, slimDirty], loreCol).map(c => c.avatar), ['a.png']);
});
