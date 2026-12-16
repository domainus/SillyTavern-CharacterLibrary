// Provider Registry - manages external source providers for the Online tab

import { invalidateSharedBaseLookup } from './browse-view.js';
import {
    hasOnlineLorebooks,
    openOnlineLorebooksModal,
    mountOnlineLorebooksInline,
    unmountOnlineLorebooksInline,
} from './online-lorebooks.js';
import {
    toggleAntiSlopPopover,
    closeAntiSlopPopover,
    updateAntiSlopBarIndicator,
} from './anti-slop-filter.js';

let _inlineLorebooksActive = false;

async function launchFollowedCreatorsFeed() {
    if (typeof window.openFollowedCreatorsFeedModal === 'function') {
        window.openFollowedCreatorsFeedModal();
        return;
    }
    const mod = await import('./followed-feed.js');
    mod.openFollowedCreatorsFeedModal?.();
}

async function launchMultiSiteSearch() {
    const mod = await import('./multi-search.js');
    mod.openMultiSiteSearchModal();
}

/** @type {Map<string, import('./provider-interface.js').ProviderBase>} */
const providers = new Map();

/** @type {string|null} */
let activeProviderId = null;

/** Bumped per activateProvider call so a switch during an in-activate await can be detected. */
let _activationGen = 0;

/** @type {Object|null} CoreAPI reference, set during init */
let coreAPI = null;

// ========================================
// REGISTRATION
// ========================================

/**
 * Register a provider instance. Call this during module loading, before init.
 * @param {import('./provider-interface.js').ProviderBase} provider
 */
export function registerProvider(provider) {
    if (!provider?.id) {
        console.error('[ProviderRegistry] Cannot register provider without id');
        return;
    }
    if (providers.has(provider.id)) {
        console.warn(`[ProviderRegistry] Provider "${provider.id}" already registered, replacing`);
    }
    providers.set(provider.id, provider);
    coreAPI?.debugLog(`[ProviderRegistry] Registered provider: ${provider.name} (${provider.id})`);
}

/**
 * Opt a newly-added disabledByDefault provider out for installs that predate it.
 *
 * Settings load is `{ ...DEFAULT_SETTINGS, ...saved }`, so a persisted disabledProviders
 * array wins wholesale over the default, and getViewProviders gates on that array alone
 * (disabledByDefault is never consulted at runtime). Without this, every existing install
 * gets the new provider switched ON, and its enableWarning never fires because that only
 * runs on a disabled to enabled flip.
 *
 * "Has this install seen the provider" is derived from providerOrder + disabledProviders,
 * both of which are written from a UI built over getAllProviders(), so they name every
 * provider that existed at the last save. A provider in neither is genuinely new here,
 * which is what keeps a deliberately-enabled provider from being switched back off.
 */
function reconcileNewDisabledByDefault() {
    const order = coreAPI?.getSetting?.('providerOrder');
    const disabled = coreAPI?.getSetting?.('disabledProviders');
    // Nothing persisted yet: DEFAULT_SETTINGS already carries the right list.
    if (!Array.isArray(disabled) || (!Array.isArray(order) && !disabled.length)) return;

    const seen = new Set([...(Array.isArray(order) ? order : []), ...disabled]);
    const next = [...disabled];
    for (const provider of providers.values()) {
        if (!provider.disabledByDefault || seen.has(provider.id)) continue;
        next.push(provider.id);
        coreAPI?.debugLog?.(`[ProviderRegistry] New disabled-by-default provider, opting out: ${provider.id}`);
    }
    if (next.length !== disabled.length) coreAPI?.setSetting?.('disabledProviders', next);
}

const _initedProviders = new WeakSet();
let _finalizedInit = false;

/**
 * Initialize a single provider immediately upon dynamic import (for fast incremental boot).
 */
export async function initSingleProvider(provider, api) {
    coreAPI = api;
    if (!provider || _initedProviders.has(provider)) return;
    _initedProviders.add(provider);
    try {
        await provider.init(api);
        if (provider.browseView) provider.browseView.provider = provider;
        coreAPI?.debugLog?.(`[ProviderRegistry] Initialized provider: ${provider.id}`);
    } catch (err) {
        console.error(`[ProviderRegistry] Failed to init provider "${provider.id}":`, err);
    }
}

/**
 * Finalize one-time registry reconciliation after all providers finish loading.
 */
export async function finalizeProvidersInit(api) {
    coreAPI = api;
    if (_finalizedInit) return;
    _finalizedInit = true;
    reconcileNewDisabledByDefault();
    initRecoveryBannerDismiss();
}

/**
 * Initialize all registered providers with the CoreAPI reference in parallel.
 * Called once during app startup after CoreAPI is available.
 * @param {Object} api - CoreAPI object
 */
