// Unified Update Dashboard
// Sweeps both local provider-linked character cards and locally tracked online lorebooks
// with bounded concurrency (3 at a time), live progress, Cancel support, filter tabs,
// changed-field badges, 1-click Review & Apply, and Update All Safe Lorebooks.

import CoreAPI from './core-api.js';
import ProviderRegistry from './providers/provider-registry.js';
import { checkSingleCharacter } from './card-updates.js';
import {
    checkLorebookUpdate,
    openLorebookUpdateModal,
    LOREBOOK_ADAPTERS,
} from './providers/online-lorebooks.js';

// ========================================
// PURE DIFF & SUMMARY HELPERS (ZERO-DOM)
// ========================================

const BASE_COMPARABLE_FIELDS = {
    name: 'Name',
    description: 'Description',
    personality: 'Personality',
    scenario: 'Scenario',
    first_mes: 'First Message',
    mes_example: 'Example Messages',
    system_prompt: 'System Prompt',
    post_history_instructions: 'Post History Instructions',
    creator_notes: 'Creator Notes',
    creator: 'Creator',
    tags: 'Tags',
    alternate_greetings: 'Alternate Greetings',
    nickname: 'Nickname',
    group_only_greetings: 'Group Only Greetings',
    'depth_prompt.prompt': "Character's Note",
    'depth_prompt.depth': "Character's Note Depth",
    'depth_prompt.role': "Character's Note Role",
    character_book: 'Embedded Lorebook',
    listing_name: 'Listing Name',
};

const ORDER_INSENSITIVE_FIELDS = new Set(['tags']);

function getNestedValue(obj, path) {
    return path.split('.').reduce((o, k) => o?.[k], obj);
}

function getFieldValue(data, field) {
    if (field.startsWith('depth_prompt.')) {
        const sub = field.slice('depth_prompt.'.length);
        const top = data?.depth_prompt?.[sub];
        if (top !== undefined) return top;
        return data?.extensions?.depth_prompt?.[sub];
    }
    return getNestedValue(data, field);
}

function normalizeComparableValue(value, field = '') {
    if (value === null || value === undefined) return '';
    if (Array.isArray(value)) {
        if (value.length === 0) return '';
        const caseInsensitive = ORDER_INSENSITIVE_FIELDS.has(field);
        const normalized = value.map(v =>
            typeof v === 'string'
                ? (caseInsensitive ? v.replace(/\r\n/g, '\n').trim().toLowerCase() : v.replace(/\r\n/g, '\n').trim())
                : JSON.stringify(v)
        );
        if (caseInsensitive) {
            normalized.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
        }
        return JSON.stringify(normalized);
    }
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value).replace(/\r\n/g, '\n').trim();
}

function normalizeLorebookEntries(book) {
    if (!book || typeof book !== 'object') return [];
    const raw = Array.isArray(book.entries)
        ? book.entries
        : (book.entries && typeof book.entries === 'object' ? Object.values(book.entries) : []);
    return raw
        .filter(e => e && typeof e === 'object')
        .map(e => ({
            keys: (Array.isArray(e.keys) ? e.keys : (Array.isArray(e.key) ? e.key : [])).map(k => String(k || '').trim()).filter(Boolean).sort(),
            content: String(e.content || '').replace(/\r\n/g, '\n').trim(),
            comment: String(e.comment || e.name || '').trim(),
            enabled: e.enabled !== false && e.disable !== true,
        }))
        .sort((a, b) => `${a.comment}|${a.keys.join(',')}`.localeCompare(`${b.comment}|${b.keys.join(',')}`));
}

/**
 * Compare a local character card against a fetched remote card using the same
 * field contract as `card-updates.js`.
 * @param {Object} localData
 * @param {Object} remoteCard
 * @param {Object} [provider]
 * @returns {Array<{ field: string, label: string }>}
 */
export function computeChangedCardFields(localData, remoteCard, provider = null) {
    if (!localData || !remoteCard) return [];
    const remoteData = remoteCard.data || remoteCard;
    const fields = { ...BASE_COMPARABLE_FIELDS };
    const extraFields = provider?.getComparableFields?.() || [];
    for (const f of extraFields) {
        if (f?.path) fields[f.path] = f.label || f.path;
    }

    const changed = [];
    for (const [field, label] of Object.entries(fields)) {
        if (remoteCard._unavailableFields?.has?.(field)) continue;

        if (field === 'listing_name') {
            const remoteListingName = remoteCard._listingName || '';
            if (!remoteListingName) continue;
            const localListingName = CoreAPI.getListingNameFromExtensions?.({ data: localData }) || '';
            if (normalizeComparableValue(localListingName) !== normalizeComparableValue(remoteListingName)) {
                changed.push({ field, label });
            }
            continue;
        }

        const localValue = getFieldValue(localData, field);
        const remoteValue = getFieldValue(remoteData, field);

        if (field === 'character_book') {
            if (remoteCard._lorebookUnavailable) continue;
            const localEntries = normalizeLorebookEntries(localValue);
            const remoteEntries = normalizeLorebookEntries(remoteValue);
            if (localEntries.length === 0 && remoteEntries.length === 0) continue;
            if (JSON.stringify(localEntries) !== JSON.stringify(remoteEntries)) {
                changed.push({ field, label });
            }
            continue;
        }

        const normLocal = normalizeComparableValue(localValue, field);
        const normRemote = normalizeComparableValue(remoteValue, field);
        if (normLocal !== normRemote) {
            changed.push({ field, label });
        }
    }
    return changed;
}

