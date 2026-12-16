// Smart Collections (#45) & Chat Activity Helpers (#57 / #62)
//
// Pure functions (`BUILT_IN_COLLECTIONS`, `evaluateCollection`, `formatChatStatsBadge`,
// `formatChatStatsDetails`, `formatRelativeTime`, `sortCharactersByChatActivity`) avoid
// all DOM/window access so they can be imported and tested directly with `node --test`.

// ========================================
// CONSTANTS
// ========================================

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_IMPORT_WINDOW_MS = 7 * DAY_MS;
const RECENT_CHAT_WINDOW_MS = 30 * DAY_MS;

export const BUILT_IN_COLLECTIONS = [
    { id: 'builtin:all', name: 'All', icon: 'fa-solid fa-layer-group', builtin: true },
    { id: 'builtin:never_chatted', name: 'Never Chatted', icon: 'fa-regular fa-comment', builtin: true, rule: 'never_chatted' },
    { id: 'builtin:recently_chatted', name: 'Recently Chatted', icon: 'fa-solid fa-clock-rotate-left', builtin: true, rule: 'recently_chatted', sort: 'recent_chat' },
    { id: 'builtin:has_lorebook', name: 'Has Lorebook', icon: 'fa-solid fa-book-atlas', builtin: true, rule: 'has_lorebook' },
    { id: 'builtin:recent_imports', name: 'Last 7 Days', icon: 'fa-solid fa-sparkles', builtin: true, rule: 'recent_7d' },
    { id: 'builtin:needs_cleanup', name: 'Needs Cleanup', icon: 'fa-solid fa-broom', builtin: true, rule: 'needs_cleanup' },
];

const COLLECTION_ICON_CHOICES = [
    'fa-solid fa-bookmark',
    'fa-solid fa-star',
    'fa-solid fa-heart',
    'fa-solid fa-wand-magic-sparkles',
    'fa-solid fa-dragon',
    'fa-solid fa-robot',
    'fa-solid fa-book-atlas',
    'fa-solid fa-fire',
    'fa-solid fa-ghost',
    'fa-solid fa-crown',
    'fa-solid fa-compass',
    'fa-solid fa-flask',
    'fa-solid fa-moon',
    'fa-solid fa-bolt',
    'fa-solid fa-shield-halved',
    'fa-solid fa-masks-theater',
];

// ========================================
// PURE HELPERS (ZERO-DOM)
// ========================================

function getStatsForChar(char, chatStatsMap) {
    if (!char || !chatStatsMap) return null;
    const key = char.avatar;
    if (!key) return null;
    if (typeof chatStatsMap.get === 'function') {
        return chatStatsMap.get(key) || null;
    }
    if (typeof chatStatsMap === 'object') {
        return chatStatsMap[key] || null;
    }
    return null;
}

/**
 * Parse a timestamp from epoch ms, epoch seconds, ISO string, Date,
 * or SillyTavern's `YYYY-M-D @HHh MMm SSs mms` create_date format.
 *
 * @param {number|string|Date|null|undefined} raw
 * @returns {number} Epoch ms, or 0 if unparseable
 */