export async function initProviders(api) {
    coreAPI = api;
    await Promise.allSettled([...providers.values()].map(p => initSingleProvider(p, api)));
    await finalizeProvidersInit(api);
}

// ========================================
// PROVIDER ACCESS
// ========================================

/**
 * Get a provider by ID.
 * @param {string} id
 * @returns {import('./provider-interface.js').ProviderBase|undefined}
 */
export function getProvider(id) {
    return providers.get(id);
}

/**
 * Get all registered providers.
 * @returns {import('./provider-interface.js').ProviderBase[]}
 */
export function getAllProviders() {
    return [...providers.values()];
}

/**
 * Get providers that have a browsable view, respecting saved order.
 * @returns {import('./provider-interface.js').ProviderBase[]}
 */
export function getViewProviders() {
    const disabledSet = new Set(coreAPI?.getSetting?.('disabledProviders') || []);
    const all = getAllProviders().filter(p => p.hasView && !disabledSet.has(p.id));
    const savedOrder = coreAPI?.getSetting?.('providerOrder');
    if (!Array.isArray(savedOrder) || savedOrder.length === 0) return all;

    const byId = new Map(all.map(p => [p.id, p]));
    const ordered = [];
    for (const id of savedOrder) {
        const p = byId.get(id);
        if (p) {
            ordered.push(p);
            byId.delete(id);
        }
    }
    // Append any providers not in saved order (newly added)
    for (const p of byId.values()) ordered.push(p);
    return ordered;
}

/**
 * Get the currently active provider (the one visible in the Online tab).
 * @returns {import('./provider-interface.js').ProviderBase|null}
 */
export function getActiveProvider() {
    return activeProviderId ? providers.get(activeProviderId) ?? null : null;
}

/**
 * Get the active provider's ID.
 * @returns {string|null}
 */
export function getActiveProviderId() {
    return activeProviderId;
}

// ========================================
// ACTIVATION / DEACTIVATION
// ========================================

/**
 * Switch the Online tab to a specific provider. Deactivates the previous one.
 * Called by the Online tab's provider selector UI.
 * @param {string} providerId
 * @param {HTMLElement} container - the provider content area
 * @param {HTMLElement} [filterContainer] - the filter bar area
 */
export async function activateProvider(providerId, container, filterContainer) {
    const gen = ++_activationGen;
    const prev = getActiveProvider();
    const switching = prev && prev.id !== providerId;
    if (switching) {
        try { prev.deactivate(); } catch (e) { console.error('[ProviderRegistry] deactivate error:', e); }
    }

    const provider = providers.get(providerId);
    if (!provider) {
        console.error(`[ProviderRegistry] Provider "${providerId}" not found`);
        return;
    }

    activeProviderId = providerId;

    // Render filter bar - re-render when switching to a different provider
    if (filterContainer) {
        const renderedId = filterContainer.dataset.renderedProvider;
        if (renderedId !== providerId) {
            const filterHtml = provider.renderFilterBar();
            filterContainer.innerHTML = filterHtml || '';
            filterContainer.dataset.renderedProvider = providerId;
        }
    }

    // Render dedicated Online Actions Bar right above #onlineView (visible on desktop, embedded, and mobile)
    // If inline Lorebooks mode was active and the new provider has Lorebooks, follow along;
    // otherwise switch cleanly back to Characters view.
    if (_inlineLorebooksActive) {
        if (hasOnlineLorebooks(providerId)) {
            setOnlineSectionMode('lorebooks', provider);
        } else {
            setOnlineSectionMode('characters', provider);
        }
    } else {
        renderOnlineActionsBar(provider, 'characters');
    }

    // Render view - re-render when switching to a different provider
    const renderedId = container.dataset.renderedProvider;
    const domRecreated = renderedId !== providerId;
    if (domRecreated) {
        const viewHtml = provider.renderView();
        container.innerHTML = viewHtml || '';
        container.dataset.renderedProvider = providerId;
    }

    // Update provider selector pills & collapsible Site Rail
    updateProviderSelector(providerId);
    renderOnlineSiteRail(providerId);

    try {
        const providerDefaults = coreAPI?.getSetting?.('providerDefaults') || {};
        const defaults = providerDefaults[providerId] || null;
        await provider.activate(container, { domRecreated, defaults });
    } catch (err) {
        console.error(`[ProviderRegistry] activate error for "${providerId}":`, err);
    }

    // A newer switch landed while activate awaited (login RTTs): the continuation just
    // re-armed a provider that was already deactivated, so undo it. Skipped when the newer
    // call activated this SAME provider, its activation is the current one.
    if (gen !== _activationGen) {
        if (activeProviderId !== providerId) {
            try { provider.deactivate(); } catch (e) { console.error('[ProviderRegistry] stale-activation deactivate error:', e); }
        }
        return;
    }

    // Show recovery banner if extensions are still being recovered (ST lazy loading)
    updateRecoveryBanner();
    // Prompt user when a provider requires authentication / bridge / cl-helper setup
    updateProviderSetupBanner(providerId);
}

