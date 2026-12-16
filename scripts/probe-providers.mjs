#!/usr/bin/env node
/**
 * Live Provider Health-Check Probe for SillyTavern-CharacterLibrary
 *
 * Zero-dependency ESM Node script that checks public catalog/search endpoints
 * of all supported online providers with a 10s timeout per probe.
 *
 * Usage:
 *   node scripts/probe-providers.mjs
 *   node scripts/probe-providers.mjs --strict   # exit 1 if any probe fails
 */

const TIMEOUT_MS = 10_000;
const STRICT = process.argv.includes('--strict');
const USER_AGENT = 'SillyTavern-CharacterLibrary-Probe/8.0.0';
const BROWSER_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const JANNY_FALLBACK_TOKEN = '88a6463b66e04fb07ba87ee3db06af337f492ce511d93df6e2d2968cb2ff2b30';

function isCloudflareBlock(status, headers, body) {
    const mitigated = headers.get('cf-mitigated') || '';
    if (mitigated.toLowerCase().includes('challenge')) return true;
    if (status !== 403 && status !== 503 && status !== 429) return false;
    const sample = String(body || '').slice(0, 6000);
    return /cdn-cgi\/challenge-platform|cf-browser-verification|Just a moment\.\.\.|Attention Required!\s*\|\s*Cloudflare/i.test(sample);
}