function itemHasUpdate(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.status === 'has-updates') return true;
    if (item.hasUpdates === true) return true;
    if (Array.isArray(item.changedFields) && item.changedFields.length > 0 && item.status !== 'applied') return true;
    if (Array.isArray(item.diffs) && item.diffs.length > 0 && item.status !== 'applied') return true;
    if (item.diff?.hasChanges === true && item.status !== 'applied') return true;
    return false;
}

function itemHasError(item) {
    if (!item || typeof item !== 'object') return false;
    if (item.status === 'error' || item.status === 'unavailable') return true;
    return Boolean(item.error);
}

/**
 * Summarize the results of a unified card + lorebook update sweep.
 * @param {Array<Object>} cardUpdates
 * @param {Array<Object>} lorebookUpdates
 * @returns {{ totalChecked: number, cardsWithUpdates: number, lorebooksWithUpdates: number, errors: number }}
 */
export function summarizeUpdateSweep(cardUpdates = [], lorebookUpdates = []) {
    const cards = Array.isArray(cardUpdates) ? cardUpdates : [];
    const books = Array.isArray(lorebookUpdates) ? lorebookUpdates : [];

    let cardsWithUpdates = 0;
    let lorebooksWithUpdates = 0;
    let errors = 0;

    for (const c of cards) {
        if (itemHasError(c)) errors++;
        else if (itemHasUpdate(c)) cardsWithUpdates++;
    }
    for (const b of books) {
        if (itemHasError(b)) errors++;
        else if (itemHasUpdate(b)) lorebooksWithUpdates++;
    }

    return {
        totalChecked: cards.length + books.length,
        cardsWithUpdates,
        lorebooksWithUpdates,
        errors,
    };
}

// ========================================
// SAFE LOREBOOK APPLY HELPER
// ========================================

function extractEntriesArray(worldData) {
    if (!worldData || typeof worldData !== 'object') return [];
    const entries = worldData.entries;
    if (Array.isArray(entries)) return entries.filter(e => e && typeof e === 'object');
    if (entries && typeof entries === 'object') return Object.values(entries).filter(e => e && typeof e === 'object');
    return [];
}

function normalizeEntryComment(entry) {
    return String(entry?.comment || entry?.name || '').trim().toLowerCase();
}

function primaryKeySignature(entry) {
    const keys = Array.isArray(entry?.key)
        ? entry.key
        : (Array.isArray(entry?.keys) ? entry.keys : []);
    return keys.map(k => String(k || '').trim().toLowerCase()).filter(Boolean).sort().join('|');
}

function findEntryKeyInMap(entriesMap, targetEntry) {
    if (!entriesMap || typeof entriesMap !== 'object' || !targetEntry) return null;
    const targetComment = normalizeEntryComment(targetEntry);
    const targetKeys = primaryKeySignature(targetEntry);
    for (const [k, e] of Object.entries(entriesMap)) {
        if (!e || typeof e !== 'object') continue;
        if (targetEntry.uid != null && e.uid != null && String(e.uid) === String(targetEntry.uid)) return k;
    }
    for (const [k, e] of Object.entries(entriesMap)) {
        if (!e || typeof e !== 'object') continue;
        if (targetComment && normalizeEntryComment(e) === targetComment && (!targetKeys || primaryKeySignature(e) === targetKeys)) {
            return k;
        }
    }
    for (const [k, e] of Object.entries(entriesMap)) {
        if (!e || typeof e !== 'object') continue;
        if (targetComment && normalizeEntryComment(e) === targetComment) return k;
        if (targetKeys && primaryKeySignature(e) === targetKeys) return k;
    }
    return null;
}