/**
 * Deactivate the current provider (e.g. when leaving the Online tab).
 */
export function deactivateCurrentProvider() {
    if (_inlineLorebooksActive) {
        _inlineLorebooksActive = false;
        unmountOnlineLorebooksInline();
        document.getElementById('onlineLorebooksInline')?.classList.add('hidden');
        const filterContent = document.getElementById('onlineFilterContent');
        if (filterContent) filterContent.style.display = '';
    }
    hideProviderSetupBanner();
    closeAntiSlopPopover();
    const provider = getActiveProvider();
    if (provider) {
        try { provider.deactivate(); } catch (e) { console.error('[ProviderRegistry] deactivate error:', e); }
    }
    hideRecoveryBanner();
}

// ========================================
// GENERIC QUERIES - works across all providers
// ========================================

/**
 * Find which provider owns a character by checking each provider's getLinkInfo.
 * Returns the first match.
 * @param {Object} char - character object
 * @returns {{ provider: import('./provider-interface.js').ProviderBase, linkInfo: import('./provider-interface.js').ProviderLinkInfo }|null}
 */
export function getCharacterProvider(char) {
    for (const provider of providers.values()) {
        const linkInfo = provider.getLinkInfo(char);
        if (linkInfo) {
            return { provider, linkInfo };
        }
    }
    return null;
}

/**
 * Get link info for a character from any provider.
 * @param {Object} char
 * @returns {import('./provider-interface.js').ProviderLinkInfo|null}
 */
export function getLinkInfo(char) {
    return getCharacterProvider(char)?.linkInfo ?? null;
}

// Which extensions namespace owns the tagline. Real provider id when linked, 'cl' when unlinked. cl is the pseudo-provider for the no-real-provider state.
export function getActiveTaglineNamespace(char) {
    return getCharacterProvider(char)?.provider?.id ?? 'cl';
}

/**
 * Get all characters linked to ANY provider.
 * @param {Array} allCharacters
 * @returns {Array<{char: Object, provider: import('./provider-interface.js').ProviderBase, linkInfo: import('./provider-interface.js').ProviderLinkInfo}>}
 */
export function getAllLinkedCharacters(allCharacters) {
    const results = [];
    for (const char of allCharacters) {
        const match = getCharacterProvider(char);
        if (match) {
            results.push({ char, provider: match.provider, linkInfo: match.linkInfo });
        }
    }
    return results;
}

/**
 * Find which provider can handle a given URL.
 * @param {string} url
 * @returns {import('./provider-interface.js').ProviderBase|null}
 */
export function getProviderForUrl(url, { accept } = {}) {
    const disabledSet = new Set(coreAPI?.getSetting?.('disabledProviders') || []);
    // `accept` lets a caller add "and it must also parse": two providers can claim one host
    // (janitorai + janny both claim janitorai.com) with different path shapes, so one may
    // recognise a URL the other cannot name. Keep scanning past a rejecter to the next claimant.
    const claims = (provider) => provider.canHandleUrl(url) && (!accept || accept(provider));
    let disabledMatch = null;
    for (const provider of providers.values()) {
        if (!claims(provider)) continue;
        if (!disabledSet.has(provider.id)) return provider;
        if (!disabledMatch) disabledMatch = provider;
    }
    // A disabled provider still answers when nothing enabled claims the host, because turning a
    // provider off is about the browse selector, not about refusing to recognise its links.
    return disabledMatch;
}

// ========================================
// PROVIDER SELECTOR UI
// ========================================

/**
 * Switch the Online tab between Characters view and Inline Lorebooks view.
 * @param {'characters'|'lorebooks'} mode
 * @param {import('./provider-interface.js').ProviderBase} [provider]
 */
function setOnlineSectionMode(mode, provider = getActiveProvider(), explicitTargetPid = null) {
    const inlineHost = document.getElementById('onlineLorebooksInline');
    const onlineView = document.getElementById('onlineView');
    const filterContent = document.getElementById('onlineFilterContent');
    if (mode === 'lorebooks' && inlineHost) {
        _inlineLorebooksActive = true;
        onlineView?.classList.add('hidden');
        if (filterContent) filterContent.style.display = 'none';
        inlineHost.classList.remove('hidden');
        const targetPid = explicitTargetPid || ((provider && hasOnlineLorebooks(provider.id)) ? provider.id : 'all');
        mountOnlineLorebooksInline(inlineHost, targetPid);
        renderOnlineActionsBar(provider, 'lorebooks');
    } else {
        _inlineLorebooksActive = false;
        unmountOnlineLorebooksInline();
        inlineHost?.classList.add('hidden');
        onlineView?.classList.remove('hidden');
        if (filterContent) filterContent.style.display = '';
        renderOnlineActionsBar(provider, 'characters');
        if (provider?.browseView?.supportsBatchSelect) {
            provider.browseView._injectSelectToggleButton?.();
        }
    }
    renderOnlineSiteRail(provider?.id || activeProviderId);
}