async function fetchWithTimeout(url, init = {}) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${TIMEOUT_MS}ms`)), TIMEOUT_MS);
    const start = performance.now();
    try {
        const res = await fetch(url, {
            ...init,
            signal: controller.signal,
            headers: {
                'User-Agent': USER_AGENT,
                Accept: 'application/json, text/plain, */*',
                ...(init.headers || {}),
            },
        });
        const text = await res.text();
        const latencyMs = Math.round(performance.now() - start);
        return { res, text, latencyMs };
    } finally {
        clearTimeout(timer);
    }
}

function summarizeJsonCount(data) {
    if (!data || typeof data !== 'object') return 'valid JSON';
    if (Array.isArray(data)) return `${data.length} items`;
    const candidates = [
        ['nodes', data.data?.nodes],
        ['nodes', data.nodes],
        ['hits', data.hits],
        ['results', data.results],
        ['characters', data.characters],
        ['cards', data.cards],
        ['lorebooks', data.lorebooks],
        ['posts', data.posts],
        ['hits', data.results?.[0]?.hits],
    ];
    for (const [label, arr] of candidates) {
        if (Array.isArray(arr)) return `${arr.length} ${label}`;
    }
    return 'valid JSON';
}

async function runSimpleProbe(probe) {
    const start = performance.now();
    try {
        const { res, text, latencyMs } = await fetchWithTimeout(probe.url, probe.init);
        if (isCloudflareBlock(res.status, res.headers, text)) {
            return {
                provider: probe.provider,
                endpoint: probe.endpoint,
                ok: false,
                status: `HTTP ${res.status}`,
                latency: `${latencyMs}ms`,
                notes: 'Cloudflare challenge',
            };
        }
        if (!res.ok) {
            return {
                provider: probe.provider,
                endpoint: probe.endpoint,
                ok: false,
                status: `HTTP ${res.status}`,
                latency: `${latencyMs}ms`,
                notes: (res.statusText || 'Request failed').slice(0, 48),
            };
        }
        let notes = 'OK';
        try {
            const parsed = JSON.parse(text);
            notes = probe.inspect ? probe.inspect(parsed) : summarizeJsonCount(parsed);
        } catch {
            return {
                provider: probe.provider,
                endpoint: probe.endpoint,
                ok: false,
                status: `HTTP ${res.status}`,
                latency: `${latencyMs}ms`,
                notes: 'Non-JSON response',
            };
        }
        return {
            provider: probe.provider,
            endpoint: probe.endpoint,
            ok: true,
            status: `OK (${res.status})`,
            latency: `${latencyMs}ms`,
            notes,
        };
    } catch (err) {
        const latencyMs = Math.round(performance.now() - start);
        const msg = err?.name === 'AbortError' || /Timeout/i.test(String(err?.message))
            ? `Timeout (${TIMEOUT_MS / 1000}s)`
            : (err?.cause?.code || err?.message || String(err));
        return {
            provider: probe.provider,
            endpoint: probe.endpoint,
            ok: false,
            status: 'ERR',
            latency: `${latencyMs}ms`,
            notes: String(msg).slice(0, 48),
        };
    }
}

async function runSpicyChatProbe() {
    const settingsUrl = 'https://prod.nd-api.com/v2/applications/spicychat';
    const start = performance.now();
    try {
        const { res, text, latencyMs } = await fetchWithTimeout(settingsUrl);
        if (isCloudflareBlock(res.status, res.headers, text)) {
            return {
                provider: 'SpicyChat',
                endpoint: 'Settings + Typesense',
                ok: false,
                status: `HTTP ${res.status}`,
                latency: `${latencyMs}ms`,
                notes: 'Cloudflare challenge',
            };
        }
        if (!res.ok) {
            return {
                provider: 'SpicyChat',
                endpoint: 'Settings + Typesense',
                ok: false,
                status: `HTTP ${res.status}`,
                latency: `${latencyMs}ms`,
                notes: res.statusText || 'Settings fetch failed',
            };
        }
        let cfg;
        try {
            cfg = JSON.parse(text);
        } catch {
            return {
                provider: 'SpicyChat',
                endpoint: 'Settings + Typesense',
                ok: false,
                status: `HTTP ${res.status}`,
                latency: `${latencyMs}ms`,
                notes: 'Non-JSON settings response',
            };
        }
        const key = cfg?.typesenseConfig?.apiKeyPublicCharacter
            || cfg?.typesenseSearchKey
            || cfg?.public_search_api_key
            || '';
        const collection = cfg?.typesenseConfig?.collectionNamePublicCharacter
            || cfg?.public_search_collection
            || 'public_characters_alias';
        if (typeof key !== 'string' || !key.trim()) {
            return {
                provider: 'SpicyChat',
                endpoint: 'Settings + Typesense',
                ok: true,
                status: `OK (${res.status})`,
                latency: `${latencyMs}ms`,
                notes: 'Settings OK (no public Typesense key)',
            };
        }
        const tsUrl = `https://ts-lb.nd-api.com/collections/${encodeURIComponent(collection)}/documents/search?q=*&per_page=1`;
        const ts = await fetchWithTimeout(tsUrl, {
            headers: { 'X-TYPESENSE-API-KEY': String(key).trim() },
        });
        const totalMs = Math.round(performance.now() - start);
        if (!ts.res.ok) {
            return {
                provider: 'SpicyChat',
                endpoint: 'Settings + Typesense',
                ok: false,
                status: `HTTP ${ts.res.status}`,
                latency: `${totalMs}ms`,
                notes: 'Typesense search failed',
            };
        }
        let tsJson;
        try {
            tsJson = JSON.parse(ts.text);
        } catch {
            return {
                provider: 'SpicyChat',
                endpoint: 'Settings + Typesense',
                ok: false,
                status: `HTTP ${ts.res.status}`,
                latency: `${totalMs}ms`,
                notes: 'Typesense non-JSON response',
            };
        }
        return {
            provider: 'SpicyChat',
            endpoint: 'Settings + Typesense',
            ok: true,
            status: `OK (${ts.res.status})`,
            latency: `${totalMs}ms`,
            notes: `${Array.isArray(tsJson?.hits) ? tsJson.hits.length : 0} hits (${collection})`,
        };
    } catch (err) {
        const latencyMs = Math.round(performance.now() - start);
        const msg = err?.name === 'AbortError' || /Timeout/i.test(String(err?.message))
            ? `Timeout (${TIMEOUT_MS / 1000}s)`
            : (err?.cause?.code || err?.message || String(err));
        return {
            provider: 'SpicyChat',
            endpoint: 'Settings + Typesense',
            ok: false,
            status: 'ERR',
            latency: `${latencyMs}ms`,
            notes: String(msg).slice(0, 48),
        };
    }
}

const PYG_MSG = encodeURIComponent(JSON.stringify({
    query: '',
    orderBy: 'downloads',
    orderDescending: true,
    pageSize: 1,
    page: 0,
}));

