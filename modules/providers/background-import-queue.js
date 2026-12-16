// Background Import Queue
// Lets users queue character cards or lorebooks for non-blocking background download
// while continuing to search, browse, or switch providers.

import CoreAPI from '../core-api.js';

const PROVIDER_DELAY_MS = {
    botbooru: 3000,
    janitorai: 2000,
    datacat: 1000,
};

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
        this._items = [];
        this._running = false;
        this._seq = 0;
        this._lastProviderRun = new Map();
    }

    get items() {
        return this._items;
    }

    getSnapshot() {
        let queued = 0, running = 0, done = 0, failed = 0, cancelled = 0;
        for (const it of this._items) {
            if (it.status === 'queued') queued++;
            else if (it.status === 'running') running++;
            else if (it.status === 'done') done++;
            else if (it.status === 'failed') failed++;
            else if (it.status === 'cancelled') cancelled++;
        }
        return {
            total: this._items.length,
            active: queued + running,
            queued,
            running,
            done,
            failed,
            cancelled,
            current: this._items.find(i => i.status === 'running') || null,
            items: this._items.map(i => ({
                uid: i.uid,
                dedupeKey: i.dedupeKey,
                name: i.name,
                providerId: i.providerId,
                providerName: i.providerName,
                kind: i.kind,
                status: i.status,
                error: i.error,
            })),
        };
    }

    enqueue(job) {
        const dedupeKey = job.dedupeKey || (job.id != null ? `${job.providerId || 'site'}:${job.kind || 'card'}:${job.id}` : null);
        if (dedupeKey) {
            const existing = this._items.find(i => i.dedupeKey === dedupeKey && (i.status === 'queued' || i.status === 'running'));
            if (existing) {
                return { queued: false, duplicate: true, item: existing };
            }
        }
        const item = {
            uid: `bg_${++this._seq}`,
            dedupeKey,
            id: job.id ?? null,
            name: String(job.name || 'Untitled'),
            providerId: String(job.providerId || ''),
            providerName: String(job.providerName || job.providerId || 'Online'),
            kind: job.kind || 'card',
            run: job.run,
            onComplete: job.onComplete || null,
            status: 'queued',
            error: null,
        };
        this._items.push(item);
        this._emit();
        this._pump();
        return { queued: true, duplicate: false, item };
    }

    cancelItem(uid) {
        const item = this._items.find(i => i.uid === uid);
        if (!item || item.status !== 'queued') return false;
        item.status = 'cancelled';
        this._emit();
        return true;
    }

    cancelAllPending() {
        let count = 0;
        for (const item of this._items) {
            if (item.status === 'queued') {
                item.status = 'cancelled';
                count++;
            }
        }
        if (count > 0) this._emit();
        return count;
    }

    retryItem(uid) {
        const item = this._items.find(i => i.uid === uid);
        if (!item || (item.status !== 'failed' && item.status !== 'cancelled')) return false;
        item.status = 'queued';
        item.error = null;
        this._emit();
        this._pump();
        return true;
    }

    clearFinished() {
        const before = this._items.length;
        this._items = this._items.filter(i => i.status === 'queued' || i.status === 'running');
        if (this._items.length !== before) this._emit();
    }

    _emit() {
        try { this._onUpdate(this.getSnapshot()); } catch { /* ignore */ }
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
                this._emit();

                try {
                    const result = await next.run();
                    if (result && result.ok === false) {
                        throw new Error(result.error || 'Download failed');
                    }
                    next.status = 'done';
                    this._lastProviderRun.set(next.providerId, Date.now());
                    if (next.onComplete) {
                        try { await next.onComplete(result); } catch { /* ignore */ }
                    }
                    if (this._onItemSuccess) {
                        try { await this._onItemSuccess(next, result); } catch { /* ignore */ }
                    }
                } catch (err) {
                    next.status = 'failed';
                    next.error = err?.message || String(err) || 'Download failed';
                    this._lastProviderRun.set(next.providerId, Date.now());
                    if (this._onItemError) {
                        try { this._onItemError(next, err); } catch { /* ignore */ }
                    }
                }
                this._emit();
            }
        } finally {
            this._running = false;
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

    if (drawer) drawer.classList.toggle('hidden', !_drawerExpanded);
    if (cancelPendingBtn) cancelPendingBtn.style.display = snap.queued > 0 ? '' : 'none';

    if (snap.active > 0) {
        if (pillIcon) pillIcon.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i>';
        const curName = snap.current?.name || 'Queued item';
        const shortName = curName.length > 22 ? `${curName.slice(0, 21)}…` : curName;
        if (pillText) pillText.textContent = `Downloading ${shortName}`;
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
                : it.status === 'queued'
                    ? '<i class="fa-regular fa-clock" style="opacity:0.7;"></i>'
                    : it.status === 'done'
                        ? '<i class="fa-solid fa-check" style="color:#4ade80;"></i>'
                        : it.status === 'cancelled'
                            ? '<i class="fa-solid fa-ban" style="opacity:0.55;"></i>'
                            : '<i class="fa-solid fa-xmark" style="color:#f87171;"></i>';
            const actionBtn = it.status === 'queued'
                ? `<button type="button" class="bg-import-row-btn" data-bg-cancel="${esc(it.uid)}" title="Cancel"><i class="fa-solid fa-xmark"></i></button>`
                : (it.status === 'failed' || it.status === 'cancelled')
                    ? `<button type="button" class="bg-import-row-btn" data-bg-retry="${esc(it.uid)}" title="Retry"><i class="fa-solid fa-rotate-right"></i></button>`
                    : '';
            return `
                <div class="bg-import-row status-${esc(it.status)}">
                    <span class="bg-import-row-status">${statusIcon}</span>
                    <div class="bg-import-row-info">
                        <div class="bg-import-row-name" title="${esc(it.name)}">${esc(it.name)}</div>
                        <div class="bg-import-row-meta">${esc(it.providerName)}${it.kind === 'lorebook' ? ' · Lorebook' : ''}${it.error ? ` · ${esc(it.error)}` : ''}</div>
                    </div>
                    ${actionBtn}
                </div>
            `;
        }).join('');
    }
}

export const bgImportQueue = new BackgroundImportQueue({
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

if (typeof window !== 'undefined') {
    window.bgImportQueue = bgImportQueue;
    window.enqueueBackgroundImport = enqueueBackgroundImport;
}