const SITE_RAIL_STORAGE_KEY = 'cl_site_rail_collapsed';

function isOnlineSiteRailCollapsed() {
    try {
        return localStorage.getItem(SITE_RAIL_STORAGE_KEY) === '1';
    } catch {
        return false;
    }
}

export function toggleOnlineSiteRailCollapsed() {
    const next = !isOnlineSiteRailCollapsed();
    try { localStorage.setItem(SITE_RAIL_STORAGE_KEY, next ? '1' : '0'); } catch { /* ignore */ }
    const ws = document.getElementById('onlineWorkspace');
    ws?.classList.toggle('rail-collapsed', next);
    renderOnlineSiteRail(activeProviderId);
    return next;
}

/**
 * Render the collapsible left Site Rail listing all enabled online providers
 * with icons, Lorebooks (`LB`) indicators, and pinned discovery shortcuts.
 * @param {string|null} [currentId]
 */
export function renderOnlineSiteRail(currentId = activeProviderId) {
    const rail = document.getElementById('onlineSiteRail');
    const ws = document.getElementById('onlineWorkspace');
    if (!rail) return;

    const vps = getViewProviders();
    const collapsed = isOnlineSiteRailCollapsed();
    ws?.classList.toggle('rail-collapsed', collapsed);

    const esc = (s) => coreAPI?.escapeHtml ? coreAPI.escapeHtml(String(s ?? '')) : String(s ?? '');

    const itemsHtml = vps.map(p => {
        const active = p.id === currentId && !_inlineLorebooksActive;
        const hasLb = hasOnlineLorebooks(p.id);
        const iconHtml = p.iconUrl
            ? `<img class="site-rail-icon-img" src="${esc(p.iconUrl)}" alt="">`
            : `<span class="site-rail-icon-fa"><i class="${esc(p.icon || 'fa-solid fa-globe')}"></i></span>`;
        const betaTag = p.beta ? '<span class="site-rail-beta">β</span>' : '';
        const lbBadge = hasLb ? '<span class="site-rail-lb" title="Hosts standalone Lorebooks">LB</span>' : '';
        return `
            <button type="button" class="site-rail-item${active ? ' active' : ''}" data-rail-provider="${esc(p.id)}" title="${esc(p.name)}${hasLb ? ' (Characters + Lorebooks)' : ''}">
                ${iconHtml}
                <span class="site-rail-label">${esc(p.name)}${betaTag}</span>
                ${lbBadge}
            </button>
        `;
    }).join('');

    rail.innerHTML = `
        <div class="site-rail-header">
            <span class="site-rail-title">${vps.length} Sites</span>
            <button type="button" class="site-rail-collapse-btn" id="siteRailCollapseBtn" title="${collapsed ? 'Expand site rail' : 'Collapse site rail'}">
                <i class="fa-solid ${collapsed ? 'fa-angles-right' : 'fa-angles-left'}"></i>
            </button>
        </div>
        <div class="site-rail-list">
            ${itemsHtml}
        </div>
        <div class="site-rail-divider"></div>
        <div class="site-rail-shortcuts">
            <button type="button" class="site-rail-item site-rail-util" data-rail-action="search-all" title="Search across all enabled sites at once">
                <span class="site-rail-icon-fa accent"><i class="fa-solid fa-magnifying-glass-plus"></i></span>
                <span class="site-rail-label">Search All</span>
            </button>
            <button type="button" class="site-rail-item site-rail-util${_inlineLorebooksActive ? ' active' : ''}" data-rail-action="all-lorebooks" title="Browse all 6 online lorebook catalogs">
                <span class="site-rail-icon-fa info"><i class="fa-solid fa-book-atlas"></i></span>
                <span class="site-rail-label">All Lorebooks</span>
            </button>
            <button type="button" class="site-rail-item site-rail-util" data-rail-action="followed-feed" title="Followed Creators Feed">
                <span class="site-rail-icon-fa warm"><i class="fa-solid fa-heart-pulse"></i></span>
                <span class="site-rail-label">Following</span>
            </button>
        </div>
    `;

    document.getElementById('siteRailCollapseBtn')?.addEventListener('click', () => {
        toggleOnlineSiteRailCollapsed();
    });

    if (!rail.dataset.delegated) {
        rail.dataset.delegated = '1';
        rail.addEventListener('click', async (e) => {
            const provBtn = e.target.closest('[data-rail-provider]');
            if (provBtn) {
                const pid = provBtn.dataset.railProvider;
                if (!pid) return;
                if (_inlineLorebooksActive) {
                    setOnlineSectionMode('characters', providers.get(pid) || getActiveProvider());
                }
                if (pid !== activeProviderId) {
                    const container = document.getElementById('onlineView');
                    const filterContent = document.getElementById('onlineFilterContent');
                    if (container) await activateProvider(pid, container, filterContent);
                } else {
                    renderOnlineSiteRail(pid);
                }
                return;
            }
            const actBtn = e.target.closest('[data-rail-action]');
            if (!actBtn) return;
            const act = actBtn.dataset.railAction;
            if (act === 'search-all') {
                launchMultiSiteSearch();
            } else if (act === 'all-lorebooks') {
                setOnlineSectionMode('lorebooks', getActiveProvider(), 'all');
            } else if (act === 'followed-feed') {
                launchFollowedCreatorsFeed();
            }
        });
    }
}