function parseTimestampMs(raw) {
    if (raw === null || raw === undefined || raw === '') return 0;
    if (raw instanceof Date) {
        const t = raw.getTime();
        return Number.isFinite(t) ? t : 0;
    }
    if (typeof raw === 'number') {
        if (!Number.isFinite(raw) || raw <= 0) return 0;
        // Heuristic: treat 10-digit Unix timestamps as seconds
        return raw < 1e11 ? raw * 1000 : raw;
    }

    const str = String(raw).trim();
    if (!str) return 0;

    // Pure numeric string
    if (/^\d+(?:\.\d+)?$/.test(str)) {
        const num = Number(str);
        if (!Number.isFinite(num) || num <= 0) return 0;
        return num < 1e11 ? num * 1000 : num;
    }

    // SillyTavern create_date format: e.g. "2024-5-1 @14h 30m 12s 0ms"
    const stMatch = str.match(
        /^(\d{4})-(\d{1,2})-(\d{1,2})\s*@\s*(\d{1,2})h\s*(\d{1,2})m\s*(\d{1,2})s(?:\s*(\d{1,3})ms)?/i
    );
    if (stMatch) {
        const d = new Date(
            Number(stMatch[1]),
            Number(stMatch[2]) - 1,
            Number(stMatch[3]),
            Number(stMatch[4]),
            Number(stMatch[5]),
            Number(stMatch[6]),
            stMatch[7] ? Number(stMatch[7]) : 0
        );
        return Number.isNaN(d.getTime()) ? 0 : d.getTime();
    }

    // Standard ISO-like format
    const isoMatch = str.match(
        /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(?:Z)?$/
    );
    if (isoMatch) {
        const d = new Date(Date.UTC(
            Number(isoMatch[1]),
            Number(isoMatch[2]) - 1,
            Number(isoMatch[3]),
            Number(isoMatch[4]),
            Number(isoMatch[5]),
            Number(isoMatch[6]),
            isoMatch[7] ? Number(isoMatch[7].padEnd(3, '0')) : 0
        ));
        return Number.isNaN(d.getTime()) ? 0 : d.getTime();
    }

    const parsed = new Date(str).getTime();
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function resolveCharTags(char, ctx) {
    if (typeof ctx?.getTags === 'function') {
        const res = ctx.getTags(char);
        return Array.isArray(res) ? res.map((t) => String(t ?? '').trim()).filter(Boolean) : [];
    }
    const raw =
        (Array.isArray(char?.data?.tags) && char.data.tags.length > 0 ? char.data.tags : null) ||
        (Array.isArray(char?.tags) && char.tags.length > 0 ? char.tags : null) ||
        (Array.isArray(char?._meta?.tags) && char._meta.tags.length > 0 ? char._meta.tags : null) ||
        [];
    return raw.map((t) => String(t ?? '').trim()).filter(Boolean);
}

function charHasLorebook(char) {
    if (!char) return false;
    if (char._hasLorebook === true || char._meta?.has_lorebook === true || char.hasLorebook === true) return true;

    const book = char.data?.character_book || char.character_book;
    if (book && typeof book === 'object') {
        if (Array.isArray(book.entries) && book.entries.length > 0) return true;
        if (book.entries && typeof book.entries === 'object' && Object.keys(book.entries).length > 0) return true;
        if (typeof book.name === 'string' && book.name.trim().length > 0 && book.entries === undefined) return true;
    }

    const linkedWorld =
        char.data?.extensions?.world ||
        char.extensions?.world ||
        char._meta?.world ||
        char.world ||
        '';
    return String(linkedWorld).trim().length > 0;
}

function charIsFavorite(char, ctx) {
    if (typeof ctx?.isFavorite === 'function') return Boolean(ctx.isFavorite(char));
    if (!char) return false;
    return (
        char.fav === true ||
        char.fav === 'true' ||
        char.isFavorite === true ||
        char.data?.extensions?.fav === true ||
        char.extensions?.fav === true
    );
}

function getCharTimestampMs(char) {
    if (!char) return 0;
    const candidates = [
        parseTimestampMs(char.date_added),
        parseTimestampMs(char._meta?.date_added),
        parseTimestampMs(char.create_date),
        parseTimestampMs(char._meta?.create_date),
        parseTimestampMs(char.data?.create_date),
    ].filter((t) => t > 0);
    return candidates.length > 0 ? Math.max(...candidates) : 0;
}

function estimateCharTokens(char, ctx) {
    if (typeof ctx?.getTokens === 'function') {
        const val = Number(ctx.getTokens(char));
        return Number.isFinite(val) ? val : 0;
    }
    const explicit = char?.tokenCount ?? char?._tokenCount ?? char?.tokens ?? char?._meta?.tokenCount;
    if (explicit !== undefined && explicit !== null && Number.isFinite(Number(explicit))) {
        return Number(explicit);
    }
    const d = char?.data || {};
    const fields = [
        d.description ?? char?.description ?? '',
        d.personality ?? char?.personality ?? '',
        d.scenario ?? char?.scenario ?? '',
        d.first_mes ?? char?.first_mes ?? '',
        d.mes_example ?? char?.mes_example ?? '',
        d.system_prompt ?? char?.system_prompt ?? '',
        d.post_history_instructions ?? char?.post_history_instructions ?? '',
    ];
    let totalChars = 0;
    for (const f of fields) {
        totalChars += String(f || '').length;
    }
    return Math.ceil(totalChars / 4);
}

function tagMatchesPattern(tag, pattern) {
    const t = String(tag || '').trim().toLowerCase();
    const p = String(pattern || '').trim().toLowerCase();
    if (!t || !p) return false;

    const tClean = t.startsWith('#') ? t.slice(1) : t;
    const pClean = p.startsWith('#') ? p.slice(1) : p;

    if (p.includes('*') || p.includes('?')) {
        const escaped = pClean.replace(/[.+^${}()|[\]\\]/g, '\\$&');
        const re = new RegExp(`^${escaped.replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i');
        return re.test(t) || re.test(tClean);
    }
    return t === p || tClean === pClean;
}

function getCharSearchableText(char, tags) {
    const d = char?.data || {};
    return [
        d.name ?? char?.name ?? '',
        d.creator ?? char?.creator ?? '',
        d.description ?? char?.description ?? '',
        d.personality ?? char?.personality ?? '',
        d.scenario ?? char?.scenario ?? '',
        d.first_mes ?? char?.first_mes ?? '',
        d.creator_notes ?? char?.creator_notes ?? char?.creatorcomment ?? '',
        ...tags,
    ]
        .join(' ')
        .toLowerCase();
}

function matchesRule(char, rule, ctx, nowMs) {
    const stats = getStatsForChar(char, ctx.chatStatsMap);
    const chatCount = Number(stats?.chatCount || 0);
    const lastChatAt = parseTimestampMs(stats?.lastChatAt);

    switch (rule) {
        case 'never_chatted':
            return chatCount === 0 && lastChatAt === 0;

        case 'recently_chatted': {
            if (lastChatAt > 0) {
                return nowMs - lastChatAt <= RECENT_CHAT_WINDOW_MS;
            }
            return chatCount > 0;
        }

        case 'has_lorebook':
            return charHasLorebook(char);

        case 'recent_7d': {
            const ts = getCharTimestampMs(char);
            if (ts <= 0) return false;
            return nowMs - ts <= RECENT_IMPORT_WINDOW_MS;
        }

        case 'needs_cleanup': {
            const hasDesc = typeof char?._hasDescription === 'boolean'
                ? char._hasDescription
                : String(char?.data?.description ?? char?.description ?? '').trim().length > 0;
            const hasFirstMes = typeof char?._hasFirstMes === 'boolean'
                ? char._hasFirstMes
                : String(char?.data?.first_mes ?? char?.first_mes ?? '').trim().length > 0;
            const tags = resolveCharTags(char, ctx);
            return !hasDesc || !hasFirstMes || tags.length === 0;
        }

        default:
            return true;
    }
}

// ========================================
// PUBLIC PURE API
// ========================================

/**
 * Evaluate a built-in or custom saved smart collection against a character list.
 * Non-mutating, zero-DOM pure filter.
 *
 * @param {Array<Object>} characters
 * @param {Object|null|undefined} collection
 * @param {Object} [ctx={}]
 * @param {Map<string, Object>|Object} [ctx.chatStatsMap]
 * @param {number} [ctx.nowMs]
 * @param {Function} [ctx.getTags]
 * @param {Function} [ctx.getTokens]
 * @param {Function} [ctx.isFavorite]
 * @returns {Array<Object>}
 */
export function evaluateCollection(characters, collection, ctx = {}) {
    if (!Array.isArray(characters)) return [];
    if (!collection) return [...characters];

    const filters = collection.filters && typeof collection.filters === 'object'
        ? { ...collection.filters, ...collection }
        : collection;

    const hasCustomFilters =
        Boolean(String(filters.query || '').trim()) ||
        (Array.isArray(filters.includeTags) && filters.includeTags.length > 0) ||
        (Array.isArray(filters.excludeTags) && filters.excludeTags.length > 0) ||
        Boolean(filters.favoritesOnly) ||
        typeof filters.hasLorebook === 'boolean' ||
        (filters.minTokens !== undefined && filters.minTokens !== null && filters.minTokens !== '') ||
        (filters.maxTokens !== undefined && filters.maxTokens !== null && filters.maxTokens !== '');

    if (collection.id === 'builtin:all' && !collection.rule && !hasCustomFilters) {
        return [...characters];
    }

    const nowMs = Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
    const rule = filters.rule || null;
    const queryTerms = String(filters.query || '')
        .trim()
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean);
    const includeTags = Array.isArray(filters.includeTags)
        ? filters.includeTags.map((t) => String(t || '').trim()).filter(Boolean)
        : [];
    const excludeTags = Array.isArray(filters.excludeTags)
        ? filters.excludeTags.map((t) => String(t || '').trim()).filter(Boolean)
        : [];
    const favoritesOnly = Boolean(filters.favoritesOnly);
    const hasLorebookFilter = typeof filters.hasLorebook === 'boolean' ? filters.hasLorebook : null;
    const minTokens =
        filters.minTokens !== undefined && filters.minTokens !== null && filters.minTokens !== '' && Number.isFinite(Number(filters.minTokens))
            ? Number(filters.minTokens)
            : null;
    const maxTokens =
        filters.maxTokens !== undefined && filters.maxTokens !== null && filters.maxTokens !== '' && Number.isFinite(Number(filters.maxTokens))
            ? Number(filters.maxTokens)
            : null;

    return characters.filter((char) => {
        if (!char) return false;

        if (rule && !matchesRule(char, rule, ctx, nowMs)) {
            return false;
        }

        if (favoritesOnly && !charIsFavorite(char, ctx)) {
            return false;
        }

        if (hasLorebookFilter !== null && charHasLorebook(char) !== hasLorebookFilter) {
            return false;
        }

        const needsTags = includeTags.length > 0 || excludeTags.length > 0 || queryTerms.length > 0;
        const charTags = needsTags ? resolveCharTags(char, ctx) : [];

        if (includeTags.length > 0) {
            for (const reqTag of includeTags) {
                if (!charTags.some((t) => tagMatchesPattern(t, reqTag))) {
                    return false;
                }
            }
        }

        if (excludeTags.length > 0) {
            for (const banTag of excludeTags) {
                if (charTags.some((t) => tagMatchesPattern(t, banTag))) {
                    return false;
                }
            }
        }

        if (queryTerms.length > 0) {
            const haystack = getCharSearchableText(char, charTags);
            for (const term of queryTerms) {
                if (!haystack.includes(term)) return false;
            }
        }

        if (minTokens !== null || maxTokens !== null) {
            const tokens = estimateCharTokens(char, ctx);
            if (minTokens !== null && tokens < minTokens) return false;
            if (maxTokens !== null && tokens > maxTokens) return false;
        }

        return true;
    });
}

/**
 * Format a timestamp as a concise relative time label (e.g. "just now", "15m ago", "2d ago").
 *
 * @param {number|string|Date|null|undefined} timestamp
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function formatRelativeTime(timestamp, nowMs = Date.now()) {
    const ts = parseTimestampMs(timestamp);
    if (ts <= 0) return '';
    const diffMs = Math.max(0, nowMs - ts);
    const sec = Math.floor(diffMs / 1000);
    if (sec < 60) return 'just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    if (day < 30) return `${day}d ago`;
    const mo = Math.floor(day / 30);
    if (mo < 12) return `${mo}mo ago`;
    const yr = Math.floor(day / 365);
    return `${yr}y ago`;
}

/**
 * Structured chat stats breakdown for badge text, hover tooltip, and relative time.
 *
 * @param {{ chatCount?: number, messageCount?: number, lastChatAt?: number|string|Date }|null|undefined} stats
 * @param {number} [nowMs=Date.now()]
 * @returns {{ text: string, title: string, relativeTime: string }|null}
 */
export function formatChatStatsDetails(stats, nowMs = Date.now()) {
    if (!stats || typeof stats !== 'object') return null;
    const chatCount = Math.max(0, Math.floor(Number(stats.chatCount) || 0));
    const messageCount = Math.max(0, Math.floor(Number(stats.messageCount) || 0));
    const lastChatAt = parseTimestampMs(stats.lastChatAt);

    if (chatCount === 0 && messageCount === 0 && lastChatAt === 0) {
        return null;
    }

    const relativeTime = lastChatAt > 0 ? formatRelativeTime(lastChatAt, nowMs) : '';
    const parts = [];
    if (chatCount > 0) {
        parts.push(`${chatCount} ${chatCount === 1 ? 'chat' : 'chats'}`);
    }
    if (messageCount > 0) {
        parts.push(`${messageCount.toLocaleString('en-US')} ${messageCount === 1 ? 'msg' : 'msgs'}`);
    }
    if (relativeTime) {
        parts.push(relativeTime);
    }

    const text = parts.join(' · ');
    const titleParts = [];
    if (chatCount > 0) titleParts.push(`${chatCount} ${chatCount === 1 ? 'chat' : 'chats'}`);
    if (messageCount > 0) titleParts.push(`${messageCount.toLocaleString('en-US')} ${messageCount === 1 ? 'message' : 'messages'}`);
    if (relativeTime) titleParts.push(`Last active ${relativeTime}`);

    return {
        text,
        title: titleParts.join(' · '),
        relativeTime,
    };
}

/**
 * Pure formatter for character card chat-activity badge.
 * Returns `''` when there are no chats, or a concise string like `"3 chats · 142 msgs · 2d ago"`.
 *
 * @param {{ chatCount?: number, messageCount?: number, lastChatAt?: number|string|Date }|null|undefined} stats
 * @param {number} [nowMs=Date.now()]
 * @returns {string}
 */
export function formatChatStatsBadge(stats, nowMs = Date.now()) {
    const details = formatChatStatsDetails(stats, nowMs);
    return details ? details.text : '';
}

/**
 * Pure non-mutating sorter for characters by chat activity.
 *
 * @param {Array<Object>} characters
 * @param {Map<string, Object>|Object|null|undefined} chatStatsMap
 * @param {'recent_chat'|'most_messages'|'most_chats'|'never_chatted'} mode
 * @returns {Array<Object>}
 */
export function sortCharactersByChatActivity(characters, chatStatsMap, mode) {
    if (!Array.isArray(characters)) return [];
    const copy = [...characters];

    const getName = (c) => String(c?.data?.name || c?.name || c?.avatar || '').toLowerCase();
    const getInfo = (c) => {
        const s = getStatsForChar(c, chatStatsMap);
        return {
            chatCount: Number(s?.chatCount || 0),
            messageCount: Number(s?.messageCount || 0),
            lastChatAt: parseTimestampMs(s?.lastChatAt),
        };
    };

    switch (mode) {
        case 'recent_chat':
            return copy.sort((a, b) => {
                const sa = getInfo(a);
                const sb = getInfo(b);
                if (sb.lastChatAt !== sa.lastChatAt) return sb.lastChatAt - sa.lastChatAt;
                if (sb.messageCount !== sa.messageCount) return sb.messageCount - sa.messageCount;
                if (sb.chatCount !== sa.chatCount) return sb.chatCount - sa.chatCount;
                return getName(a).localeCompare(getName(b));
            });

        case 'most_messages':
            return copy.sort((a, b) => {
                const sa = getInfo(a);
                const sb = getInfo(b);
                if (sb.messageCount !== sa.messageCount) return sb.messageCount - sa.messageCount;
                if (sb.chatCount !== sa.chatCount) return sb.chatCount - sa.chatCount;
                if (sb.lastChatAt !== sa.lastChatAt) return sb.lastChatAt - sa.lastChatAt;
                return getName(a).localeCompare(getName(b));
            });

        case 'most_chats':
            return copy.sort((a, b) => {
                const sa = getInfo(a);
                const sb = getInfo(b);
                if (sb.chatCount !== sa.chatCount) return sb.chatCount - sa.chatCount;
                if (sb.messageCount !== sa.messageCount) return sb.messageCount - sa.messageCount;
                if (sb.lastChatAt !== sa.lastChatAt) return sb.lastChatAt - sa.lastChatAt;
                return getName(a).localeCompare(getName(b));
            });

        case 'never_chatted':
            return copy.sort((a, b) => {
                const sa = getInfo(a);
                const sb = getInfo(b);
                const aNever = sa.chatCount === 0 && sa.lastChatAt === 0 ? 0 : 1;
                const bNever = sb.chatCount === 0 && sb.lastChatAt === 0 ? 0 : 1;
                if (aNever !== bNever) return aNever - bNever;
                if (sa.chatCount !== sb.chatCount) return sa.chatCount - sb.chatCount;
                return getName(a).localeCompare(getName(b));
            });

        default:
            return copy;
    }
}

// ========================================
// MODAL UI (BROWSER-ONLY, INVOKED ON DEMAND)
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

function buildFilterSummaryPills(state) {
    const pills = [];
    if (!state || typeof state !== 'object') return pills;

    const query = String(state.query || '').trim();
    if (query) {
        pills.push({ icon: 'fa-solid fa-magnifying-glass', label: `Search: "${query}"` });
    }
    if (Array.isArray(state.includeTags) && state.includeTags.length > 0) {
        for (const tag of state.includeTags) {
            pills.push({ icon: 'fa-solid fa-tag', label: `+${tag}`, kind: 'include' });
        }
    }
    if (Array.isArray(state.excludeTags) && state.excludeTags.length > 0) {
        for (const tag of state.excludeTags) {
            pills.push({ icon: 'fa-solid fa-ban', label: `-${tag}`, kind: 'exclude' });
        }
    }
    if (state.favoritesOnly) {
        pills.push({ icon: 'fa-solid fa-star', label: 'Favorites only', kind: 'accent' });
    }
    if (state.hasLorebook === true) {
        pills.push({ icon: 'fa-solid fa-book-atlas', label: 'Has lorebook' });
    } else if (state.hasLorebook === false) {
        pills.push({ icon: 'fa-solid fa-book-atlas', label: 'No lorebook' });
    }
    if (state.minTokens !== undefined && state.minTokens !== null && state.minTokens !== '') {
        pills.push({ icon: 'fa-solid fa-gauge-simple', label: `≥ ${Number(state.minTokens).toLocaleString()} tokens` });
    }
    if (state.maxTokens !== undefined && state.maxTokens !== null && state.maxTokens !== '') {
        pills.push({ icon: 'fa-solid fa-gauge-simple-high', label: `≤ ${Number(state.maxTokens).toLocaleString()} tokens` });
    }
    if (state.sort) {
        pills.push({ icon: 'fa-solid fa-arrow-down-wide-short', label: `Sort: ${state.sort}` });
    }
    return pills;
}

/**
 * Open the Save Smart Collection modal (`#saveCollectionModal`).
 * Lets the user name the collection, pick a Font Awesome icon, preview captured filters, and save.
 *
 * @param {Object} currentState - Captured filter state ({ query, includeTags, excludeTags, favoritesOnly, hasLorebook, minTokens, maxTokens, sort, name?, icon? })
 * @param {Function} onSave - Callback receiving the saved collection descriptor
 */
export function openSaveCollectionModal(currentState = {}, onSave) {
    if (typeof document === 'undefined') return;

    document.getElementById('saveCollectionModal')?.remove();

    let selectedIcon =
        (typeof currentState?.icon === 'string' && currentState.icon.trim()) ||
        COLLECTION_ICON_CHOICES[0];
    const initialName = String(currentState?.name || '').trim();
    const filterPills = buildFilterSummaryPills(currentState);

    const modal = document.createElement('div');
    modal.id = 'saveCollectionModal';
    modal.className = 'cl-modal cl-modal-drawer cl-drawer-partial lpt-modal';
    modal.innerHTML = `
        <div class="cl-modal-content save-collection-modal-content">
            <div class="cl-modal-header">
                <h3><i class="fa-solid fa-bookmark"></i> Save Smart Collection</h3>
                <button type="button" class="cl-modal-close" id="saveColCloseBtn" aria-label="Close">
                    <i class="fa-solid fa-xmark"></i>
                </button>
            </div>
            <div class="cl-modal-body save-col-body">
                <div class="save-col-field">
                    <label class="save-col-label" for="saveColNameInput">Collection Name</label>
                    <input
                        type="text"
                        id="saveColNameInput"
                        class="cl-input"
                        maxlength="48"
                        placeholder="e.g. Favorite Sci-Fi RPGs"
                        value="${escapeHtml(initialName)}"
                        autocomplete="off"
                    />
                    <div class="save-col-error" id="saveColError" role="alert"></div>
                </div>

                <div class="save-col-field">
                    <div class="save-col-label">Icon</div>
                    <div class="col-icon-grid" id="saveColIconGrid" role="radiogroup" aria-label="Collection icon">
                        ${COLLECTION_ICON_CHOICES.map((iconClass) => `
                            <button
                                type="button"
                                class="col-icon-btn${iconClass === selectedIcon ? ' active' : ''}"
                                data-icon="${escapeHtml(iconClass)}"
                                aria-label="${escapeHtml(iconClass.replace(/^fa-\w+\s+fa-/, ''))}"
                                aria-pressed="${iconClass === selectedIcon ? 'true' : 'false'}"
                            >
                                <i class="${escapeHtml(iconClass)}"></i>
                            </button>
                        `).join('')}
                    </div>
                </div>

                <div class="save-col-field">
                    <div class="save-col-label">Captured Filters</div>
                    <div class="col-filter-preview">
                        ${filterPills.length > 0
                            ? filterPills.map((p) => `
                                <span class="col-filter-pill${p.kind ? ` ${escapeHtml(p.kind)}` : ''}">
                                    <i class="${escapeHtml(p.icon)}"></i>
                                    <span>${escapeHtml(p.label)}</span>
                                </span>
                            `).join('')
                            : `<span class="col-filter-empty">No active filters — this collection will include all characters.</span>`
                        }
                    </div>
                </div>
            </div>
            <div class="cl-modal-footer">
                <button type="button" class="cl-btn cl-btn-secondary" id="saveColCancelBtn">Cancel</button>
                <button type="button" class="cl-btn cl-btn-primary" id="saveColConfirmBtn">
                    <i class="fa-solid fa-check"></i> Save Collection
                </button>
            </div>
        </div>
    `;

    document.body.appendChild(modal);

    const nameInput = modal.querySelector('#saveColNameInput');
    const errorEl = modal.querySelector('#saveColError');
    const iconGrid = modal.querySelector('#saveColIconGrid');
    const closeBtn = modal.querySelector('#saveColCloseBtn');
    const cancelBtn = modal.querySelector('#saveColCancelBtn');
    const confirmBtn = modal.querySelector('#saveColConfirmBtn');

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
        id: 'saveCollectionModal',
        tier: 7,
        static: false,
        close: closeModal,
        visible: (el) => el.classList.contains('visible'),
    });

    bindBackdropClose(modal, closeModal);
    document.addEventListener('keydown', onKeyDown);
    closeBtn?.addEventListener('click', closeModal);
    cancelBtn?.addEventListener('click', closeModal);

    iconGrid?.addEventListener('click', (e) => {
        const btn = e.target.closest('.col-icon-btn');
        if (!btn) return;
        selectedIcon = btn.dataset.icon || COLLECTION_ICON_CHOICES[0];
        iconGrid.querySelectorAll('.col-icon-btn').forEach((el) => {
            const active = el === btn;
            el.classList.toggle('active', active);
            el.setAttribute('aria-pressed', active ? 'true' : 'false');
        });
    });

    nameInput?.addEventListener('input', () => {
        if (errorEl) errorEl.textContent = '';
    });

    async function handleSave() {
        const trimmedName = String(nameInput?.value || '').trim();
        if (!trimmedName) {
            if (errorEl) errorEl.textContent = 'Please enter a name for this collection.';
            nameInput?.focus();
            return;
        }

        const collection = {
            id: currentState?.id || `custom:${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
            name: trimmedName,
            icon: selectedIcon,
            builtin: false,
            createdAt: currentState?.createdAt || Date.now(),
            query: String(currentState?.query || '').trim(),
            includeTags: Array.isArray(currentState?.includeTags) ? [...currentState.includeTags] : [],
            excludeTags: Array.isArray(currentState?.excludeTags) ? [...currentState.excludeTags] : [],
            favoritesOnly: Boolean(currentState?.favoritesOnly),
        };

        if (typeof currentState?.hasLorebook === 'boolean') {
            collection.hasLorebook = currentState.hasLorebook;
        }
        if (currentState?.minTokens !== undefined && currentState?.minTokens !== null && currentState?.minTokens !== '' && Number.isFinite(Number(currentState.minTokens))) {
            collection.minTokens = Number(currentState.minTokens);
        }
        if (currentState?.maxTokens !== undefined && currentState?.maxTokens !== null && currentState?.maxTokens !== '' && Number.isFinite(Number(currentState.maxTokens))) {
            collection.maxTokens = Number(currentState.maxTokens);
        }
        if (currentState?.sort) {
            collection.sort = currentState.sort;
        }
        if (currentState?.rule) {
            collection.rule = currentState.rule;
        }

        if (confirmBtn) confirmBtn.disabled = true;
        try {
            if (typeof onSave === 'function') {
                await onSave(collection);
            }
            closeModal();
        } catch (err) {
            if (errorEl) errorEl.textContent = err?.message || 'Could not save collection.';
            if (confirmBtn) confirmBtn.disabled = false;
        }
    }

    confirmBtn?.addEventListener('click', handleSave);
    nameInput?.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            handleSave();
        }
    });

    requestAnimationFrame(() => {
        modal.classList.add('visible');
        nameInput?.focus();
        nameInput?.select();
    });
}

export default {
    BUILT_IN_COLLECTIONS,
    evaluateCollection,
    formatRelativeTime,
    formatChatStatsDetails,
    formatChatStatsBadge,
    sortCharactersByChatActivity,
    openSaveCollectionModal,
};
