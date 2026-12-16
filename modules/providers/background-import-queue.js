// Background Import Queue
// Lets users queue character cards or lorebooks for non-blocking background download
// while continuing to search, browse, or switch providers.
// Supports exponential-backoff auto-retry for transient errors and localStorage
// persistence across page reloads.

import CoreAPI from '../core-api.js';

const PROVIDER_DELAY_MS = {
    botbooru: 3000,
    janitorai: 2000,
    datacat: 1000,
};

export const BG_QUEUE_STORAGE_KEY = 'cl_bg_import_queue_v1';
const MAX_PERSISTED_ITEMS = 50;

/**
 * Determine whether an error or failure message represents a transient condition
 * (rate limit, timeout, 5xx gateway error, or network hiccup) eligible for auto-retry.
 * @param {Error|string|Object} err
 * @returns {boolean}
 */
export function isTransientDownloadError(err) {
    if (!err) return false;
    const status = Number(err.status ?? err.httpStatus ?? 0);
    if (status === 408 || status === 429 || (status >= 500 && status <= 599)) return true;
    const msg = String(err.message || err || '');
    return /\b(408|429|500|502|503|504)\b|rate.?limit|too many requests|timeout|timed out|failed to fetch|networkerror|econnreset|socket|temporar|overloaded|try again|service unavailable/i.test(msg);
}

/**
 * Strip oversized or non-JSON-serializable properties before saving a job descriptor
 * to localStorage.
 * @param {any} descriptor
 * @returns {Object|null}
 */
export function sanitizeQueueDescriptor(descriptor) {
    if (!descriptor || typeof descriptor !== 'object') return null;
    try {
        const json = JSON.stringify(descriptor);
        // Guard against stuffing huge base64 PNGs into localStorage
        if (json.length > 24_000) {
            const slim = { ...descriptor };
            if (slim.raw && typeof slim.raw === 'object') {
                slim.raw = {
                    id: slim.raw.id ?? slim.id ?? null,
                    fullPath: slim.raw.fullPath || slim.raw.full_path || undefined,
                    path: slim.raw.path || undefined,
                    name: slim.raw.name || slim.name || undefined,
                    character_name: slim.raw.character_name || undefined,
                    primary_content_source_kind: slim.raw.primary_content_source_kind || undefined,
                };
            }
            const slimJson = JSON.stringify(slim);
            return slimJson.length <= 24_000 ? JSON.parse(slimJson) : null;
        }
        return JSON.parse(json);
    } catch {
        return null;
    }
}

/**
 * Pure testable background queue engine (zero DOM required).
 */
export class BackgroundImportQueue {
    constructor(options = {}) {
        this._delayFor = options.delayFor || ((pid) => PROVIDER_DELAY_MS[pid] ?? 250);
        this._sleep = options.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
        this._onUpdate = options.onUpdate || (() => {});
        this._onItemSuccess = options.onItemSuccess || null;
        this._onItemError = options.onItemError || null;
        this._isTransientError = options.isTransientError || isTransientDownloadError;
        this._maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : 3;
        this._baseBackoffMs = Number.isFinite(options.baseBackoffMs) ? options.baseBackoffMs : 2000;
        this._maxBackoffMs = Number.isFinite(options.maxBackoffMs) ? options.maxBackoffMs : 30000;
        this._storage = options.storage ?? null;
        this._storageKey = options.storageKey || BG_QUEUE_STORAGE_KEY;
        this._runners = new Map();
        this._items = [];
        this._running = false;
        this._seq = 0;
        this._lastProviderRun = new Map();
        this._restored = false;
    }

    get items() {
        return this._items;
    }

    /**
     * Register an async runner for rehydrated jobs of a given `kind` (e.g. 'card', 'lorebook').
     * @param {string} kind
     * @param {(descriptor: Object, item: Object) => Promise<Object>} runnerFn
     */
    registerRunner(kind, runnerFn) {
        if (!kind || typeof runnerFn !== 'function') return;
        this._runners.set(String(kind), runnerFn);
    }