/**
 * Render the dedicated Online Actions Bar above #onlineView so Characters vs Inline Lorebooks,
 * Search All Sites, and Select Cards are always clearly visible on desktop, embedded panel, and mobile.
 * @param {import('./provider-interface.js').ProviderBase} provider
 * @param {'characters'|'lorebooks'} [mode='characters']
 */
function renderOnlineActionsBar(provider, mode = _inlineLorebooksActive ? 'lorebooks' : 'characters') {
    const bar = document.getElementById('onlineActionsBar');
    if (!bar || !provider) return;

    const pid = provider.id;
    const esc = (s) => coreAPI?.escapeHtml ? coreAPI.escapeHtml(String(s ?? '')) : String(s ?? '');
    const providerHasLorebooks = hasOnlineLorebooks(pid);
    const inLorebooks = mode === 'lorebooks';

    bar.innerHTML = `
        <div class="online-actions-group online-section-switch" role="group" aria-label="Browse section">
            <button type="button" class="online-section-pill${!inLorebooks ? ' active' : ''}" id="onlineBarCharsBtn" title="Browse ${esc(provider.name)} characters">
                <i class="fa-solid fa-users"></i> ${esc(provider.name)} Characters
            </button>
            ${providerHasLorebooks
                ? `<button type="button" class="online-section-pill online-lorebooks-pill has-native${inLorebooks ? ' active' : ''}" id="onlineBarLorebooksBtn" title="Browse, search, inspect, and import standalone ${esc(provider.name)} Lorebooks inline">
                        <i class="fa-solid fa-book-atlas"></i> ${esc(provider.name)} Lorebooks
                   </button>`
                : `<button type="button" class="online-section-pill online-lorebooks-pill${inLorebooks ? ' active' : ''}" id="onlineBarLorebooksBtn" title="${esc(provider.name)} does not host a standalone lorebooks catalog. Search all 6 Lorebook catalogs at once.">
                        <i class="fa-solid fa-book-atlas"></i> All Lorebooks <span class="online-pill-sub">(6 Sites)</span>
                   </button>`}
        </div>
        <div class="online-actions-group online-tools-group">
            ${!inLorebooks ? `
                <button type="button" class="online-tool-btn online-antislop-btn" id="onlineBarAntiSlopBtn" title="Assess and hide or dim low-quality / slop bots across all providers">
                    <i class="fa-solid fa-shield-virus"></i> Anti-Slop
                </button>` : ''}
            <button type="button" class="online-tool-btn" id="onlineBarFollowedBtn" title="Unified feed of new releases from creators you follow across sites">
                <i class="fa-solid fa-heart-pulse"></i> Following Feed
            </button>
            <span id="onlineSelectSlot" class="online-select-slot"${inLorebooks ? ' style="display:none;"' : ''}></span>
            <button type="button" class="online-tool-btn primary" id="onlineBarSearchAllBtn" title="Search characters across all enabled sites at once">
                <i class="fa-solid fa-magnifying-glass-plus"></i> Search All Sites
            </button>
            <button type="button" class="online-tool-btn online-cmd-btn" id="onlineBarCmdBtn" title="Open Command Palette (Cmd+K / Ctrl+K)">
                <i class="fa-solid fa-terminal"></i> <kbd>⌘K</kbd>
            </button>
        </div>
    `;

    document.getElementById('onlineBarCharsBtn')?.addEventListener('click', () => {
        if (_inlineLorebooksActive) setOnlineSectionMode('characters', provider);
    });
    document.getElementById('onlineBarLorebooksBtn')?.addEventListener('click', () => {
        setOnlineSectionMode('lorebooks', provider);
    });
    document.getElementById('onlineBarAntiSlopBtn')?.addEventListener('click', (e) => {
        toggleAntiSlopPopover(e.currentTarget);
    });
    document.getElementById('onlineBarFollowedBtn')?.addEventListener('click', () => {
        launchFollowedCreatorsFeed();
    });
    document.getElementById('onlineBarSearchAllBtn')?.addEventListener('click', () => {
        launchMultiSiteSearch();
    });
    document.getElementById('onlineBarCmdBtn')?.addEventListener('click', () => {
        window.openCommandPalette?.();
    });
    updateAntiSlopBarIndicator();
}