async function applySafeLorebookUpdate(item) {
    const { worldName, localData, diff, source } = item;
    if (!localData || !diff?.hasChanges) return false;
    if ((diff.removed?.length || 0) > 0) return false;

    const merged = JSON.parse(JSON.stringify(localData));
    if (!merged.entries || typeof merged.entries !== 'object' || Array.isArray(merged.entries)) {
        const rebuilt = {};
        extractEntriesArray(localData).forEach((e, i) => { rebuilt[String(e.uid ?? i)] = e; });
        merged.entries = rebuilt;
    }

    const existingNums = Object.keys(merged.entries).map(Number).filter(n => Number.isFinite(n));
    let nextUid = existingNums.length ? Math.max(...existingNums) + 1 : 0;

    for (const m of (diff.modified || [])) {
        const key = findEntryKeyInMap(merged.entries, m.local);
        if (key !== null) {
            const existing = merged.entries[key];
            const keepUid = Number.isFinite(Number(existing.uid)) ? Number(existing.uid) : Number(key);
            merged.entries[key] = {
                ...existing,
                ...m.remote,
                uid: Number.isFinite(keepUid) ? keepUid : existing.uid,
                displayIndex: existing.displayIndex ?? keepUid,
            };
        } else {
            const uid = nextUid++;
            merged.entries[String(uid)] = { ...m.remote, uid, displayIndex: uid };
        }
    }

    for (const entry of (diff.added || [])) {
        const uid = nextUid++;
        merged.entries[String(uid)] = { ...entry, uid, displayIndex: uid };
    }

    merged.extensions = {
        ...(merged.extensions && typeof merged.extensions === 'object' ? merged.extensions : {}),
        character_library_source: {
            ...(merged.extensions?.character_library_source || source || {}),
            updatedAt: new Date().toISOString(),
        },
    };

    const saveFn = (typeof window !== 'undefined' && typeof window.saveWorldInfoData === 'function')
        ? window.saveWorldInfoData
        : CoreAPI.saveWorldInfoData;
    if (typeof saveFn !== 'function') {
        throw new Error('SillyTavern World Info save API is not available');
    }
    const ok = await saveFn(worldName, merged);
    if (!ok) throw new Error(`Failed to save "${worldName}"`);

    try {
        const host = (typeof window !== 'undefined' && window.parent && window.parent !== window) ? window.parent : window;
        await host?.SillyTavern?.getContext?.()?.updateWorldInfoList?.();
    } catch { /* non-fatal */ }

    item.localData = merged;
    item.status = 'applied';
    return true;
}

// ========================================
// DASHBOARD STATE & STYLES
// ========================================

const SWEEP_CONCURRENCY = 3;

const state = {
    gen: 0,
    running: false,
    applyingSafe: false,
    cancelled: false,
    controller: null,
    activeTab: 'all', // 'all' | 'cards' | 'lorebooks'
    totalTargets: 0,
    completedCount: 0,
    phaseLabel: '',
    cardResults: [],
    lorebookResults: [],
};