    getSnapshot() {
        let queued = 0, running = 0, retrying = 0, done = 0, failed = 0, cancelled = 0;
        for (const it of this._items) {
            if (it.status === 'queued') queued++;
            else if (it.status === 'running') running++;
            else if (it.status === 'retrying') retrying++;
            else if (it.status === 'done') done++;
            else if (it.status === 'failed') failed++;
            else if (it.status === 'cancelled') cancelled++;
        }
        return {
            total: this._items.length,
            active: queued + running + retrying,
            queued,
            running,
            retrying,
            done,
            failed,
            cancelled,
            current: this._items.find(i => i.status === 'running' || i.status === 'retrying') || null,
            items: this._items.map(i => ({
                uid: i.uid,
                dedupeKey: i.dedupeKey,
                name: i.name,
                providerId: i.providerId,
                providerName: i.providerName,
                kind: i.kind,
                status: i.status,
                error: i.error,
                attempts: i.attempts,
                maxRetries: i.maxRetries,
                restored: Boolean(i.restored),
            })),
        };
    }

    enqueue(job) {
        const dedupeKey = job.dedupeKey || (job.id != null ? `${job.providerId || 'site'}:${job.kind || 'card'}:${job.id}` : null);
        if (dedupeKey) {
            const existing = this._items.find(
                i => i.dedupeKey === dedupeKey && (i.status === 'queued' || i.status === 'running' || i.status === 'retrying')
            );
            if (existing) {
                return { queued: false, duplicate: true, item: existing };
            }
        }
        const maxRetries = Number.isFinite(job.maxRetries) ? job.maxRetries : this._maxRetries;
        const item = {
            uid: `bg_${++this._seq}`,
            dedupeKey,
            id: job.id ?? null,
            name: String(job.name || 'Untitled'),
            providerId: String(job.providerId || ''),
            providerName: String(job.providerName || job.providerId || 'Online'),
            kind: job.kind || 'card',
            run: typeof job.run === 'function' ? job.run : null,
            descriptor: sanitizeQueueDescriptor(job.descriptor),
            onComplete: job.onComplete || null,
            status: job.status === 'failed' ? 'failed' : 'queued',
            error: job.error || null,
            attempts: Number(job.attempts) || 0,
            maxRetries,
            restored: Boolean(job.restored),
        };
        this._items.push(item);
        this._persist();
        this._emit();
        if (item.status === 'queued') {
            this._pump();
        }
        return { queued: true, duplicate: false, item };
    }

    cancelItem(uid) {
        const item = this._items.find(i => i.uid === uid);
        if (!item || (item.status !== 'queued' && item.status !== 'retrying')) return false;
        item.status = 'cancelled';
        item.error = null;
        this._persist();
        this._emit();
        return true;
    }

    cancelAllPending() {
        let count = 0;
        for (const item of this._items) {
            if (item.status === 'queued' || item.status === 'retrying') {
                item.status = 'cancelled';
                item.error = null;
                count++;
            }
        }
        if (count > 0) {
            this._persist();
            this._emit();
        }
        return count;
    }

    retryItem(uid) {
        const item = this._items.find(i => i.uid === uid);
        if (!item || (item.status !== 'failed' && item.status !== 'cancelled')) return false;
        item.status = 'queued';
        item.error = null;
        item.attempts = 0;
        this._persist();
        this._emit();
        this._pump();
        return true;
    }

    retryAllFailed() {
        let count = 0;
        for (const item of this._items) {
            if (item.status === 'failed') {
                item.status = 'queued';
                item.error = null;
                item.attempts = 0;
                count++;
            }
        }
        if (count > 0) {
            this._persist();
            this._emit();
            this._pump();
        }
        return count;
    }

    clearFinished() {
        const before = this._items.length;
        this._items = this._items.filter(i => i.status === 'queued' || i.status === 'running' || i.status === 'retrying');
        if (this._items.length !== before) {
            this._persist();
            this._emit();
        }
    }

