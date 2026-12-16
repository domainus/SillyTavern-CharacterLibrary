// Global Command Palette (Cmd+K / Ctrl+K)
// Instant keyboard-first navigation across all 13 online providers, 6 lorebook catalogs,
// Anti-Slop controls, and power tools.

import CoreAPI from './core-api.js';
import ProviderRegistry from './providers/provider-registry.js';
import {
    getAntiSlopConfig,
    setAntiSlopConfig,
    toggleAntiSlopRevealTemp,
} from './providers/anti-slop-filter.js';

/**
 * Pure, zero-DOM command search & ranking helper (unit-testable).
 * Matches query tokens across label, category, and keywords.
 * @param {Array<{ id: string, label: string, category: string, keywords?: string }>} commands
 * @param {string} query
 * @returns {Array<Object>}
 */
export function filterPaletteCommands(commands, query = '') {
    if (!Array.isArray(commands)) return [];
    const q = String(query || '').trim().toLowerCase();
    if (!q) return commands.slice();
    const tokens = q.split(/\s+/).filter(Boolean);

    const scored = [];
    for (const cmd of commands) {
        if (!cmd || !cmd.label) continue;
        const labelL = cmd.label.toLowerCase();
        const catL = String(cmd.category || '').toLowerCase();
        const kwL = String(cmd.keywords || '').toLowerCase();
        const haystack = `${labelL} ${catL} ${kwL}`;

        let matchesAll = true;
        let score = 0;
        for (const tok of tokens) {
            if (!haystack.includes(tok)) {
                matchesAll = false;
                break;
            }
            if (labelL.startsWith(tok)) score += 30;
            else if (labelL.includes(tok)) score += 18;
            else if (catL.includes(tok)) score += 10;
            else score += 6;
        }
        if (matchesAll) {
            scored.push({ cmd, score });
        }
    }

    scored.sort((a, b) => b.score - a.score);
    return scored.map(s => s.cmd);
}