/**
 * Build the provider selector dropdown HTML. Only shown when 2+ providers
 * have a browsable view. Renders a native `<select>` that library.js will
 * convert into a styled custom dropdown via `initCustomSelect()`.
 *
 * @param {string} activeId - currently active provider ID
 * @returns {string} HTML string (empty if ≤1 view provider)
 */
export function renderProviderSelector(activeId) {
    const vps = getViewProviders();
    if (vps.length < 2) return '';

    const options = vps.map(p => {
        const selected = p.id === activeId ? ' selected' : '';
        const iconUrl = p.iconUrl || '';
        const status = p.deprecated ? ' data-deprecated="true"' : (p.beta ? ' data-beta="true"' : '');
        return `<option value="${p.id}"${selected} data-icon-url="${iconUrl}"${status}>${p.name}</option>`;
    }).join('');

    return `<select id="providerSelect" class="glass-select">${options}</select>`;
}

/**
 * Update active state on existing provider selector.
 * @param {string} activeId
 */
function updateProviderSelector(activeId) {
    const select = document.getElementById('providerSelect');
    if (select && select.value !== activeId) {
        select.value = activeId;
        select.dispatchEvent(new Event('change', { bubbles: true }));
    }
}

/**
 * Attach change handler to the provider selector dropdown. Called once after
 * the selector HTML has been injected into the DOM and initCustomSelect() runs.
 * @param {Function} onSwitch - callback(providerId) when user picks a provider
 */
export function initProviderSelector(onSwitch) {
    const select = document.getElementById('providerSelect');
    if (select) {
        select.addEventListener('change', () => {
            const id = select.value;
            if (id && id !== activeProviderId) {
                onSwitch(id);
            }
        });

        // Convert to styled dropdown
        coreAPI?.initCustomSelect?.(select);
    }
}

// ========================================
// PROACTIVE PROVIDER SETUP PROMPTS
// ========================================

let _helperHealthPromise = null;
const _dismissedSetupPrompts = new Set();

async function isClHelperReachable() {
    if (_helperHealthPromise) return _helperHealthPromise;
    _helperHealthPromise = (async () => {
        try {
            const resp = typeof coreAPI?.apiRequest === 'function'
                ? await coreAPI.apiRequest('/plugins/cl-helper/health', 'GET')
                : await fetch('/api/plugins/cl-helper/health');
            if (!resp || !resp.ok) return false;
            const data = await resp.json().catch(() => null);
            return Boolean(data?.ok);
        } catch {
            return false;
        }
    })();
    return _helperHealthPromise;
}

function isJanitorBridgeDetected() {
    if (typeof window === 'undefined') return false;
    return Boolean(
        window.__clJanitorBridge
        || window.__CL_JANITOR_BRIDGE__
        || document?.documentElement?.dataset?.clJanitorBridge
    );
}

/**
 * Determine whether a provider needs additional setup (auth, userscript bridge,
 * headless browser, or cl-helper) before browsing works reliably.
 * Pure enough to unit-test with explicit context.
 * @param {string} providerId
 * @param {{ getSetting?: Function, helperAvailable?: boolean|null, janitorBridge?: boolean }} [ctx]
 * @returns {Object|null}
 */