    _persist() {
        const store = this._storage;
        if (!store || typeof store.setItem !== 'function') return;
        try {
            const persistable = this._items
                .filter(i => i.descriptor && (i.status === 'queued' || i.status === 'running' || i.status === 'retrying' || i.status === 'failed'))
                .slice(-MAX_PERSISTED_ITEMS)
                .map(i => ({
                    dedupeKey: i.dedupeKey,
                    id: i.id,
                    name: i.name,
                    providerId: i.providerId,
                    providerName: i.providerName,
                    kind: i.kind,
                    descriptor: i.descriptor,
                    status: i.status === 'failed' ? 'failed' : 'queued',
                    error: i.status === 'failed' ? i.error : null,
                }));
            if (persistable.length === 0) {
                store.removeItem?.(this._storageKey);
            } else {
                store.setItem(this._storageKey, JSON.stringify({ v: 1, savedAt: Date.now(), items: persistable }));
            }
        } catch { /* quota/private mode */ }
    }

    /**
     * Restore persisted pending/failed items from storage (idempotent unless `force: true`).
     * @returns {{ restored: number, queued: number, failed: number }}
     */
    restoreFromStorage({ force = false } = {}) {
        if (this._restored && !force) return { restored: 0, queued: 0, failed: 0 };
        this._restored = true;
        const store = this._storage;
        if (!store || typeof store.getItem !== 'function') return { restored: 0, queued: 0, failed: 0 };
        try {
            const raw = store.getItem(this._storageKey);
            if (!raw) return { restored: 0, queued: 0, failed: 0 };
            const parsed = JSON.parse(raw);
            const list = Array.isArray(parsed?.items) ? parsed.items : [];
            let restored = 0, queued = 0, failed = 0;
            for (const entry of list) {
                if (!entry?.descriptor) continue;
                const res = this.enqueue({
                    dedupeKey: entry.dedupeKey,
                    id: entry.id,
                    name: entry.name,
                    providerId: entry.providerId,
                    providerName: entry.providerName,
                    kind: entry.kind,
                    descriptor: entry.descriptor,
                    status: entry.status === 'failed' ? 'failed' : 'queued',
                    error: entry.status === 'failed' ? entry.error : null,
                    restored: true,
                });
                if (res.queued) {
                    restored++;
                    if (entry.status === 'failed') failed++;
                    else queued++;
                }
            }
            return { restored, queued, failed };
        } catch {
            return { restored: 0, queued: 0, failed: 0 };
        }
    }

    _emit() {
        try { this._onUpdate(this.getSnapshot()); } catch { /* ignore */ }
    }

    _computeBackoffMs(item, err) {
        if (Number.isFinite(err?.retryAfterMs) && err.retryAfterMs > 0) {
            return Math.min(this._maxBackoffMs, err.retryAfterMs);
        }
        const exp = this._baseBackoffMs * Math.pow(2, Math.max(0, item.attempts - 1));
        return Math.min(this._maxBackoffMs, exp);
    }

    async _executeItem(item) {
        if (typeof item.run === 'function') {
            return await item.run(item);
        }
        const runner = this._runners.get(item.kind);
        if (runner && item.descriptor) {
            return await runner(item.descriptor, item);
        }
        throw new Error(`No background runner registered for "${item.kind}"`);
    }