function esc(str) {
    return CoreAPI.escapeHtml
        ? CoreAPI.escapeHtml(String(str ?? ''))
        : String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function injectStyles() {
    if (typeof document === 'undefined' || document.getElementById('clUpdateDashboardStyles')) return;
    const style = document.createElement('style');
    style.id = 'clUpdateDashboardStyles';
    style.textContent = `
        #updateDashboardModal.modal-overlay {
            position: fixed; inset: 0; z-index: 10600;
            background: rgba(6, 10, 18, 0.78); backdrop-filter: blur(8px);
            display: flex; align-items: center; justify-content: center; padding: 16px;
        }
        #updateDashboardModal.hidden { display: none !important; }
        .ud-shell {
            width: min(980px, 96vw); height: min(820px, 90vh);
            display: flex; flex-direction: column; overflow: hidden;
            background: rgba(16, 20, 32, 0.97); border: 1px solid var(--glass-border, rgba(255,255,255,0.14));
            border-radius: 16px; box-shadow: 0 24px 64px rgba(0,0,0,0.65); color: var(--text-primary, #f1f5f9);
        }
        .ud-header {
            display: flex; align-items: center; justify-content: space-between; gap: 12px;
            padding: 14px 18px; border-bottom: 1px solid var(--glass-border, rgba(255,255,255,0.1));
        }
        .ud-header h3 { margin: 0; font-size: 1.05rem; font-weight: 600; display: flex; align-items: center; gap: 8px; }
        .ud-header h3 i { color: var(--accent, #8b5cf6); }
        .ud-header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .ud-progress-panel {
            padding: 12px 18px; border-bottom: 1px solid var(--glass-border, rgba(255,255,255,0.08));
            background: rgba(0,0,0,0.18); display: flex; flex-direction: column; gap: 8px;
        }
        .ud-progress-top { display: flex; align-items: center; justify-content: space-between; gap: 10px; font-size: 0.82rem; color: #cbd5e1; }
        .ud-progress-track { width: 100%; height: 7px; border-radius: 999px; background: rgba(255,255,255,0.09); overflow: hidden; }
        .ud-progress-fill { height: 100%; width: 0%; border-radius: 999px; background: linear-gradient(90deg, var(--accent, #8b5cf6), #38bdf8); transition: width 0.2s ease; }
        .ud-stats-row { display: flex; flex-wrap: wrap; gap: 8px; font-size: 0.76rem; }
        .ud-stat-pill {
            display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px;
            background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.1); color: #cbd5e1;
        }
        .ud-stat-pill.updates { color: #86efac; border-color: rgba(74,222,128,0.35); background: rgba(22,163,74,0.14); }
        .ud-stat-pill.errors { color: #fca5a5; border-color: rgba(248,113,113,0.35); background: rgba(239,68,68,0.14); }
        .ud-tabs {
            display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap;
            padding: 10px 18px; border-bottom: 1px solid var(--glass-border, rgba(255,255,255,0.08));
        }
        .ud-tab-group { display: flex; gap: 6px; flex-wrap: wrap; }
        .ud-tab-btn {
            display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 9px;
            border: 1px solid rgba(255,255,255,0.12); background: rgba(255,255,255,0.05);
            color: #cbd5e1; font-size: 0.8rem; font-weight: 500; cursor: pointer;
        }
        .ud-tab-btn.active {
            background: rgba(var(--accent-rgb, 139, 92, 246), 0.28);
            border-color: rgba(var(--accent-rgb, 139, 92, 246), 0.7); color: #fff;
        }
        .ud-tab-count { font-size: 0.72rem; padding: 0 6px; border-radius: 999px; background: rgba(0,0,0,0.32); }
        .ud-list { flex: 1; overflow-y: auto; padding: 12px 18px; display: flex; flex-direction: column; gap: 9px; }
        .ud-row {
            display: flex; align-items: center; gap: 12px; padding: 10px 12px; border-radius: 12px;
            background: rgba(255,255,255,0.04); border: 1px solid rgba(255,255,255,0.1);
        }
        .ud-row.status-applied { border-color: rgba(74,222,128,0.38); background: rgba(22,163,74,0.09); }
        .ud-row.status-error { border-color: rgba(248,113,113,0.32); background: rgba(239,68,68,0.07); }
        .ud-avatar {
            width: 44px; height: 44px; border-radius: 10px; flex-shrink: 0; overflow: hidden;
            background: rgba(0,0,0,0.35); display: flex; align-items: center; justify-content: center;
            color: #a78bfa; font-size: 1.15rem;
        }
        .ud-avatar img { width: 100%; height: 100%; object-fit: cover; object-position: top center; }
        .ud-row-main { flex: 1; min-width: 0; display: flex; flex-direction: column; gap: 4px; }
        .ud-row-title-line { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
        .ud-row-name { font-weight: 600; font-size: 0.9rem; color: #f8fafc; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .ud-kind-pill {
            font-size: 0.68rem; font-weight: 600; padding: 1px 7px; border-radius: 999px;
            background: rgba(255,255,255,0.08); color: #cbd5e1;
        }
        .ud-kind-pill.lorebook { background: rgba(56,189,248,0.16); color: #7dd3fc; }
        .ud-kind-pill.card { background: rgba(167,139,250,0.16); color: #ddd6fe; }
        .ud-badges { display: flex; flex-wrap: wrap; gap: 5px; }
        .ud-field-badge {
            font-size: 0.72rem; padding: 2px 7px; border-radius: 6px;
            background: rgba(139,92,246,0.16); border: 1px solid rgba(139,92,246,0.34); color: #e9d5ff;
        }
        .ud-field-badge.added { background: rgba(22,163,74,0.16); border-color: rgba(74,222,128,0.35); color: #bbf7d0; }
        .ud-field-badge.modified { background: rgba(245,158,11,0.16); border-color: rgba(251,191,36,0.38); color: #fde68a; }
        .ud-field-badge.removed { background: rgba(239,68,68,0.16); border-color: rgba(248,113,113,0.4); color: #fecaca; }
        .ud-field-badge.safe { background: rgba(14,165,233,0.16); border-color: rgba(56,189,248,0.4); color: #bae6fd; }
        .ud-row-actions { display: flex; align-items: center; gap: 8px; flex-shrink: 0; }
        .ud-btn {
            display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border-radius: 9px;
            font-size: 0.78rem; font-weight: 600; cursor: pointer;
            border: 1px solid rgba(255,255,255,0.16); background: rgba(255,255,255,0.08); color: #f8fafc;
        }
        .ud-btn:hover:not(:disabled) { background: rgba(255,255,255,0.15); }
        .ud-btn:disabled { opacity: 0.45; cursor: not-allowed; }
        .ud-btn.primary {
            background: rgba(var(--accent-rgb, 139, 92, 246), 0.3);
            border-color: rgba(var(--accent-rgb, 139, 92, 246), 0.7);
        }
        .ud-btn.safe {
            background: rgba(22, 163, 74, 0.25);
            border-color: rgba(74, 222, 128, 0.55); color: #dcfce7;
        }
        .ud-empty {
            padding: 48px 20px; text-align: center; color: var(--text-muted, #94a3b8);
            display: flex; flex-direction: column; align-items: center; gap: 10px;
        }
        .ud-empty i { font-size: 2rem; opacity: 0.5; }
    `;
    document.head.appendChild(style);
}

function ensureModal() {
    if (typeof document === 'undefined') return null;
    injectStyles();
    let modal = document.getElementById('updateDashboardModal');
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = 'updateDashboardModal';
    modal.className = 'modal-overlay hidden';
    modal.innerHTML = `
        <div class="ud-shell" role="dialog" aria-modal="true" aria-labelledby="udModalTitle">
            <div class="ud-header">
                <h3 id="udModalTitle"><i class="fa-solid fa-arrows-rotate"></i> Unified Update Dashboard</h3>
                <div class="ud-header-actions">
                    <button type="button" class="ud-btn safe" id="udApplySafeLorebooksBtn" disabled title="Apply all lorebook updates that have no entry removals">
                        <i class="fa-solid fa-bolt"></i> <span>Update All Safe Lorebooks</span>
                    </button>
                    <button type="button" class="ud-btn" id="udCancelOrRescanBtn">
                        <i class="fa-solid fa-stop"></i> <span>Cancel</span>
                    </button>
                    <button type="button" class="ud-btn" id="udCloseBtn" title="Close">
                        <i class="fa-solid fa-xmark"></i>
                    </button>
                </div>
            </div>
            <div class="ud-progress-panel">
                <div class="ud-progress-top">
                    <span id="udProgressLabel">Preparing update sweep...</span>
                    <span id="udProgressPct">0%</span>
                </div>
                <div class="ud-progress-track">
                    <div class="ud-progress-fill" id="udProgressFill"></div>
                </div>
                <div class="ud-stats-row" id="udStatsRow"></div>
            </div>
            <div class="ud-tabs">
                <div class="ud-tab-group" id="udTabGroup">
                    <button type="button" class="ud-tab-btn active" data-ud-tab="all">
                        All Updates <span class="ud-tab-count" id="udCountAll">0</span>
                    </button>
                    <button type="button" class="ud-tab-btn" data-ud-tab="cards">
                        <i class="fa-solid fa-user"></i> Characters <span class="ud-tab-count" id="udCountCards">0</span>
                    </button>
                    <button type="button" class="ud-tab-btn" data-ud-tab="lorebooks">
                        <i class="fa-solid fa-book-atlas"></i> Lorebooks <span class="ud-tab-count" id="udCountLorebooks">0</span>
                    </button>
                </div>
            </div>
            <div class="ud-list" id="udList"></div>
        </div>
    `;

    document.body.appendChild(modal);

    let downOnBackdrop = false;
    modal.addEventListener('mousedown', (e) => { downOnBackdrop = (e.target === modal); });
    modal.addEventListener('click', (e) => {
        if (downOnBackdrop && e.target === modal) closeUpdateDashboardModal();
        downOnBackdrop = false;
    });

    document.getElementById('udCloseBtn')?.addEventListener('click', closeUpdateDashboardModal);

    document.getElementById('udCancelOrRescanBtn')?.addEventListener('click', () => {
        if (state.running) {
            state.cancelled = true;
            try { state.controller?.abort(); } catch { /* ignore */ }
            state.phaseLabel = 'Cancelling sweep...';
            renderDashboard();
        } else {
            runUnifiedSweep();
        }
    });

    document.getElementById('udApplySafeLorebooksBtn')?.addEventListener('click', () => {
        runApplyAllSafeLorebooks();
    });

    document.getElementById('udTabGroup')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ud-tab]');
        if (!btn) return;
        state.activeTab = btn.dataset.udTab || 'all';
        renderDashboard();
    });

    document.getElementById('udList')?.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-ud-review]');
        if (!btn) return;
        const kind = btn.dataset.udKind;
        const id = btn.dataset.udReview;
        if (kind === 'card') {
            const item = state.cardResults.find(c => c.id === id);
            if (item?.char) {
                checkSingleCharacter(item.char);
            }
        } else if (kind === 'lorebook') {
            const item = state.lorebookResults.find(b => b.id === id);
            if (item) {
                openLorebookUpdateModal(item.worldName, item.localData, (updatedData) => {
                    if (updatedData) item.localData = updatedData;
                    item.status = 'applied';
                    renderDashboard();
                });
            }
        }
    });

    window.registerOverlay?.({
        id: 'updateDashboardModal',
        tier: 6,
        close: () => closeUpdateDashboardModal(),
        visible: (el) => !el.classList.contains('hidden'),
    });

    return modal;
}