export function getProviderSetupPrompt(providerId, ctx = {}) {
    const getSetting = ctx.getSetting || ((k) => coreAPI?.getSetting?.(k));
    const helperAvailable = ctx.helperAvailable;
    const janitorBridge = ctx.janitorBridge ?? isJanitorBridgeDetected();

    if (providerId === 'saucepan') {
        const hasToken = Boolean(String(getSetting('saucepanToken') || '').trim());
        if (!hasToken) {
            return {
                providerId: 'saucepan',
                severity: 'warning',
                icon: 'fa-solid fa-key',
                title: 'Saucepan Sign-In Required',
                message: 'Saucepan returns HTTP 403 for anonymous searches. Sign in with your Saucepan account (via cl-helper) in Settings to browse characters — or browse Saucepan Lorebooks without signing in.',
                actionLabel: 'Sign in to Saucepan',
                settingsSectionId: 'settingsSaucepanSection',
                focusInputId: 'settingsSaucepanHandle',
                secondaryAction: { label: 'Browse Saucepan Lorebooks', mode: 'lorebooks' },
            };
        }
        if (helperAvailable === false) {
            return {
                providerId: 'saucepan',
                severity: 'warning',
                icon: 'fa-solid fa-plug-circle-exclamation',
                title: 'cl-helper Plugin Not Detected',
                message: 'Saucepan routes API and image requests through the cl-helper SillyTavern server plugin.',
                actionLabel: 'Open Saucepan Settings',
                settingsSectionId: 'settingsSaucepanSection',
            };
        }
        return null;
    }

    if (providerId === 'janitorai') {
        const hasToken = Boolean(String(getSetting('janitoraiToken') || '').trim());
        const hasEmail = Boolean(String(getSetting('janitoraiEmail') || '').trim());
        const browserMode = String(getSetting('janitoraiBrowserMode') || 'managed');
        const hasEndpoint = Boolean(String(getSetting('janitoraiBrowserEndpoint') || '').trim());
        const hasBrowserCfg = browserMode === 'bridge'
            ? janitorBridge
            : (browserMode === 'managed' ? helperAvailable === true : hasEndpoint);

        if (!janitorBridge && !hasToken && !hasEmail && !hasBrowserCfg) {
            return {
                providerId: 'janitorai',
                severity: 'info',
                icon: 'fa-solid fa-wand-magic-sparkles',
                title: 'JanitorAI Requires Additional Setup',
                message: 'Choose "Userscript Bridge (No Headless Chrome)" in Settings + install cl-janitor-bridge.user.js in Tampermonkey, or configure Managed/External Browser mode for hidden definitions.',
                actionLabel: 'Configure JanitorAI',
                settingsSectionId: 'settingsJanitoraiSection',
                focusInputId: 'settingsJanitoraiBrowserMode',
            };
        }
        return null;
    }

    if (providerId === 'datacat' && helperAvailable === false) {
        return {
            providerId: 'datacat',
            severity: 'warning',
            icon: 'fa-solid fa-plug-circle-exclamation',
            title: 'cl-helper Plugin Required for DataCat',
            message: 'DataCat requires the cl-helper SillyTavern server plugin to proxy catalog searches and card extractions.',
            actionLabel: 'Open DataCat Settings',
            settingsSectionId: 'settingsDatacatSection',
        };
    }

    if (providerId === 'charavault') {
        const hasGateway = Boolean(String(getSetting('charavaultGatewayUrl') || '').trim());
        if (!hasGateway && helperAvailable === false) {
            return {
                providerId: 'charavault',
                severity: 'info',
                icon: 'fa-solid fa-shield-halved',
                title: 'CharaVault Proxy Recommended',
                message: 'CharaVault blocks direct browser requests (CORS/CORP). Install cl-helper v1.13.3+ or set a custom Gateway URL in Settings.',
                actionLabel: 'Open CharaVault Settings',
                settingsSectionId: 'settingsCharavaultSection',
            };
        }
    }

    return null;
}

function hideProviderSetupBanner() {
    const el = document.getElementById('onlineSetupBanner');
    if (el) {
        el.classList.add('hidden');
        el.innerHTML = '';
    }
}

function openProviderSettingsSection(sectionId, focusInputId = null) {
    const opened = coreAPI?.openSettingsToSection?.('online', () => {
        const section = sectionId ? document.getElementById(sectionId) : null;
        if (section) {
            section.open = true;
            section.scrollIntoView({ behavior: 'smooth', block: 'center' });
        }
        if (focusInputId) {
            document.getElementById(focusInputId)?.focus?.();
        }
    });
    if (!opened) {
        coreAPI?.showToast?.('Open Settings → Online Providers to configure this source.', 'info');
    }
}

async function updateProviderSetupBanner(providerId) {
    const el = document.getElementById('onlineSetupBanner');
    if (!el || !providerId || _dismissedSetupPrompts.has(providerId)) {
        hideProviderSetupBanner();
        return;
    }

    const helperAvailable = await isClHelperReachable();
    if (activeProviderId !== providerId) return;

    const prompt = getProviderSetupPrompt(providerId, { helperAvailable });
    if (!prompt) {
        hideProviderSetupBanner();
        return;
    }

    const esc = (s) => coreAPI?.escapeHtml ? coreAPI.escapeHtml(String(s ?? '')) : String(s ?? '');
    el.className = `online-setup-banner severity-${prompt.severity || 'info'}`;
    el.innerHTML = `
        <div class="online-setup-banner-icon"><i class="${esc(prompt.icon)}"></i></div>
        <div class="online-setup-banner-body">
            <strong>${esc(prompt.title)}</strong>
            <span>${esc(prompt.message)}</span>
        </div>
        <div class="online-setup-banner-actions">
            <button type="button" class="online-tool-btn primary" id="onlineSetupPrimaryBtn">
                <i class="fa-solid fa-gear"></i> ${esc(prompt.actionLabel)}
            </button>
            ${prompt.secondaryAction ? `
                <button type="button" class="online-tool-btn" id="onlineSetupSecondaryBtn">
                    <i class="fa-solid fa-book-atlas"></i> ${esc(prompt.secondaryAction.label)}
                </button>` : ''}
            <button type="button" class="online-setup-dismiss-btn" id="onlineSetupDismissBtn" title="Dismiss">&times;</button>
        </div>
    `;

    document.getElementById('onlineSetupPrimaryBtn')?.addEventListener('click', () => {
        openProviderSettingsSection(prompt.settingsSectionId, prompt.focusInputId);
    });
    document.getElementById('onlineSetupSecondaryBtn')?.addEventListener('click', () => {
        if (prompt.secondaryAction?.mode === 'lorebooks') {
            setOnlineSectionMode('lorebooks', getActiveProvider());
        }
    });
    document.getElementById('onlineSetupDismissBtn')?.addEventListener('click', () => {
        _dismissedSetupPrompts.add(providerId);
        hideProviderSetupBanner();
    });
}