const PROBES = [
    {
        provider: 'ChubAI',
        endpoint: 'Characters (/search)',
        url: 'https://api.chub.ai/search?first=1&page=1&sort=download_count&namespace=characters',
    },
    {
        provider: 'ChubAI',
        endpoint: 'Lorebooks (/search)',
        url: 'https://api.chub.ai/search?first=1&page=1&sort=download_count&namespace=lorebooks',
    },
    {
        provider: 'CharacterTavern',
        endpoint: 'Cards (/search/cards/__data.json)',
        url: 'https://character-tavern.com/search/cards/__data.json?query=&sort=most_popular&page=1&limit=1&x-sveltekit-invalidated=001',
        inspect: (data) => Array.isArray(data?.nodes) ? `${data.nodes.length} SvelteKit nodes` : summarizeJsonCount(data),
    },
    {
        provider: 'Wyvern',
        endpoint: 'Characters (/exploreSearch)',
        url: 'https://api.wyvern.chat/exploreSearch/characters?limit=1&page=1&sort=popular',
    },
    {
        provider: 'Wyvern',
        endpoint: 'Lorebooks (/exploreSearch)',
        url: 'https://api.wyvern.chat/exploreSearch/lorebooks?limit=1&page=1',
    },
    {
        provider: 'Pygmalion',
        endpoint: 'CharacterSearch (RPC)',
        url: `https://server.pygmalion.chat/galatea.v1.PublicCharacterService/CharacterSearch?encoding=json&message=${PYG_MSG}`,
    },
    {
        provider: 'BotBooru',
        endpoint: 'Posts (/posts/)',
        url: 'https://botbooru.com/posts/?limit=1',
    },
    {
        provider: 'BotBooru',
        endpoint: 'Lorebooks (/api/lorebooks)',
        url: 'https://botbooru.com/api/lorebooks?limit=1&offset=0',
        inspect: (data) => Array.isArray(data?.items) ? `${data.items.length} items (total ${data.total ?? '?'})` : summarizeJsonCount(data),
    },
    {
        provider: 'JannyAI',
        endpoint: 'MeiliSearch (/multi-search)',
        url: 'https://search.jannyai.com/multi-search',
        init: {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${JANNY_FALLBACK_TOKEN}`,
            },
            body: JSON.stringify({
                queries: [{ indexUid: 'janny-characters', q: '', limit: 1 }],
            }),
        },
    },
    {
        provider: 'Saucepan',
        endpoint: 'Lorebooks (/api/v1/search)',
        url: 'https://saucepan.ai/api/v1/search/lorebooks',
        init: {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ order_by: 'favorite_count', asc: false, page: 1, limit: 1, sus: false }),
        },
    },
    { custom: runSpicyChatProbe },
    {
        provider: 'CharaVault',
        endpoint: 'Cards (/api/cards)',
        url: 'https://charavault.net/api/cards?limit=1&offset=0',
        init: { headers: { 'User-Agent': BROWSER_USER_AGENT, Referer: 'https://charavault.net/' } },
    },
    {
        provider: 'CharaVault',
        endpoint: 'Lorebooks (/api/lorebooks)',
        url: 'https://charavault.net/api/lorebooks?limit=1&offset=0',
        init: { headers: { 'User-Agent': BROWSER_USER_AGENT, Referer: 'https://charavault.net/' } },
    },
    {
        provider: 'RisuRealm',
        endpoint: 'Characters (/__data.json)',
        url: 'https://realm.risuai.net/__data.json?page=1&sort=recommend',
        inspect: (data) => Array.isArray(data?.nodes) ? `${data.nodes.length} SvelteKit nodes` : summarizeJsonCount(data),
    },
    {
        provider: 'AICharacterCards',
        endpoint: 'Cards (/api/cards)',
        url: 'https://api.aicharactercards.com/api/cards?page=1&limit=1',
        inspect: (data) => Array.isArray(data?.data) ? `${data.data.length} cards (total ${data.pagination?.total ?? '?'})` : summarizeJsonCount(data),
    },
    {
        provider: 'AICharacterCards',
        endpoint: 'Lorebooks (/api/lorebooks)',
        url: 'https://api.aicharactercards.com/api/lorebooks?page=1&limit=1',
        inspect: (data) => Array.isArray(data?.data) ? `${data.data.length} lorebooks (total ${data.pagination?.total ?? '?'})` : summarizeJsonCount(data),
    },
];

function formatTable(rows) {
    const headers = ['Provider', 'Endpoint', 'Status', 'Latency', 'Notes'];
    const keys = ['provider', 'endpoint', 'status', 'latency', 'notes'];
    const widths = headers.map((h, i) =>
        Math.max(h.length, ...rows.map(r => String(r[keys[i]] ?? '').length))
    );
    const pad = (val, w) => String(val ?? '').padEnd(w, ' ');
    const line = (cells) => cells.map((c, i) => pad(c, widths[i])).join(' | ');
    const sep = widths.map(w => '-'.repeat(w)).join('-+-');

    return [line(headers), sep, ...rows.map(r => line(keys.map(k => r[k])))].join('\n');
}

async function main() {
    const results = await Promise.all(
        PROBES.map(p => (p.custom ? p.custom() : runSimpleProbe(p)))
    );

    console.log('');
    console.log(formatTable(results));
    console.log('');

    const passed = results.filter(r => r.ok).length;
    const failed = results.length - passed;
    console.log(`Summary: ${passed}/${results.length} reachable${failed ? `, ${failed} failed` : ''}${STRICT ? ' (--strict)' : ''}`);

    if (STRICT && failed > 0) {
        process.exit(1);
    }
    process.exit(0);
}

main().catch(err => {
    console.error('[probe-providers] Fatal error:', err);
    process.exit(STRICT ? 1 : 0);
});