function getSafeLorebookUpdates() {
    return state.lorebookResults.filter(
        b => b.status === 'has-updates' && b.diff?.hasChanges && (b.diff.removed?.length || 0) === 0
    );
}

function renderDashboard() {
    const summary = summarizeUpdateSweep(state.cardResults, state.lorebookResults);
    const totalUpdates = summary.cardsWithUpdates + summary.lorebooksWithUpdates;
    const safeBooks = getSafeLorebookUpdates();

    const pct = state.totalTargets > 0
        ? Math.min(100, Math.round((state.completedCount / state.totalTargets) * 100))
        : (state.running ? 0 : 100);

    const progressLabel = document.getElementById('udProgressLabel');
    const progressPct = document.getElementById('udProgressPct');
    const progressFill = document.getElementById('udProgressFill');
    const statsRow = document.getElementById('udStatsRow');
    const cancelBtn = document.getElementById('udCancelOrRescanBtn');
    const safeBtn = document.getElementById('udApplySafeLorebooksBtn');

    if (progressLabel) {
        if (state.running) {
            progressLabel.innerHTML = `<i class="fa-solid fa-spinner fa-spin"></i> ${esc(state.phaseLabel || `Checking ${state.completedCount} / ${state.totalTargets}...`)}`;
        } else if (state.cancelled) {
            progressLabel.textContent = `Sweep cancelled (${state.completedCount} / ${state.totalTargets} checked)`;
        } else {
            progressLabel.textContent = `Sweep complete — checked ${summary.totalChecked} item${summary.totalChecked === 1 ? '' : 's'}`;
        }
    }
    if (progressPct) progressPct.textContent = `${pct}%`;
    if (progressFill) progressFill.style.width = `${pct}%`;

    if (statsRow) {
        statsRow.innerHTML = `
            <span class="ud-stat-pill">Checked: <strong>${summary.totalChecked}</strong></span>
            <span class="ud-stat-pill${summary.cardsWithUpdates > 0 ? ' updates' : ''}">Characters w/ updates: <strong>${summary.cardsWithUpdates}</strong></span>
            <span class="ud-stat-pill${summary.lorebooksWithUpdates > 0 ? ' updates' : ''}">Lorebooks w/ updates: <strong>${summary.lorebooksWithUpdates}</strong></span>
            ${summary.errors > 0 ? `<span class="ud-stat-pill errors">Errors: <strong>${summary.errors}</strong></span>` : ''}
        `;
    }

    if (cancelBtn) {
        cancelBtn.innerHTML = state.running
            ? '<i class="fa-solid fa-stop"></i> <span>Cancel</span>'
            : '<i class="fa-solid fa-rotate"></i> <span>Re-Scan</span>';
    }

    if (safeBtn) {
        safeBtn.disabled = state.applyingSafe || safeBooks.length === 0;
        safeBtn.innerHTML = state.applyingSafe
            ? '<i class="fa-solid fa-spinner fa-spin"></i> <span>Updating Safe Lorebooks...</span>'
            : `<i class="fa-solid fa-bolt"></i> <span>Update All Safe Lorebooks${safeBooks.length > 0 ? ` (${safeBooks.length})` : ''}</span>`;
    }

    const cAll = document.getElementById('udCountAll');
    const cCards = document.getElementById('udCountCards');
    const cBooks = document.getElementById('udCountLorebooks');
    if (cAll) cAll.textContent = String(totalUpdates);
    if (cCards) cCards.textContent = String(summary.cardsWithUpdates);
    if (cBooks) cBooks.textContent = String(summary.lorebooksWithUpdates);

    document.querySelectorAll('#udTabGroup .ud-tab-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.udTab === state.activeTab);
    });

    const listEl = document.getElementById('udList');
    if (!listEl) return;

    const cardRows = state.cardResults.filter(c => c.status === 'has-updates' || c.status === 'applied');
    const bookRows = state.lorebookResults.filter(b => b.status === 'has-updates' || b.status === 'applied');

    let visible = [];
    if (state.activeTab === 'cards') visible = cardRows;
    else if (state.activeTab === 'lorebooks') visible = bookRows;
    else visible = [...cardRows, ...bookRows];

    if (visible.length === 0) {
        if (state.running) {
            listEl.innerHTML = `
                <div class="ud-empty">
                    <i class="fa-solid fa-spinner fa-spin"></i>
                    <div>Sweeping linked characters and online lorebooks...</div>
                </div>
            `;
            return;
        }
        const emptyMsg = state.totalTargets === 0
            ? 'No provider-linked characters or online-tracked lorebooks were found in your library.'
            : 'Everything checked in this tab is up to date!';
        listEl.innerHTML = `
            <div class="ud-empty">
                <i class="fa-solid fa-circle-check" style="color:#4ade80;opacity:0.8;"></i>
                <div>${esc(emptyMsg)}</div>
            </div>
        `;
        return;
    }

    listEl.innerHTML = visible.map(item => {
        if (item.kind === 'card') {
            const avatarUrl = item.avatar ? `/characters/${encodeURIComponent(item.avatar)}` : '/img/ai4.png';
            const badges = (item.changedFields || []).slice(0, 6).map(f =>
                `<span class="ud-field-badge">${esc(f.label)}</span>`
            ).join('');
            const moreCount = Math.max(0, (item.changedFields?.length || 0) - 6);
            const applied = item.status === 'applied';
            return `
                <div class="ud-row status-${esc(item.status)}">
                    <div class="ud-avatar">
                        <img src="${esc(avatarUrl)}" alt="${esc(item.name)}" loading="lazy" onerror="this.src='/img/ai4.png'">
                    </div>
                    <div class="ud-row-main">
                        <div class="ud-row-title-line">
                            <span class="ud-row-name">${esc(item.name)}</span>
                            <span class="ud-kind-pill card">Character · ${esc(item.providerName)}</span>
                        </div>
                        <div class="ud-badges">
                            ${badges}
                            ${moreCount > 0 ? `<span class="ud-field-badge">+${moreCount} more</span>` : ''}
                        </div>
                    </div>
                    <div class="ud-row-actions">
                        <button type="button" class="ud-btn primary" data-ud-kind="card" data-ud-review="${esc(item.id)}">
                            <i class="fa-solid fa-code-compare"></i> ${applied ? 'Review Again' : 'Review & Apply Update'}
                        </button>
                    </div>
                </div>
            `;
        }

        const diff = item.diff || { added: [], modified: [], removed: [] };
        const isSafe = (diff.removed?.length || 0) === 0;
        const applied = item.status === 'applied';
        const badges = [];
        if (diff.added?.length) badges.push(`<span class="ud-field-badge added">+${diff.added.length} added</span>`);
        if (diff.modified?.length) badges.push(`<span class="ud-field-badge modified">~${diff.modified.length} modified</span>`);
        if (diff.removed?.length) badges.push(`<span class="ud-field-badge removed">-${diff.removed.length} removed</span>`);
        if (isSafe && !applied) badges.push('<span class="ud-field-badge safe">Safe update</span>');
        if (applied) badges.push('<span class="ud-field-badge added"><i class="fa-solid fa-check"></i> Applied</span>');

        return `
            <div class="ud-row status-${esc(item.status)}">
                <div class="ud-avatar"><i class="fa-solid fa-book-atlas"></i></div>
                <div class="ud-row-main">
                    <div class="ud-row-title-line">
                        <span class="ud-row-name">${esc(item.worldName)}</span>
                        <span class="ud-kind-pill lorebook">Lorebook · ${esc(item.providerName)}</span>
                    </div>
                    <div class="ud-badges">${badges.join('')}</div>
                </div>
                <div class="ud-row-actions">
                    <button type="button" class="ud-btn primary" data-ud-kind="lorebook" data-ud-review="${esc(item.id)}">
                        <i class="fa-solid fa-code-compare"></i> ${applied ? 'Review Again' : 'Review & Apply Update'}
                    </button>
                </div>
            </div>
        `;
    }).join('');
}