// ========================================
// BROWSE LIBRARY LOOKUP DISPATCHERS
// ========================================

export function rebuildAllBrowseLookups() {
    invalidateSharedBaseLookup();
    for (const p of providers.values()) {
        p.browseView?.rebuildLocalLibraryLookup();
    }
}

/** Mark the shared In-Library base stale without rebuilding (lazy rebuild on next use). */
export function invalidateBrowseLookupBase() {
    invalidateSharedBaseLookup();
}

export function refreshActiveBrowseBadges() {
    getActiveProvider()?.browseView?.refreshInLibraryBadges();
}

// ========================================
// RECOVERY BANNER
// ========================================

let recoveryBannerDismissed = false;

function updateRecoveryBanner() {
    const el = document.getElementById('browseRecoveryBanner');
    if (!el) return;
    if (coreAPI?.isExtensionsRecoveryInProgress?.() && !recoveryBannerDismissed) {
        el.classList.remove('hidden');
    } else {
        el.classList.add('hidden');
    }
}

export function updateRecoveryProgress(done, total) {
    const el = document.getElementById('browseRecoveryBanner');
    if (!el) return;
    const span = el.querySelector('.recovery-progress');
    if (span) span.textContent = ` (${done}/${total})`;
}

export function hideRecoveryBanner() {
    const el = document.getElementById('browseRecoveryBanner');
    if (el) el.classList.add('hidden');
}

function initRecoveryBannerDismiss() {
    document.querySelector('.browse-recovery-dismiss')?.addEventListener('click', () => {
        recoveryBannerDismissed = true;
        hideRecoveryBanner();
    });
}

// ========================================
// BROWSE IMAGE OBSERVER DISPATCHERS
// ========================================

export function disconnectActiveBrowseImageObserver() {
    const provider = getActiveProvider();
    provider?.browseView?.disconnectImageObserver();
}

export function reconnectActiveBrowseImageObserver() {
    const provider = getActiveProvider();
    provider?.browseView?.reconnectImageObserver();
}

// ========================================
// MOBILE INTEGRATION HELPERS
// ========================================

export function getPreviewModalIds() {
    const ids = [];
    for (const provider of providers.values()) {
        const id = provider.browseView?.previewModalId;
        if (id) ids.push(id);
    }
    return ids;
}

export function closeActivePreviewModal() {
    getActiveProvider()?.browseView?.closePreview();
}

export function closeActiveBrowseDropdowns() {
    getActiveProvider()?.browseView?.closeDropdowns();
}

export function getActiveMobileFilterIds() {
    return getActiveProvider()?.browseView?.mobileFilterIds ?? null;
}

export function activeProviderHasModeToggle() {
    return getActiveProvider()?.browseView?.hasModeToggle ?? false;
}

// ========================================
// DEFAULT EXPORT
// ========================================

export default {
    registerProvider,
    initSingleProvider,
    finalizeProvidersInit,
    initProviders,
    setOnlineSectionMode,
    renderOnlineSiteRail,
    toggleOnlineSiteRailCollapsed,
    getProvider,
    getAllProviders,
    getViewProviders,
    getActiveProvider,
    getActiveProviderId,
    activateProvider,
    deactivateCurrentProvider,
    getCharacterProvider,
    getLinkInfo,
    getActiveTaglineNamespace,
    getAllLinkedCharacters,
    getProviderForUrl,
    renderProviderSelector,
    initProviderSelector,
    rebuildAllBrowseLookups,
    invalidateBrowseLookupBase,
    refreshActiveBrowseBadges,
    hideRecoveryBanner,
    updateRecoveryProgress,
    disconnectActiveBrowseImageObserver,
    reconnectActiveBrowseImageObserver,
    getPreviewModalIds,
    closeActivePreviewModal,
    closeActiveBrowseDropdowns,
    getActiveMobileFilterIds,
    activeProviderHasModeToggle
};