    async _pump() {
        if (this._running) return;
        this._running = true;
        try {
            for (;;) {
                const next = this._items.find(i => i.status === 'queued');
                if (!next) break;

                // Respect per-provider pacing between consecutive downloads from the same site
                const minGap = this._delayFor(next.providerId);
                const lastEnd = this._lastProviderRun.get(next.providerId) || 0;
                const waitMs = Math.max(0, minGap - (Date.now() - lastEnd));
                if (waitMs > 0) {
                    await this._sleep(waitMs);
                    if (next.status !== 'queued') continue;
                }

                next.status = 'running';
                next.attempts = (next.attempts || 0) + 1;
                next.error = null;
                this._persist();
                this._emit();

                try {
                    const result = await this._executeItem(next);
                    if (result && result.ok === false) {
                        const err = new Error(result.error || 'Download failed');
                        if (result.status != null) err.status = result.status;
                        if (result.retryAfterMs != null) err.retryAfterMs = result.retryAfterMs;
                        throw err;
                    }
                    next.status = 'done';
                    next.error = null;
                    this._lastProviderRun.set(next.providerId, Date.now());
                    this._persist();
                    if (next.onComplete) {
                        try { await next.onComplete(result); } catch { /* ignore */ }
                    }
                    if (this._onItemSuccess) {
                        try { await this._onItemSuccess(next, result); } catch { /* ignore */ }
                    }
                } catch (err) {
                    this._lastProviderRun.set(next.providerId, Date.now());
                    const canAutoRetry = next.attempts <= next.maxRetries && this._isTransientError(err);
                    if (canAutoRetry) {
                        const backoffMs = this._computeBackoffMs(next, err);
                        const secs = Math.max(1, Math.round(backoffMs / 1000));
                        next.status = 'retrying';
                        next.error = `Retry ${next.attempts}/${next.maxRetries} in ${secs}s (${err?.message || 'transient error'})`;
                        this._persist();
                        this._emit();
                        await this._sleep(backoffMs);
                        if (next.status === 'retrying') {
                            next.status = 'queued';
                            this._persist();
                            this._emit();
                        }
                        continue;
                    }

                    next.status = 'failed';
                    next.error = err?.message || String(err) || 'Download failed';
                    this._persist();
                    if (this._onItemError) {
                        try { this._onItemError(next, err); } catch { /* ignore */ }
                    }
                }
                this._emit();
            }
        } finally {
            this._running = false;
            this._persist();
            this._emit();
        }
    }
}

// ========================================
// BROWSER SINGLETON & FLOATING DOWNLOADS UI
// ========================================

let _drawerExpanded = false;
let _hideTimer = null;