// ========================================
// SWEEP EXECUTION (CONCURRENCY = 3)
// ========================================

async function discoverTrackedLorebooks(signal) {
    const listFn = (typeof window !== 'undefined' && typeof window.listWorldInfoFiles === 'function')
        ? window.listWorldInfoFiles
        : CoreAPI.listWorldInfoFiles;
    const getFn = (typeof window !== 'undefined' && typeof window.getWorldInfoData === 'function')
        ? window.getWorldInfoData
        : CoreAPI.getWorldInfoData;

    if (typeof listFn !== 'function' || typeof getFn !== 'function') return [];
    let files = [];
    try {
        files = await listFn();
    } catch {
        return [];
    }
    if (!Array.isArray(files) || files.length === 0) return [];

    const tracked = [];
    let idx = 0;
    const worker = async () => {
        while (idx < files.length) {
            if (signal?.aborted) return;
            const entry = files[idx++];
            const fileId = typeof entry === 'string' ? entry : entry?.file_id;
            if (!fileId) continue;
            try {
                const data = await getFn(fileId);
                const src = data?.extensions?.character_library_source;
                if (src?.provider && src.id != null && src.id !== '') {
                    tracked.push({ worldName: fileId, localData: data, source: src });
                }
            } catch { /* skip unreadable world file */ }
        }
    };
    await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
    return tracked;
}