function esc(str) {
    return CoreAPI.escapeHtml
        ? CoreAPI.escapeHtml(String(str ?? ''))
        : String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function buildCommands() {
    const cmds = [];
    const antiCfg = getAntiSlopConfig();

    // Online Discovery
    cmds.push(
        {
            id: 'online-search-all',
            label: 'Search All 13 Sites',
            category: 'Online',
            icon: 'fa-solid fa-magnifying-glass-plus',
            keywords: 'multi search unified cross site characters',
            run: async () => {
                if (typeof window.openMultiSiteSearchModal === 'function') {
                    window.openMultiSiteSearchModal();
                    return;
                }
                const mod = await import('./providers/multi-search.js');
                mod.openMultiSiteSearchModal?.();
            },
        },
        {
            id: 'online-all-lorebooks',
            label: 'Browse All 6 Lorebook Catalogs',
            category: 'Lorebooks',
            icon: 'fa-solid fa-book-atlas',
            keywords: 'world info chub wyvern botbooru charavault saucepan aicc',
            run: () => {
                document.querySelector('.view-toggle-btn[data-view="online"]')?.click();
                setTimeout(() => ProviderRegistry.setOnlineSectionMode?.('lorebooks', null, 'all'), 60);
            },
        },
        {
            id: 'online-followed-feed',
            label: 'Open Followed Creators Feed',
            category: 'Online',
            icon: 'fa-solid fa-heart-pulse',
            keywords: 'following creators releases timeline',
            run: async () => {
                if (typeof window.openFollowedCreatorsFeedModal === 'function') {
                    window.openFollowedCreatorsFeedModal();
                    return;
                }
                const mod = await import('./providers/followed-feed.js');
                mod.openFollowedCreatorsFeedModal?.();
            },
        },
    );

    // Dynamic Provider Switchers (all enabled view providers)
    const providers = ProviderRegistry.getViewProviders?.() || [];
    for (const p of providers) {
        cmds.push({
            id: `provider-${p.id}`,
            label: `Switch Provider → ${p.name}`,
            category: 'Provider',
            icon: p.icon || 'fa-solid fa-globe',
            iconUrl: p.iconUrl || '',
            keywords: `online browse site ${p.id} ${p.name}`,
            run: async () => {
                if (window.getCurrentView?.() !== 'online') {
                    document.querySelector('.view-toggle-btn[data-view="online"]')?.click();
                    await new Promise(r => setTimeout(r, 60));
                }
                if (typeof window.activateOnlineProvider === 'function') {
                    window.activateOnlineProvider(p.id);
                    ProviderRegistry.setOnlineSectionMode?.('characters', p);
                } else {
                    const container = document.getElementById('onlineView');
                    const filterContent = document.getElementById('onlineFilterContent');
                    if (container) {
                        await ProviderRegistry.activateProvider(p.id, container, filterContent);
                        ProviderRegistry.setOnlineSectionMode?.('characters', p);
                    }
                }
            },
        });
    }

    // Power Tools
    cmds.push(
        {
            id: 'tool-update-dashboard',
            label: 'Update All Linked Cards & Lorebooks',
            category: 'Tool',
            icon: 'fa-solid fa-arrows-rotate',
            keywords: 'sweep check updates diff refresh',
            run: async () => {
                if (typeof window.openUpdateDashboardModal === 'function') {
                    window.openUpdateDashboardModal();
                    return;
                }
                const mod = await import('./update-dashboard.js');
                mod.openUpdateDashboardModal?.();
            },
        },
        {
            id: 'tool-tag-normalizer',
            label: 'Tag Auto-Normalizer Rules',
            category: 'Tool',
            icon: 'fa-solid fa-wand-sparkles',
            keywords: 'clean tags alias strip import',
            run: async () => {
                if (typeof window.openTagNormalizerModal === 'function') {
                    window.openTagNormalizerModal();
                    return;
                }
                const mod = await import('./tag-normalizer.js');
                mod.openTagNormalizerModal?.();
            },
        },
        {
            id: 'tool-duplicate-cleaner',
            label: 'Duplicate Cleaner & Merge',
            category: 'Tool',
            icon: 'fa-solid fa-broom',
            keywords: 'dedupe local duplicates merge',
            run: () => document.getElementById('menuDuplicateCleanerBtn')?.click(),
        },
        {
            id: 'tool-backup-zip',
            label: 'Export Full Library Backup (.zip)',
            category: 'Library',
            icon: 'fa-solid fa-file-zipper',
            keywords: 'backup export zip download archive',
            run: () => document.getElementById('menuBackupExportBtn')?.click(),
        },
        {
            id: 'tool-import-files',
            label: 'Import Characters (.png / .charx / .zip)',
            category: 'Library',
            icon: 'fa-solid fa-download',
            keywords: 'import upload charx v3 png card',
            run: () => document.getElementById('importBtn')?.click(),
        },
        {
            id: 'tool-lorebooks-mgr',
            label: 'Open Local Lorebook Manager',
            category: 'Library',
            icon: 'fa-solid fa-book',
            keywords: 'world info local lorebooks editor',
            run: () => window.openLorebookManager?.(),
        },
        {
            id: 'tool-tags-mgr',
            label: 'Open Tags Manager',
            category: 'Library',
            icon: 'fa-solid fa-tags',
            keywords: 'tags rename delete sync sillytavern',
            run: () => document.getElementById('tagsManagerBtn')?.click(),
        },
        {
            id: 'tool-creator',
            label: 'Create Character (AI Studio)',
            category: 'Library',
            icon: 'fa-solid fa-plus-circle',
            keywords: 'new character studio builder',
            run: () => window.openCharacterCreator?.(),
        },
    );

    // Anti-Slop Quick Actions
    const nextMode = antiCfg.mode === 'hide' ? 'dim' : (antiCfg.mode === 'dim' ? 'off' : 'hide');
    const nextStrict = antiCfg.strictness === 'relaxed' ? 'balanced' : (antiCfg.strictness === 'balanced' ? 'strict' : 'relaxed');
    cmds.push(
        {
            id: 'antislop-cycle-mode',
            label: `Anti-Slop Mode: ${antiCfg.mode.toUpperCase()} → ${nextMode.toUpperCase()}`,
            category: 'Quality',
            icon: 'fa-solid fa-shield-virus',
            keywords: 'slop filter hide dim off low quality',
            run: () => {
                setAntiSlopConfig({ mode: nextMode });
                CoreAPI.showToast?.(`Anti-Slop mode set to ${nextMode.toUpperCase()}`, 'info');
            },
        },
        {
            id: 'antislop-cycle-strict',
            label: `Anti-Slop Strictness: ${antiCfg.strictness} → ${nextStrict}`,
            category: 'Quality',
            icon: 'fa-solid fa-sliders',
            keywords: 'slop strict relaxed balanced threshold',
            run: () => {
                setAntiSlopConfig({ strictness: nextStrict });
                CoreAPI.showToast?.(`Anti-Slop strictness set to ${nextStrict}`, 'info');
            },
        },
        {
            id: 'antislop-peek',
            label: 'Anti-Slop: Peek / Re-hide Filtered Cards',
            category: 'Quality',
            icon: 'fa-solid fa-eye',
            keywords: 'reveal hidden slop cards',
            run: () => {
                const revealed = toggleAntiSlopRevealTemp();
                CoreAPI.showToast?.(revealed ? 'Showing hidden low-quality cards (dimmed)' : 'Re-hid low-quality cards', 'info');
            },
        },
    );

    // Navigation & UI
    cmds.push(
        {
            id: 'nav-characters',
            label: 'Switch View → Local Characters',
            category: 'View',
            icon: 'fa-solid fa-users',
            keywords: 'home local library gallery',
            run: () => document.querySelector('.view-toggle-btn[data-view="characters"]')?.click(),
        },
        {
            id: 'nav-chats',
            label: 'Switch View → Chats',
            category: 'View',
            icon: 'fa-solid fa-comments',
            keywords: 'chat history conversations',
            run: () => document.querySelector('.view-toggle-btn[data-view="chats"]')?.click(),
        },
        {
            id: 'nav-online',
            label: 'Switch View → Online',
            category: 'View',
            icon: 'fa-solid fa-globe',
            keywords: 'online browse providers',
            run: () => document.querySelector('.view-toggle-btn[data-view="online"]')?.click(),
        },
        {
            id: 'nav-toggle-rail',
            label: 'Toggle Online Site Rail (Expand / Collapse)',
            category: 'View',
            icon: 'fa-solid fa-table-columns',
            keywords: 'sidebar rail collapse expand layout',
            run: () => ProviderRegistry.toggleOnlineSiteRailCollapsed?.(),
        },
        {
            id: 'nav-settings',
            label: 'Open Settings',
            category: 'Settings',
            icon: 'fa-solid fa-gear',
            keywords: 'preferences tokens providers auth',
            run: () => document.getElementById('gallerySettingsBtn')?.click(),
        },
    );

    return cmds;
}

// ========================================
// MODAL UI & KEYBOARD NAVIGATION
// ========================================

let _allCommands = [];
let _filtered = [];
let _selectedIdx = 0;

function ensurePaletteModal() {
    let overlay = document.getElementById('commandPaletteModal');
    if (overlay) return overlay;

    overlay = document.createElement('div');
    overlay.id = 'commandPaletteModal';
    overlay.className = 'cl-cmd-overlay hidden';
    overlay.innerHTML = `
        <div class="cl-cmd-dialog" role="dialog" aria-modal="true" aria-label="Command Palette">
            <div class="cl-cmd-input-row">
                <i class="fa-solid fa-magnifying-glass cl-cmd-search-icon"></i>
                <input type="text" id="clCmdInput" class="cl-cmd-input" placeholder="Jump to any provider, lorebook, tool, or action..." autocomplete="off" spellcheck="false">
                <kbd class="cl-cmd-kbd">ESC</kbd>
            </div>
            <div class="cl-cmd-list" id="clCmdList" role="listbox"></div>
            <div class="cl-cmd-footer">
                <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
                <span><kbd>↵</kbd> run</span>
                <span><kbd>⌘K</kbd> toggle</span>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    let downOnDialog = false;
    const markDown = (e) => { downOnDialog = Boolean(e.target?.closest?.('.cl-cmd-dialog')); };
    overlay.addEventListener('pointerdown', markDown);
    overlay.addEventListener('mousedown', markDown);
    overlay.addEventListener('click', (e) => {
        if (!downOnDialog && e.target === overlay) closeCommandPalette();
        downOnDialog = false;
    });

    const input = document.getElementById('clCmdInput');
    input?.addEventListener('input', () => {
        _filtered = filterPaletteCommands(_allCommands, input.value);
        _selectedIdx = 0;
        renderList();
    });
    input?.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') {
            e.preventDefault();
            closeCommandPalette();
        } else if (e.key === 'ArrowDown') {
            e.preventDefault();
            if (_filtered.length > 0) {
                _selectedIdx = (_selectedIdx + 1) % _filtered.length;
                renderList();
            }
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            if (_filtered.length > 0) {
                _selectedIdx = (_selectedIdx - 1 + _filtered.length) % _filtered.length;
                renderList();
            }
        } else if (e.key === 'Enter') {
            e.preventDefault();
            executeSelected();
        }
    });

    document.getElementById('clCmdList')?.addEventListener('click', (e) => {
        const row = e.target.closest('.cl-cmd-row');
        if (!row) return;
        const idx = Number(row.dataset.idx);
        if (Number.isFinite(idx) && _filtered[idx]) {
            _selectedIdx = idx;
            executeSelected();
        }
    });

    window.registerOverlay?.({
        id: 'commandPaletteModal',
        tier: 5,
        close: () => closeCommandPalette(),
        visible: (el) => !el.classList.contains('hidden'),
    });

    return overlay;
}

function renderList() {
    const listEl = document.getElementById('clCmdList');
    if (!listEl) return;
    if (_filtered.length === 0) {
        listEl.innerHTML = '<div class="cl-cmd-empty">No matching commands</div>';
        return;
    }
    listEl.innerHTML = _filtered.map((cmd, idx) => {
        const iconHtml = cmd.iconUrl
            ? `<img class="cl-cmd-row-img" src="${esc(cmd.iconUrl)}" alt="">`
            : `<i class="${esc(cmd.icon || 'fa-solid fa-bolt')} cl-cmd-row-icon"></i>`;
        return `
            <div class="cl-cmd-row${idx === _selectedIdx ? ' selected' : ''}" data-idx="${idx}" role="option" aria-selected="${idx === _selectedIdx}">
                <div class="cl-cmd-row-left">
                    ${iconHtml}
                    <span class="cl-cmd-row-label">${esc(cmd.label)}</span>
                </div>
                <span class="cl-cmd-row-cat">${esc(cmd.category)}</span>
            </div>
        `;
    }).join('');
    listEl.querySelector('.cl-cmd-row.selected')?.scrollIntoView({ block: 'nearest' });
}

function executeSelected() {
    const cmd = _filtered[_selectedIdx];
    if (!cmd) return;
    closeCommandPalette();
    try {
        cmd.run?.();
    } catch (err) {
        console.error('[CommandPalette] command failed:', cmd.id, err);
    }
}

export function openCommandPalette() {
    const overlay = ensurePaletteModal();
    _allCommands = buildCommands();
    _filtered = _allCommands.slice();
    _selectedIdx = 0;
    const input = document.getElementById('clCmdInput');
    if (input) input.value = '';
    renderList();
    overlay.classList.remove('hidden');
    window.pushOverlayGuard?.();
    requestAnimationFrame(() => input?.focus());
}

export function closeCommandPalette() {
    document.getElementById('commandPaletteModal')?.classList.add('hidden');
}

export function toggleCommandPalette() {
    const overlay = document.getElementById('commandPaletteModal');
    if (overlay && !overlay.classList.contains('hidden')) {
        closeCommandPalette();
    } else {
        openCommandPalette();
    }
}

let _shortcutWired = false;
export function initCommandPaletteShortcut() {
    if (_shortcutWired || typeof window === 'undefined') return;
    _shortcutWired = true;
    window.addEventListener('keydown', (e) => {
        if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
            e.preventDefault();
            toggleCommandPalette();
        }
    });
}

if (typeof window !== 'undefined') {
    window.openCommandPalette = openCommandPalette;
    window.closeCommandPalette = closeCommandPalette;
    window.toggleCommandPalette = toggleCommandPalette;
    initCommandPaletteShortcut();
}