function esc(str) {
    return CoreAPI.escapeHtml
        ? CoreAPI.escapeHtml(String(str ?? ''))
        : String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function getSafeBrowserStorage() {
    try {
        if (typeof window !== 'undefined' && window.localStorage) {
            return window.localStorage;
        }
    } catch { /* ignore */ }
    return null;
}

function ensureWidget() {
    if (typeof document === 'undefined') return null;
    let root = document.getElementById('bgImportWidget');
    if (root) return root;

    root = document.createElement('div');
    root.id = 'bgImportWidget';
    root.className = 'bg-import-widget hidden';
    root.innerHTML = `
        <div class="bg-import-drawer hidden" id="bgImportDrawer">
            <div class="bg-import-drawer-header">
                <strong><i class="fa-solid fa-cloud-arrow-down"></i> Background Downloads</strong>
                <div class="bg-import-drawer-actions">
                    <button type="button" class="bg-import-mini-btn" id="bgImportRetryFailedBtn" title="Retry all failed items" style="display:none;">Retry Failed</button>
                    <button type="button" class="bg-import-mini-btn" id="bgImportCancelPendingBtn" title="Cancel queued items">Cancel Pending</button>
                    <button type="button" class="bg-import-mini-btn" id="bgImportClearBtn" title="Clear finished items">Clear Done</button>
                    <button type="button" class="bg-import-mini-btn icon" id="bgImportCollapseBtn" title="Minimize"><i class="fa-solid fa-chevron-down"></i></button>
                </div>
            </div>
            <div class="bg-import-list" id="bgImportList"></div>
        </div>
        <button type="button" class="bg-import-pill" id="bgImportPill" title="View background download queue">
            <span class="bg-import-pill-icon" id="bgImportPillIcon"><i class="fa-solid fa-spinner fa-spin"></i></span>
            <span class="bg-import-pill-text" id="bgImportPillText">Downloading...</span>
            <span class="bg-import-pill-badge" id="bgImportPillBadge">0</span>
        </button>
    `;
    document.body.appendChild(root);

    document.getElementById('bgImportPill')?.addEventListener('click', () => {
        _drawerExpanded = !_drawerExpanded;
        renderWidget(bgImportQueue.getSnapshot());
    });
    document.getElementById('bgImportCollapseBtn')?.addEventListener('click', () => {
        _drawerExpanded = false;
        renderWidget(bgImportQueue.getSnapshot());
    });
    document.getElementById('bgImportClearBtn')?.addEventListener('click', () => {
        bgImportQueue.clearFinished();
    });
    document.getElementById('bgImportRetryFailedBtn')?.addEventListener('click', () => {
        bgImportQueue.retryAllFailed();
    });
    document.getElementById('bgImportCancelPendingBtn')?.addEventListener('click', () => {
        bgImportQueue.cancelAllPending();
    });
    document.getElementById('bgImportList')?.addEventListener('click', (e) => {
        const cancelBtn = e.target.closest('[data-bg-cancel]');
        if (cancelBtn) {
            bgImportQueue.cancelItem(cancelBtn.dataset.bgCancel);
            return;
        }
        const retryBtn = e.target.closest('[data-bg-retry]');
        if (retryBtn) {
            bgImportQueue.retryItem(retryBtn.dataset.bgRetry);
        }
    });

    return root;
}

function renderWidget(snap) {
    if (typeof document === 'undefined') return;
    const root = ensureWidget();
    if (!root) return;

    clearTimeout(_hideTimer);

    if (snap.total === 0) {
        _drawerExpanded = false;
        root.classList.add('hidden');
        return;
    }

    root.classList.remove('hidden');
    const drawer = document.getElementById('bgImportDrawer');
    const pillIcon = document.getElementById('bgImportPillIcon');
    const pillText = document.getElementById('bgImportPillText');
    const pillBadge = document.getElementById('bgImportPillBadge');
    const listEl = document.getElementById('bgImportList');
    const cancelPendingBtn = document.getElementById('bgImportCancelPendingBtn');
    const retryFailedBtn = document.getElementById('bgImportRetryFailedBtn');

    if (drawer) drawer.classList.toggle('hidden', !_drawerExpanded);
    if (cancelPendingBtn) cancelPendingBtn.style.display = (snap.queued + snap.retrying) > 0 ? '' : 'none';
    if (retryFailedBtn) retryFailedBtn.style.display = snap.failed > 0 ? '' : 'none';

    if (snap.active > 0) {
        if (snap.retrying > 0 && snap.running === 0) {
            if (pillIcon) pillIcon.innerHTML = '<i class="fa-solid fa-rotate fa-spin" style="color:#fbbf24;"></i>';
            const curName = snap.current?.name || 'item';
            const shortName = curName.length > 20 ? `${curName.slice(0, 19)}…` : curName;
            if (pillText) pillText.textContent = `Retrying ${shortName}`;
        } else {
            if (pillIcon) pillIcon.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
            const curName = snap.current?.name || 'Queued item';
            const shortName = curName.length > 22 ? `${curName.slice(0, 21)}…` : curName;
            if (pillText) pillText.textContent = `Downloading ${shortName}`;
        }
        if (pillBadge) pillBadge.textContent = `${snap.done}/${snap.total}`;
    } else if (snap.failed > 0) {
        if (pillIcon) pillIcon.innerHTML = '<i class="fa-solid fa-triangle-exclamation" style="color:#fbbf24;"></i>';
        if (pillText) pillText.textContent = `${snap.done} imported, ${snap.failed} failed`;
        if (pillBadge) pillBadge.textContent = `${snap.failed}!`;
    } else {
        if (pillIcon) pillIcon.innerHTML = '<i class="fa-solid fa-circle-check" style="color:#4ade80;"></i>';
        if (pillText) pillText.textContent = `${snap.done} download${snap.done === 1 ? '' : 's'} complete`;
        if (pillBadge) pillBadge.textContent = '✓';
        if (!_drawerExpanded) {
            _hideTimer = setTimeout(() => {
                if (bgImportQueue.getSnapshot().active === 0 && !_drawerExpanded) {
                    bgImportQueue.clearFinished();
                }
            }, 6000);
        }
    }

    if (listEl) {
        listEl.innerHTML = snap.items.slice().reverse().map(it => {
            const statusIcon = it.status === 'running'
                ? '<i class="fa-solid fa-spinner fa-spin" style="color:var(--accent,#8b5cf6);"></i>'
                : it.status === 'retrying'
                    ? '<i class="fa-solid fa-rotate fa-spin" style="color:#fbbf24;"></i>'
                    : it.status === 'queued'
                        ? '<i class="fa-regular fa-clock" style="opacity:0.7;"></i>'
                        : it.status === 'done'
                            ? '<i class="fa-solid fa-check" style="color:#4ade80;"></i>'
                            : it.status === 'cancelled'
                                ? '<i class="fa-solid fa-ban" style="opacity:0.55;"></i>'
                                : '<i class="fa-solid fa-xmark" style="color:#f87171;"></i>';
            const actionBtn = (it.status === 'queued' || it.status === 'retrying')
                ? `<button type="button" class="bg-import-row-btn" data-bg-cancel="${esc(it.uid)}" title="Cancel"><i class="fa-solid fa-xmark"></i></button>`
                : (it.status === 'failed' || it.status === 'cancelled')
                    ? `<button type="button" class="bg-import-row-btn" data-bg-retry="${esc(it.uid)}" title="Retry"><i class="fa-solid fa-rotate-right"></i></button>`
                    : '';
            const kindLabel = it.kind === 'lorebook' ? ' · Lorebook' : (it.kind === 'companion-lorebook' ? ' · Companion Lorebook' : '');
            return `
                <div class="bg-import-row status-${esc(it.status)}">
                    <span class="bg-import-row-status">${statusIcon}</span>
                    <div class="bg-import-row-info">
                        <div class="bg-import-row-name" title="${esc(it.name)}">${esc(it.name)}</div>
                        <div class="bg-import-row-meta">${esc(it.providerName)}${kindLabel}${it.error ? ` · ${esc(it.error)}` : ''}</div>
                    </div>
                    ${actionBtn}
                </div>
            `;
        }).join('');
    }
}

export const bgImportQueue = new BackgroundImportQueue({
    storage: getSafeBrowserStorage(),
    onUpdate: (snap) => renderWidget(snap),
    onItemSuccess: async (item, result) => {
        if (item.kind === 'card') {
            if (result?.avatarFileName) {
                const added = await CoreAPI.fetchAndAddCharacter?.(result.avatarFileName).catch(() => null);
                if (added) {
                    window.ProviderRegistry?.rebuildAllBrowseLookups?.();
                    window.ProviderRegistry?.refreshActiveBrowseBadges?.();
                }
            }
            if (result?.summaryArgs && CoreAPI.getSetting?.('importMediaAction') !== 'none') {
                CoreAPI.queueImportMediaJobs?.(result.summaryArgs);
            }
        }
    },
    onItemError: (item, err) => {
        CoreAPI.showToast?.(`Background download failed for "${item.name}": ${err?.message || err}`, 'error');
    },
});

export function enqueueBackgroundImport(job, { silentToast = false } = {}) {
    const res = bgImportQueue.enqueue(job);
    if (res.duplicate) {
        if (!silentToast) CoreAPI.showToast?.(`"${job.name}" is already in the download queue`, 'info');
    } else if (!silentToast) {
        CoreAPI.showToast?.(`Queued "${job.name}" in background`, 'info');
    }
    return res;
}

export function registerBackgroundQueueRunner(kind, runnerFn) {
    bgImportQueue.registerRunner(kind, runnerFn);
}

// Automatically restore persisted pending/failed jobs once online providers finish booting
if (typeof window !== 'undefined') {
    window.bgImportQueue = bgImportQueue;
    window.enqueueBackgroundImport = enqueueBackgroundImport;

    let _restoreScheduled = false;
    const triggerRestore = () => {
        if (_restoreScheduled) return;
        _restoreScheduled = true;
        // Wait briefly so all 11 providers & their runners finish registering
        setTimeout(() => {
            const res = bgImportQueue.restoreFromStorage();
            if (res.queued > 0) {
                CoreAPI.showToast?.(`Resumed ${res.queued} pending background download${res.queued === 1 ? '' : 's'}`, 'info', 4000);
            }
        }, 600);
    };
    window.addEventListener?.('cl-providers-ready', triggerRestore, { once: true });
}