async function checkLinkedCardTask(entry, signal) {
    const { char, provider, linkInfo } = entry;
    const name = CoreAPI.getCharacterName?.(char) || char?.name || char?.avatar || 'Unknown';
    const providerId = provider?.id || linkInfo?.providerId || '';
    const providerName = provider?.name || providerId || 'Online';

    if (CoreAPI.isUpdateLocked?.(char)) {
        return {
            kind: 'card',
            id: char.avatar,
            name,
            avatar: char.avatar,
            char,
            providerId,
            providerName,
            linkInfo,
            status: 'locked',
            changedFields: [],
            error: null,
        };
    }

    try {
        await CoreAPI.hydrateCharacter?.(char);
        if (signal?.aborted) return null;

        if (typeof provider.refreshRemoteData === 'function') {
            try {
                await provider.refreshRemoteData(linkInfo, { signal });
            } catch { /* non-fatal */ }
        }
        if (signal?.aborted) return null;

        const rawRemote = await provider.fetchRemoteCard(linkInfo);
        if (signal?.aborted) return null;

        if (!rawRemote) {
            return {
                kind: 'card',
                id: char.avatar,
                name,
                avatar: char.avatar,
                char,
                providerId,
                providerName,
                linkInfo,
                status: 'unavailable',
                changedFields: [],
                error: 'Removed or private',
            };
        }

        // Apply user's tag aliases before diffing, matching card-updates.js
        if (typeof CoreAPI.applyTagAliases === 'function') {
            if (Array.isArray(rawRemote.data?.tags)) {
                rawRemote.data.tags = CoreAPI.applyTagAliases(rawRemote.data.tags);
            } else if (Array.isArray(rawRemote.tags)) {
                rawRemote.tags = CoreAPI.applyTagAliases(rawRemote.tags);
            }
        }

        const localData = char.data || char;
        const changedFields = computeChangedCardFields(localData, rawRemote, provider);
        return {
            kind: 'card',
            id: char.avatar,
            name,
            avatar: char.avatar,
            char,
            providerId,
            providerName,
            linkInfo,
            remoteCard: rawRemote,
            status: changedFields.length > 0 ? 'has-updates' : 'up-to-date',
            changedFields,
            error: null,
        };
    } catch (err) {
        return {
            kind: 'card',
            id: char.avatar,
            name,
            avatar: char.avatar,
            char,
            providerId,
            providerName,
            linkInfo,
            status: 'error',
            changedFields: [],
            error: err?.message || String(err || 'Check failed'),
        };
    }
}

async function checkLorebookTask(entry, signal) {
    const { worldName, localData, source } = entry;
    const providerId = source?.provider || '';
    const providerName = LOREBOOK_ADAPTERS?.[providerId]?.name || providerId || 'Online';
    if (signal?.aborted) return null;

    try {
        const res = await checkLorebookUpdate(worldName, localData);
        if (signal?.aborted) return null;
        if (res.remoteBook?._entryCount === 0 && res.remoteBook?._lockedNotice) {
            return {
                kind: 'lorebook',
                id: worldName,
                worldName,
                name: worldName,
                localData,
                source,
                providerId,
                providerName,
                status: 'error',
                diff: res.diff,
                remoteBook: res.remoteBook,
                error: res.remoteBook._lockedNotice,
            };
        }
        return {
            kind: 'lorebook',
            id: worldName,
            worldName,
            name: worldName,
            localData,
            source,
            providerId,
            providerName,
            status: res.diff?.hasChanges ? 'has-updates' : 'up-to-date',
            diff: res.diff,
            remoteBook: res.remoteBook,
            error: null,
        };
    } catch (err) {
        return {
            kind: 'lorebook',
            id: worldName,
            worldName,
            name: worldName,
            localData,
            source,
            providerId,
            providerName,
            status: 'error',
            diff: null,
            error: err?.message || String(err || 'Check failed'),
        };
    }
}

async function runUnifiedSweep() {
    try { state.controller?.abort(); } catch { /* ignore */ }
    const controller = new AbortController();
    state.controller = controller;
    const gen = ++state.gen;
    state.running = true;
    state.cancelled = false;
    state.cardResults = [];
    state.lorebookResults = [];
    state.completedCount = 0;
    state.totalTargets = 0;
    state.phaseLabel = 'Discovering linked characters and tracked lorebooks...';
    renderDashboard();

    const allChars = CoreAPI.getAllCharacters?.() || [];
    const registry = ProviderRegistry || (typeof window !== 'undefined' ? window.ProviderRegistry : null);
    const linkedCards = registry?.getAllLinkedCharacters
        ? registry.getAllLinkedCharacters(allChars)
        : (CoreAPI.getAllLinkedCharacters?.() || []);

    const trackedLorebooks = await discoverTrackedLorebooks(controller.signal);
    if (gen !== state.gen || controller.signal.aborted) {
        state.running = false;
        renderDashboard();
        return;
    }

    const workQueue = [
        ...linkedCards.map(entry => ({ kind: 'card', entry })),
        ...trackedLorebooks.map(entry => ({ kind: 'lorebook', entry })),
    ];

    state.totalTargets = workQueue.length;
    state.phaseLabel = `Checking 0 / ${workQueue.length} (${linkedCards.length} cards, ${trackedLorebooks.length} lorebooks)...`;
    renderDashboard();

    if (workQueue.length === 0) {
        state.running = false;
        renderDashboard();
        return;
    }

    let nextIdx = 0;
    const worker = async () => {
        while (nextIdx < workQueue.length) {
            if (gen !== state.gen || controller.signal.aborted || state.cancelled) return;
            const task = workQueue[nextIdx++];
            const result = task.kind === 'card'
                ? await checkLinkedCardTask(task.entry, controller.signal)
                : await checkLorebookTask(task.entry, controller.signal);

            if (gen !== state.gen || controller.signal.aborted) return;
            if (result) {
                if (result.kind === 'card') state.cardResults.push(result);
                else state.lorebookResults.push(result);
            }
            state.completedCount++;
            state.phaseLabel = `Checked ${state.completedCount} / ${state.totalTargets}...`;
            renderDashboard();
        }
    };

    await Promise.all(
        Array.from({ length: Math.min(SWEEP_CONCURRENCY, workQueue.length) }, worker)
    );

    if (gen === state.gen) {
        state.running = false;
        renderDashboard();
    }
}

async function runApplyAllSafeLorebooks() {
    if (state.applyingSafe) return;
    const safeBooks = getSafeLorebookUpdates();
    if (safeBooks.length === 0) return;

    state.applyingSafe = true;
    renderDashboard();

    let applied = 0;
    let failed = 0;
    for (const item of safeBooks) {
        try {
            const ok = await applySafeLorebookUpdate(item);
            if (ok) applied++;
            else failed++;
        } catch (err) {
            console.error('[UpdateDashboard] Failed to apply safe lorebook update:', item.worldName, err);
            failed++;
        }
        renderDashboard();
    }

    state.applyingSafe = false;
    renderDashboard();

    if (applied > 0) {
        CoreAPI.showToast?.(
            `Updated ${applied} safe lorebook${applied === 1 ? '' : 's'}${failed ? ` (${failed} failed)` : ''}`,
            failed ? 'warning' : 'success',
            5000,
        );
    } else if (failed > 0) {
        CoreAPI.showToast?.(`Failed to update ${failed} lorebook${failed === 1 ? '' : 's'}`, 'error', 5000);
    }
}

// ========================================
// PUBLIC ENTRYPOINTS
// ========================================

export function openUpdateDashboardModal() {
    const modal = ensureModal();
    if (!modal) return;
    modal.classList.remove('hidden');
    window.pushOverlayGuard?.();
    runUnifiedSweep();
}

export function closeUpdateDashboardModal() {
    state.gen++;
    state.running = false;
    state.cancelled = true;
    try { state.controller?.abort(); } catch { /* ignore */ }
    document.getElementById('updateDashboardModal')?.classList.add('hidden');
}

if (typeof window !== 'undefined') {
    window.openUpdateDashboardModal = openUpdateDashboardModal;
    window.closeUpdateDashboardModal = closeUpdateDashboardModal;
}
