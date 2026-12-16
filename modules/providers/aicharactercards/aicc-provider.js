// AICharacterCards (AICC) Online Provider - browse, preview, and import from aicharactercards.com

import { ProviderBase } from '../provider-interface.js';
import { BrowseView } from '../browse-view.js';
import CoreAPI from '../../core-api.js';
import { parseLocalCardFile } from '../../card-file-ops.js';
import {
    IMG_PLACEHOLDER,
    assignGalleryId,
    importFromPng,
    finishBrowseImport,
    renderBrowseError,
    buildProviderNotice,
    copyTextToClipboard,
    formatNumber,
    skeletonLines,
    deferCall,
    isMobileMode,
    slugify,
    stripHtml,
} from '../provider-utils.js';
import {
    isValidAiccId,
    getAiccCharacterUrl,
    getAiccAvatarUrl,
    searchAiccCards,
    fetchAiccDetail,
    downloadAiccPng,
    clearAiccDetailCache,
} from './aicc-api.js';

const {
    escapeHtml,
    showToast,
    debugLog,
    getSetting,
    setSetting,
    getProviderExcludeTags,
    renderCardHtmlSecure,
    cleanupCreatorNotesContainer,
    renderSkeletonGrid,
    checkCharacterForDuplicatesAsync,
    showPreImportDuplicateWarning,
    getCharacterGalleryId,
    deleteCharacter,
} = CoreAPI;

// Emerald/teal character card badge (inline SVG, no external favicon fetch)
const AICC_ICON_URL = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Cdefs%3E%3ClinearGradient id='g' x1='0' y1='0' x2='1' y2='1'%3E%3Cstop offset='0%25' stop-color='%2310b981'/%3E%3Cstop offset='100%25' stop-color='%230d9488'/%3E%3C/linearGradient%3E%3C/defs%3E%3Crect width='32' height='32' rx='8' fill='url(%23g)'/%3E%3Crect x='7' y='5.5' width='18' height='21' rx='3' fill='none' stroke='%23fff' stroke-width='2.1'/%3E%3Ccircle cx='16' cy='13' r='3.1' fill='%23fff'/%3E%3Cpath d='M10.5 22c.9-2.8 3-4.2 5.5-4.2s4.6 1.4 5.5 4.2' fill='none' stroke='%23fff' stroke-width='2.1' stroke-linecap='round'/%3E%3C/svg%3E";

/**
 * Wrap normalized parsed PNG card fields into a canonical V2 character card
 * stamped with AICharacterCards link metadata.
 */
function buildAiccV2Card(cardData, { id, fallbackName = '', fallbackAuthor = '', fallbackTags = [] } = {}) {
    const cleanId = String(id ?? '').trim();
    const author = String(fallbackAuthor || cardData.creator || '').trim();
    const tags = (Array.isArray(cardData.tags) && cardData.tags.length > 0)
        ? [...cardData.tags]
        : (Array.isArray(fallbackTags) ? [...fallbackTags] : []);

    const extensions = {
        ...(cardData.extensions && typeof cardData.extensions === 'object' ? cardData.extensions : {}),
        aicharactercards: {
            id: cleanId,
            author,
            linkedAt: new Date().toISOString(),
        },
    };

    const data = {
        name: cardData.name || fallbackName || 'Unnamed',
        description: cardData.description || '',
        personality: cardData.personality || '',
        scenario: cardData.scenario || '',
        first_mes: cardData.first_mes || '',
        mes_example: cardData.mes_example || '',
        creator_notes: cardData.creator_notes || '',
        system_prompt: cardData.system_prompt || '',
        post_history_instructions: cardData.post_history_instructions || '',
        alternate_greetings: Array.isArray(cardData.alternate_greetings) ? cardData.alternate_greetings : [],
        tags,
        creator: cardData.creator || author,
        character_version: cardData.character_version || '',
        extensions,
    };

    if (cardData.character_book && typeof cardData.character_book === 'object') {
        data.character_book = cardData.character_book;
    }

    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data,
    };
}

// ========================================
// BROWSE VIEW
// ========================================

export class AiccBrowseView extends BrowseView {
    constructor(provider) {
        super(provider);
        this.page = 1;
        this.query = '';
        this.sort = 'popular';
        this.nsfw = getSetting('aiccNsfw') === true;
        this.onlyLorebook = false;
        this.hideOwned = false;
        this.hidePossible = false;
        this.tagExclude = new Set();
        this.hits = [];
        this.ids = new Set();
        this.hasMore = true;
        this.loading = false;
        this.token = 0;
        this.fetchController = null;
        this.active = false;
        this.selected = null;
        this.detailToken = 0;
        this.renderedCount = 0;
    }

    get previewModalId() { return 'aiccCharModal'; }

    getSearchInputId(mode) { return mode === 'character' ? 'aiccSearch' : null; }

    getSearchPlaceholder(mode) {
        return mode === 'character' ? 'Search AICharacterCards...' : super.getSearchPlaceholder(mode);
    }

    getSettingsConfig() {
        return {
            browseSortOptions: [
                { value: 'popular', label: 'Popular' },
                { value: 'latest', label: 'Newest' },
                { value: 'downloads', label: 'Most Downloaded' },
                { value: 'rating', label: 'Top Rated' },
            ],
            followingSortOptions: [],
            viewModes: [],
        };
    }

    applyDefaults(defaults) {
        if (!defaults) return;
        if (defaults.sort && this.getSettingsConfig().browseSortOptions.some(o => o.value === defaults.sort)) {
            this.sort = defaults.sort;
            const sortEl = document.getElementById('aiccSort');
            if (sortEl) {
                sortEl.value = defaults.sort;
                sortEl._customSelect?.update?.();
            }
        }
        if (defaults.hideOwned) {
            this.hideOwned = true;
            const el = document.getElementById('aiccFilterHideOwned');
            if (el) el.checked = true;
        }
        if (defaults.hidePossible) {
            this.hidePossible = true;
            const el = document.getElementById('aiccFilterHidePossible');
            if (el) el.checked = true;
        }
        this.updateFiltersButton();
    }

    get mobileFilterIds() {
        return {
            sort: 'aiccSort',
            tags: null,
            filters: 'aiccFiltersBtn',
            nsfw: 'aiccNsfw',
            refresh: 'aiccRefresh',
        };
    }

    _getImageGridIds() { return ['aiccGrid']; }

    _extractProviderIds(char, ids) {
        const link = this.provider?.getLinkInfo?.(char);
        if (link?.id) ids.add(String(link.id));
    }

    _extractCardBatchDescriptor(card) {
        if (!card) return null;
        const id = card.dataset?.aiccId || card.dataset?.id || '';
        if (!id) return null;
        const hit = this.hits.find(h => h.id === id);
        const name = hit?.title || hit?.name || card.querySelector('.browse-card-name')?.textContent?.trim() || 'Unnamed';
        const creator = hit?.author || card.querySelector('.browse-card-creator-link')?.dataset?.author || '';
        return {
            key: id,
            identifier: id,
            name,
            creator,
            raw: hit || { id, title: name, author: creator },
        };
    }

    isInLocalLibrary(hit) {
        if (hit?.id && this._lookup.byProviderId.has(String(hit.id))) return true;
        const name = (hit?.name || hit?.title || '').toLowerCase().trim();
        const creator = (hit?.author || hit?.creator || '').toLowerCase().trim();
        if (name && creator && this._lookup.byNameAndCreator.has(`${name}|${creator}`)) return true;
        return false;
    }

    isPossibleMatchHit(hit) {
        if (this.isInLocalLibrary(hit)) return false;
        return this.isCharPossibleMatch(hit?.name || hit?.title || '', hit?.author || hit?.creator || '');
    }

    _cardPossibleTier(card, name) {
        const creator = card.dataset.aiccCreator || '';
        return this.getPossibleMatchTier(name, creator);
    }

    refreshInLibraryBadges() {
        const grid = document.getElementById('aiccGrid');
        if (!grid) return;
        for (const card of grid.querySelectorAll('.browse-card.in-library')) {
            const hit = {
                id: card.dataset.aiccId,
                name: card.querySelector('.browse-card-name')?.textContent || '',
                author: card.dataset.aiccCreator || '',
            };
            if (this.isInLocalLibrary(hit)) continue;
            card.classList.remove('in-library');
            card.querySelector('.browse-feature-badge.in-library')?.remove();
        }
        super.refreshInLibraryBadges(card => this.isInLocalLibrary({
            id: card.dataset.aiccId,
            name: card.querySelector('.browse-card-name')?.textContent || '',
            author: card.dataset.aiccCreator || '',
        }));
    }

    renderFilterBar() {
        const sortOpt = (value, label) =>
            `<option value="${value}" ${this.sort === value ? 'selected' : ''}>${label}</option>`;
        return `
            <div class="browse-sort-container">
                <select id="aiccSort" class="glass-select" aria-label="AICharacterCards sorting" title="Sort order">
                    ${sortOpt('popular', 'Popular')}
                    ${sortOpt('latest', 'Newest')}
                    ${sortOpt('downloads', 'Most Downloaded')}
                    ${sortOpt('rating', 'Top Rated')}
                </select>
            </div>

            <div class="browse-more-filters" style="position: relative;">
                <button type="button" id="aiccFiltersBtn" class="glass-btn" title="Additional filters">
                    <i class="fa-solid fa-sliders"></i> <span>Features</span>
                </button>
                <div id="aiccFiltersDropdown" class="dropdown-menu browse-features-dropdown hidden" style="width: 250px;">
                    <div class="dropdown-section-title">Features:</div>
                    <label class="filter-checkbox">
                        <input type="checkbox" id="aiccFilterLorebook"> <i class="fa-solid fa-book"></i> Has Lorebook
                    </label>
                    <div class="dropdown-section-title">Library:</div>
                    <label class="filter-checkbox">
                        <input type="checkbox" id="aiccFilterHideOwned"> <i class="fa-solid fa-check"></i> Hide Owned Characters
                    </label>
                    <label class="filter-checkbox">
                        <input type="checkbox" id="aiccFilterHidePossible"> <i class="fa-solid fa-check" style="color: #f0a500;"></i> Hide Possible Matches
                    </label>
                </div>
            </div>

            <button type="button" id="aiccNsfw" class="glass-btn nsfw-toggle" title="Toggle NSFW content">
                <i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>
            </button>

            <button id="aiccRefresh" type="button" class="glass-btn icon-only" title="Refresh">
                <i class="fa-solid fa-sync"></i>
            </button>
        `;
    }

    renderView() {
        return `
            <div class="browse-section" id="aiccBrowseSection">
                <div class="browse-search-bar">
                    <div class="browse-search-input-wrapper">
                        <i class="fa-solid fa-search"></i>
                        <input id="aiccSearch" type="search" placeholder="Search AICharacterCards..." autocomplete="one-time-code" maxlength="140">
                        <button id="aiccClearSearchBtn" class="browse-search-clear hidden" type="button" title="Clear search">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                        <button id="aiccSubmit" class="browse-search-submit" type="button" aria-label="Search">
                            <i class="fa-solid fa-arrow-right"></i>
                        </button>
                    </div>
                </div>
                <div id="aiccGrid" class="browse-grid"></div>
                <div class="browse-load-more" id="aiccLoadMore" style="display: none;">
                    <button id="aiccMoreBtn" class="glass-btn" type="button">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>
        `;
    }

    renderModals() {
        return `
            <div id="aiccCharModal" class="modal-overlay hidden" role="dialog" aria-modal="true" aria-label="AICharacterCards character preview">
                <div class="modal-glass browse-char-modal">
                    <div class="modal-header">
                        <div class="browse-char-header-info">
                            <img id="aiccCharAvatar" src="/img/ai4.png" alt="" class="browse-char-avatar" role="button" tabindex="0" title="View full-size avatar" aria-label="View full-size avatar">
                            <div>
                                <h2 id="aiccCharName">Character</h2>
                                <p class="browse-char-meta" id="aiccCharAuthor"></p>
                            </div>
                        </div>
                        <div class="modal-controls">
                            <button id="aiccCopyUrlBtn" type="button" class="action-btn secondary icon-only browse-copy-url-btn" title="Copy character URL">
                                <i class="fa-solid fa-link"></i>
                            </button>
                            <a id="aiccOpenOriginal" href="#" target="_blank" rel="noopener noreferrer" class="action-btn secondary" title="Open on AICharacterCards">
                                <i class="fa-solid fa-external-link"></i> Open
                            </a>
                            <button id="aiccImportBtn" type="button" class="action-btn primary">
                                <i class="fa-solid fa-download"></i> Import
                            </button>
                            <button id="aiccCloseBtn" type="button" class="close-btn" aria-label="Close">&times;</button>
                        </div>
                    </div>
                    <div class="browse-char-body">
                        <div class="browse-char-tagline" id="aiccCharExcerptBox" style="display: none;">
                            <i class="fa-solid fa-quote-left"></i>
                            <div id="aiccCharExcerpt" class="browse-tagline-text"></div>
                        </div>
                        <div class="browse-char-meta-grid">
                            <div class="browse-char-stats">
                                <div class="browse-stat">
                                    <i class="fa-solid fa-coins"></i>
                                    <span id="aiccCharTokens">0</span> tokens
                                </div>
                                <div class="browse-stat">
                                    <i class="fa-solid fa-download"></i>
                                    <span id="aiccCharDownloads">0</span> downloads
                                </div>
                                <div class="browse-stat" id="aiccCharRatingStat" style="display: none;">
                                    <i class="fa-solid fa-star"></i>
                                    <span id="aiccCharRating">0</span>
                                </div>
                                <div class="browse-stat" id="aiccCharLoreStat" style="display: none;">
                                    <i class="fa-solid fa-book"></i>
                                    <span id="aiccCharLoreLabel">Attached Lorebook</span>
                                </div>
                            </div>
                            <div id="aiccCharTags" class="browse-char-tags"></div>
                        </div>
                        <div id="aiccDetailStatus" role="status" aria-live="polite" style="display: none;"></div>
                        <div class="browse-char-section" id="aiccCharDescriptionSection" style="display: none;">
                            <h3 class="browse-section-title" data-section="aiccCharDescription" data-label="Description" data-icon="fa-solid fa-scroll" title="Click to expand">
                                <i class="fa-solid fa-scroll"></i> Description
                            </h3>
                            <div id="aiccCharDescription" class="scrolling-text"></div>
                        </div>
                        <div class="browse-char-section" id="aiccCharVersionsSection" style="display: none;">
                            <h3 class="browse-section-title" data-section="aiccCharVersions" data-label="Versions" data-icon="fa-solid fa-code-branch">
                                <i class="fa-solid fa-code-branch"></i> Versions <span class="browse-section-count" id="aiccCharVersionsCount"></span>
                            </h3>
                            <div id="aiccCharVersions" class="scrolling-text"></div>
                        </div>
                    </div>
                </div>
            </div>
        `;
    }

    init() {
        super.init();
        this.buildLocalLibraryLookup();

        const sortEl = document.getElementById('aiccSort');
        if (sortEl) CoreAPI.initCustomSelect?.(sortEl);

        const grid = document.getElementById('aiccGrid');
        if (grid) {
            grid.addEventListener('click', e => {
                const creatorLink = e.target.closest('.browse-card-creator-link');
                if (creatorLink) {
                    e.stopPropagation();
                    const author = creatorLink.dataset.author;
                    if (author) this.searchForQuery(author);
                    return;
                }
                const tagChip = e.target.closest('.browse-card-tag.browse-tag-clickable');
                if (tagChip) {
                    e.stopPropagation();
                    const tag = tagChip.dataset.tag;
                    if (!tag) return;
                    if (e.shiftKey) {
                        this.tagExclude.add(tag.toLowerCase());
                        showToast(`Excluded tag "${tag}"`, 'info');
                        this.rerenderFilteredGrid();
                    } else {
                        this.searchForQuery(tag);
                    }
                    return;
                }
                const card = e.target.closest('.browse-card[data-aicc-id]');
                if (!card) return;
                const hit = this.hits.find(h => h.id === card.dataset.aiccId);
                if (hit) void this.openPreview(hit);
            });
            this.observeImages(grid);
        }

        const searchInput = document.getElementById('aiccSearch');
        const clearBtn = document.getElementById('aiccClearSearchBtn');
        document.getElementById('aiccSubmit')?.addEventListener('click', () => this.newSearch());
        searchInput?.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault();
                this.newSearch();
            }
        });
        searchInput?.addEventListener('input', e => {
            clearBtn?.classList.toggle('hidden', !e.target.value.trim());
        });
        clearBtn?.addEventListener('click', () => {
            if (searchInput) searchInput.value = '';
            clearBtn.classList.add('hidden');
            this.query = '';
            void this.loadPage(true);
        });

        document.getElementById('aiccSort')?.addEventListener('change', () => this.newSearch());

        document.getElementById('aiccNsfw')?.addEventListener('click', () => {
            this.nsfw = !this.nsfw;
            setSetting('aiccNsfw', this.nsfw);
            this.updateNsfwButton();
            this.newSearch();
        });

        const filtersDropdown = document.getElementById('aiccFiltersDropdown');
        document.getElementById('aiccFiltersBtn')?.addEventListener('click', e => {
            e.stopPropagation();
            CoreAPI.closeAllTopbarDropdowns?.();
            filtersDropdown?.classList.toggle('hidden');
        });
        filtersDropdown?.addEventListener('click', e => e.stopPropagation());

        document.getElementById('aiccFilterLorebook')?.addEventListener('change', e => {
            this.onlyLorebook = e.target.checked;
            this.updateFiltersButton();
            this.rerenderFilteredGrid();
        });
        document.getElementById('aiccFilterHideOwned')?.addEventListener('change', e => {
            this.hideOwned = e.target.checked;
            this.updateFiltersButton();
            this.rerenderFilteredGrid();
        });
        document.getElementById('aiccFilterHidePossible')?.addEventListener('change', e => {
            this.hidePossible = e.target.checked;
            this.updateFiltersButton();
            this.rerenderFilteredGrid();
        });

        this._registerDropdownDismiss([
            { dropdownId: 'aiccFiltersDropdown', buttonId: 'aiccFiltersBtn' },
        ]);

        document.getElementById('aiccRefresh')?.addEventListener('click', () => this.newSearch());
        document.getElementById('aiccMoreBtn')?.addEventListener('click', () => { void this.loadMore(); });
        this.wirePreview();
    }

    searchForQuery(term) {
        const clean = String(term || '').trim();
        if (!clean) return;
        const input = document.getElementById('aiccSearch');
        if (input) input.value = clean;
        document.getElementById('aiccClearSearchBtn')?.classList.remove('hidden');
        this.query = clean;
        void this.loadPage(true);
    }

    wirePreview() {
        const modal = document.getElementById('aiccCharModal');
        if (!modal || modal.dataset.aiccWired) return;
        modal.dataset.aiccWired = '1';

        BrowseView.wireTitleScroll(
            document.getElementById('aiccCharName'),
            modal,
            modal.querySelector('.browse-char-modal')
        );

        const avatar = modal.querySelector('#aiccCharAvatar');
        const openAvatar = event => {
            if (isMobileMode()) return;
            event.stopPropagation();
            const source = this.selected?.detail?.card?.avatar || this.selected?.hit?.avatar;
            if (source) BrowseView.openAvatarViewer(source, avatar.src);
        };
        avatar?.addEventListener('click', openAvatar);
        avatar?.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openAvatar(event);
            }
        });

        modal.querySelector('#aiccCopyUrlBtn')?.addEventListener('click', () => {
            const url = this.selected?.detail?.card?.url || this.selected?.hit?.url;
            if (url) copyTextToClipboard(url, 'Character URL copied');
        });

        modal.querySelector('#aiccCharTags')?.addEventListener('click', e => {
            const chip = e.target.closest('.browse-tag.browse-tag-clickable[data-tag]');
            if (!chip) return;
            const tag = chip.dataset.tag;
            if (!tag) return;
            this.closePreview();
            if (e.shiftKey) {
                this.tagExclude.add(tag.toLowerCase());
                showToast(`Excluded tag "${tag}"`, 'info');
                this.rerenderFilteredGrid();
            } else {
                this.searchForQuery(tag);
            }
        });

        modal.querySelector('#aiccCloseBtn')?.addEventListener('click', () => this.closePreview());
        modal.addEventListener('click', e => { if (e.target === modal) this.closePreview(); });
        modal.querySelector('#aiccImportBtn')?.addEventListener('click', () => { void this.importSelected(); });

        window.registerOverlay?.({ id: 'aiccCharModal', tier: 7, close: () => this.closePreview() });
    }

    updateNsfwButton() {
        const btn = document.getElementById('aiccNsfw');
        if (!btn) return;
        btn.classList.toggle('active', this.nsfw);
        if (this.nsfw) {
            btn.innerHTML = '<i class="fa-solid fa-fire"></i> <span>NSFW On</span>';
            btn.title = 'Showing SFW & NSFW — click to switch to SFW Only';
        } else {
            btn.innerHTML = '<i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>';
            btn.title = 'Showing SFW only — click to include NSFW';
        }
    }

    updateFiltersButton() {
        const btn = document.getElementById('aiccFiltersBtn');
        if (!btn) return;
        const count = [this.onlyLorebook, this.hideOwned, this.hidePossible].filter(Boolean).length;
        btn.classList.toggle('has-filters', count > 0);
        const span = btn.querySelector('span');
        if (span) span.textContent = count > 0 ? `Features (${count})` : 'Features';
    }

    activate(container, options = {}) {
        this.active = true;
        this.nsfw = getSetting('aiccNsfw') === true;

        if (options.domRecreated) {
            this.query = '';
            this.sort = 'popular';
            this.hits = [];
            this.ids.clear();
            this.page = 1;
            this.hasMore = true;
            this.loading = false;
            this.renderedCount = 0;
        }
        super.activate(container, options);
        this.buildLocalLibraryLookup();

        const input = document.getElementById('aiccSearch');
        if (input) input.value = this.query;
        document.getElementById('aiccClearSearchBtn')?.classList.toggle('hidden', !this.query);

        const sort = document.getElementById('aiccSort');
        if (sort) {
            sort.value = this.sort;
            sort._customSelect?.update?.();
        }
        const loreEl = document.getElementById('aiccFilterLorebook');
        if (loreEl) loreEl.checked = this.onlyLorebook;
        const hideOwnedEl = document.getElementById('aiccFilterHideOwned');
        if (hideOwnedEl) hideOwnedEl.checked = this.hideOwned;
        const hidePossibleEl = document.getElementById('aiccFilterHidePossible');
        if (hidePossibleEl) hidePossibleEl.checked = this.hidePossible;

        this.updateNsfwButton();
        this.updateFiltersButton();

        const grid = document.getElementById('aiccGrid');
        const painted = !!grid?.querySelector('.browse-card');
        if (!this.hits.length) {
            void this.loadPage(true);
        } else if (!painted) {
            this.renderedCount = 0;
            this.renderGrid();
        } else {
            this.reconnectImageObserver();
        }
    }

    deactivate() {
        this.active = false;
        this.token++;
        this.loading = false;
        if (this.fetchController) {
            try { this.fetchController.abort(); } catch { /* already settled */ }
            this.fetchController = null;
        }
        this.closePreview();
        super.deactivate();
        this.disconnectImageObserver();
    }

    cleanupPreviewModal() {
        BrowseView.closeAvatarViewer();
        const descEl = document.getElementById('aiccCharDescription');
        if (descEl) {
            cleanupCreatorNotesContainer?.(descEl);
            descEl.innerHTML = '';
        }
        for (const id of ['aiccCharTags', 'aiccDetailStatus', 'aiccCharVersions']) {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        }
    }

    closePreview() {
        this.detailToken++;
        this.selected = null;
        this.cleanupPreviewModal();
        document.getElementById('aiccCharModal')?.classList.add('hidden');
    }

    canLoadMore() { return this.active && this.hasMore && !this.loading; }

    loadMore() { return this.loadPage(false); }

    newSearch() {
        this.query = document.getElementById('aiccSearch')?.value?.trim() || '';
        this.sort = document.getElementById('aiccSort')?.value || 'popular';
        document.getElementById('aiccClearSearchBtn')?.classList.toggle('hidden', !this.query);
        void this.loadPage(true);
    }

    _getMergedExcludedTags() {
        const excluded = new Set(this.tagExclude);
        for (const t of (getProviderExcludeTags?.('aicharactercards') || [])) {
            const norm = String(t || '').trim().toLowerCase();
            if (norm) excluded.add(norm);
        }
        return excluded;
    }

    passesClientFilters(hit) {
        if (!this.nsfw && hit.isNsfw) return false;
        if (this.onlyLorebook && !hit.attachedLorebookId && !hit.hasLorebook) return false;
        if (this.hideOwned && this.isInLocalLibrary(hit)) return false;
        if (this.hidePossible && this.isPossibleMatchHit(hit)) return false;
        const excluded = this._getMergedExcludedTags();
        if (excluded.size > 0 && Array.isArray(hit.tags)) {
            if (hit.tags.some(t => excluded.has(t.toLowerCase()))) return false;
        }
        return true;
    }

    rerenderFilteredGrid() {
        const grid = document.getElementById('aiccGrid');
        if (!grid) return;
        grid.innerHTML = '';
        this.renderedCount = 0;
        this.renderGrid();
    }

    async loadPage(reset = false) {
        if (!this.active || (!reset && (this.loading || !this.hasMore))) return;
        const token = ++this.token;
        try { this.fetchController?.abort(); } catch { /* already settled */ }
        this.fetchController = new AbortController();
        const signal = this.fetchController.signal;

        const requestedPage = reset ? 1 : this.page;
        const grid = document.getElementById('aiccGrid');
        const more = document.getElementById('aiccMoreBtn');

        if (reset) {
            this.page = 1;
            this.hits = [];
            this.ids.clear();
            this.hasMore = true;
            this.renderedCount = 0;
            if (grid) renderSkeletonGrid(grid);
        }

        this.loading = true;
        if (more) {
            more.disabled = true;
            more.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading...';
        }

        try {
            const result = await searchAiccCards({
                page: requestedPage,
                limit: 36,
                query: this.query,
                sort: this.sort,
                nsfw: this.nsfw,
                signal,
            });
            if (token !== this.token || !this.active) return;

            let added = 0;
            for (const card of result.cards) {
                if (!this.nsfw && card.isNsfw) continue;
                if (this.ids.has(card.id)) continue;
                this.ids.add(card.id);
                this.hits.push(card);
                added++;
            }

            this.page = requestedPage + 1;
            this.hasMore = result.hasMore && added > 0;

            if (reset && grid) grid.innerHTML = '';
            this.renderGrid();

            const visibleCount = this.hits.filter(h => this.passesClientFilters(h)).length;
            if (reset && visibleCount === 0 && grid) {
                grid.innerHTML = `
                    <div class="browse-empty">
                        <i class="fa-solid fa-id-card"></i>
                        <h3>No characters found</h3>
                        <p>Try a different search term or adjust your filters.</p>
                    </div>
                `;
            }

            debugLog('[AICharacterCards] Loaded page', requestedPage, 'cards:', result.cards.length, 'total:', result.pagination?.total);
        } catch (error) {
            if (token !== this.token || !this.active) return;
            if (error?.name === 'AbortError') return;
            console.warn('[AICharacterCards] Search failed:', error);
            if (reset && grid) {
                renderBrowseError(grid, {
                    provider: 'aicharactercards',
                    error,
                    title: 'AICharacterCards search failed',
                    view: 'browse',
                    flags: { nsfw: this.nsfw, sort: this.sort },
                    retry: () => this.loadPage(true),
                });
            } else {
                showToast(`AICharacterCards load failed: ${error?.message || error}`, 'error');
            }
        } finally {
            if (token === this.token) {
                this.loading = false;
                if (more) {
                    more.disabled = false;
                    more.innerHTML = '<i class="fa-solid fa-plus"></i> Load More';
                }
                this.updateLoadMoreVisibility('aiccLoadMore', this.hasMore, this.hits.length > 0);
            }
        }
    }

    createCardHtml(hit) {
        const name = hit.title || hit.name || 'Unnamed';
        const author = hit.author || '';
        const tooltip = hit.excerpt || stripHtml(hit.description || '');
        const inLibrary = this.isInLocalLibrary(hit);
        const possibleTier = inLibrary ? null : this.getPossibleMatchTier(name, author);
        const possibleMatch = !!possibleTier?.show;
        const hasLore = Boolean(hit.attachedLorebookId || hit.hasLorebook);

        const badges = [];
        if (inLibrary) {
            badges.push('<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
        } else if (possibleMatch) {
            badges.push(`<span class="browse-feature-badge possible-library pl-${possibleTier.tier}" title="${escapeHtml(possibleTier.tooltip)}"><i class="fa-solid fa-check"></i></span>`);
        }
        if (hasLore) {
            badges.push('<span class="browse-feature-badge lorebook" title="Has Attached Lorebook"><i class="fa-solid fa-book"></i></span>');
        }
        if (hit.isAnimated) {
            badges.push('<span class="browse-feature-badge" title="Animated Card"><i class="fa-solid fa-film"></i></span>');
        }

        const cardClass = inLibrary ? 'browse-card in-library' : possibleMatch ? 'browse-card possible-library' : 'browse-card';
        const hasAvatar = !!hit.avatar;
        const imgTag = hasAvatar
            ? `<img data-src="${escapeHtml(hit.avatar)}" src="${IMG_PLACEHOLDER}" alt="${escapeHtml(name)}" decoding="async" fetchpriority="low" onerror="this.dataset.failed='1';this.src='/img/ai4.png';this.closest('.browse-card-image')?.classList.add('loaded')">`
            : `<img src="/img/ai4.png" alt="${escapeHtml(name)}">`;

        const tagsHtml = (hit.tags || []).slice(0, 3).map(tag =>
            `<span class="browse-card-tag browse-tag-clickable" data-tag="${escapeHtml(tag)}" title="${escapeHtml(tag)} — Click to search, Shift+click to exclude">${escapeHtml(tag)}</span>`
        ).join('');

        const ratingHtml = hit.ratingAvg != null
            ? `<span class="browse-card-stat" title="Rating (${hit.ratingCount || 0})"><i class="fa-solid fa-star"></i> ${Number(hit.ratingAvg).toFixed(1)}</span>`
            : '';

        return `
            <div class="${cardClass}" data-aicc-id="${escapeHtml(hit.id)}" data-id="${escapeHtml(hit.id)}" data-aicc-creator="${escapeHtml(author.toLowerCase().trim())}" ${hasLore ? 'data-has-lorebook="true"' : ''} ${tooltip ? `title="${escapeHtml(tooltip.slice(0, 300))}"` : ''}>
                <div class="browse-card-image${hasAvatar ? '' : ' loaded'}">
                    ${imgTag}
                    ${badges.length ? `<div class="browse-feature-badges">${badges.join('')}</div>` : ''}
                    ${hit.isNsfw ? '<span class="browse-nsfw-badge">NSFW</span>' : ''}
                </div>
                <div class="browse-card-body">
                    <div class="browse-card-name">${escapeHtml(name)}</div>
                    ${author ? `<div class="browse-card-creator"><span class="browse-card-creator-link" data-author="${escapeHtml(author)}" title="Search characters by ${escapeHtml(author)}">@${escapeHtml(author)}</span></div>` : ''}
                    <div class="browse-card-tags">${tagsHtml}</div>
                </div>
                <div class="browse-card-footer">
                    <span class="browse-card-stat" title="Tokens"><i class="fa-solid fa-coins"></i> ${formatNumber(hit.tokenCount || 0)}</span>
                    <span class="browse-card-stat" title="Downloads"><i class="fa-solid fa-download"></i> ${formatNumber(hit.downloadCount || 0)}</span>
                    ${ratingHtml}
                </div>
            </div>
        `;
    }

    renderGrid() {
        const grid = document.getElementById('aiccGrid');
        if (!grid) return;

        const filteredHits = this.hits.filter(h => this.passesClientFilters(h));
        const existing = new Set([...grid.querySelectorAll('[data-aicc-id]')].map(node => node.dataset.aiccId));
        const toAdd = filteredHits.filter(h => !existing.has(h.id));

        if (toAdd.length) {
            grid.insertAdjacentHTML('beforeend', toAdd.map(h => this.createCardHtml(h)).join(''));
        }
        this.renderedCount = filteredHits.length;

        this.observeImages(grid);
        this.updateLoadMoreVisibility('aiccLoadMore', this.hasMore, filteredHits.length > 0);
    }

    renderPreviewTags(tags) {
        const tagsEl = document.getElementById('aiccCharTags');
        if (!tagsEl) return;
        const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
        tagsEl.innerHTML = list.map(tag =>
            `<span class="browse-tag browse-tag-clickable" data-tag="${escapeHtml(tag)}" title="Click to search · Shift+Click to exclude">${escapeHtml(tag)}</span>`
        ).join('');
    }

    setPreviewImportState(card, inLibrary) {
        const importBtn = document.getElementById('aiccImportBtn');
        if (!importBtn) return;

        importBtn.disabled = false;
        importBtn.title = 'Download PNG card to SillyTavern';
        if (inLibrary) {
            importBtn.innerHTML = '<i class="fa-solid fa-check"></i> In Library';
            importBtn.classList.add('secondary');
            importBtn.classList.remove('primary', 'warning');
        } else if (card && this.isCharPossibleMatch(card.title || card.name, card.author)) {
            importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import (Possible Match)';
            importBtn.classList.add('warning');
            importBtn.classList.remove('primary', 'secondary');
        } else {
            importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
            importBtn.classList.add('primary');
            importBtn.classList.remove('secondary', 'warning');
        }
    }

    async openPreview(hit) {
        if (!hit?.id) return;
        this.closeDropdowns();
        this.injectModals();
        this.wirePreview();

        this.cleanupPreviewModal();
        this.selected = { hit, detail: null };
        const token = ++this.detailToken;

        const modal = document.getElementById('aiccCharModal');
        if (!modal) return;
        CoreAPI.resetBrowseSectionCollapseState?.(modal);

        const avatar = document.getElementById('aiccCharAvatar');
        if (avatar) {
            avatar.src = hit.avatar || '/img/ai4.png';
            avatar.onerror = () => { avatar.src = '/img/ai4.png'; };
            BrowseView.adjustPortraitPosition(avatar);
        }

        const setText = (id, text) => {
            const node = document.getElementById(id);
            if (node) node.textContent = text || '';
        };
        setText('aiccCharName', hit.title || hit.name || 'Unnamed');
        setText('aiccCharAuthor', hit.author ? `by @${hit.author}` : '');
        setText('aiccCharTokens', formatNumber(hit.tokenCount || 0));
        setText('aiccCharDownloads', formatNumber(hit.downloadCount || 0));

        const excerptBox = document.getElementById('aiccCharExcerptBox');
        const excerptEl = document.getElementById('aiccCharExcerpt');
        if (excerptBox && excerptEl) {
            if (hit.excerpt) {
                excerptEl.textContent = hit.excerpt;
                excerptBox.style.display = 'flex';
            } else {
                excerptEl.textContent = '';
                excerptBox.style.display = 'none';
            }
        }

        const ratingStat = document.getElementById('aiccCharRatingStat');
        if (ratingStat) {
            if (hit.ratingAvg != null) {
                setText('aiccCharRating', `${Number(hit.ratingAvg).toFixed(1)} (${hit.ratingCount || 0})`);
                ratingStat.style.display = '';
            } else {
                ratingStat.style.display = 'none';
            }
        }

        const loreStat = document.getElementById('aiccCharLoreStat');
        if (loreStat) loreStat.style.display = (hit.attachedLorebookId || hit.hasLorebook) ? '' : 'none';

        const statusEl = document.getElementById('aiccDetailStatus');
        if (statusEl) {
            statusEl.style.display = 'none';
            statusEl.innerHTML = '';
        }

        const versionsSection = document.getElementById('aiccCharVersionsSection');
        if (versionsSection) versionsSection.style.display = 'none';

        this.renderPreviewTags(hit.tags || []);

        const openLink = document.getElementById('aiccOpenOriginal');
        if (openLink) openLink.href = hit.url || getAiccCharacterUrl(hit.id);

        this.setPreviewImportState(hit, this.isInLocalLibrary(hit));

        const descSection = document.getElementById('aiccCharDescriptionSection');
        const descEl = document.getElementById('aiccCharDescription');
        if (descSection && descEl) {
            descSection.style.display = 'block';
            descEl.innerHTML = skeletonLines(4);
        }

        modal.classList.remove('hidden');
        const body = modal.querySelector('.browse-char-body');
        if (body) body.scrollTop = 0;

        try {
            const detail = await fetchAiccDetail(hit.id);
            if (token !== this.detailToken) return;
            this.selected.detail = detail;
            const card = detail.card;

            if (card.avatar && avatar && (!hit.avatar || avatar.src.endsWith('/img/ai4.png'))) {
                avatar.src = card.avatar;
                BrowseView.adjustPortraitPosition(avatar);
            }
            setText('aiccCharName', card.title || hit.title || 'Unnamed');
            setText('aiccCharAuthor', card.author ? `by @${card.author}` : '');
            setText('aiccCharTokens', formatNumber(card.tokenCount || 0));
            setText('aiccCharDownloads', formatNumber(card.downloadCount || 0));

            if (excerptBox && excerptEl) {
                if (card.excerpt) {
                    excerptEl.textContent = card.excerpt;
                    excerptBox.style.display = 'flex';
                } else {
                    excerptEl.textContent = '';
                    excerptBox.style.display = 'none';
                }
            }

            if (ratingStat) {
                if (card.ratingAvg != null) {
                    setText('aiccCharRating', `${Number(card.ratingAvg).toFixed(1)} (${card.ratingCount || 0})`);
                    ratingStat.style.display = '';
                } else {
                    ratingStat.style.display = 'none';
                }
            }

            if (loreStat) {
                const hasLore = Boolean(card.attachedLorebookId || card.attachedLorebook);
                loreStat.style.display = hasLore ? '' : 'none';
                const loreName = card.attachedLorebook?.name || card.attachedLorebook?.title || '';
                setText('aiccCharLoreLabel', loreName ? `Lorebook: ${loreName}` : 'Attached Lorebook');
            }

            this.renderPreviewTags(card.tags?.length ? card.tags : (hit.tags || []));

            const descContent = (card.description && card.description.trim()) || (hit.description && hit.description.trim()) || '';
            if (descSection && descEl) {
                if (descContent) {
                    descSection.style.display = 'block';
                    deferCall(descEl, () => renderCardHtmlSecure(descContent, card.title, descEl));
                } else {
                    descSection.style.display = 'none';
                    cleanupCreatorNotesContainer?.(descEl);
                    descEl.innerHTML = '';
                }
            }

            const versionsEl = document.getElementById('aiccCharVersions');
            const versionsCountEl = document.getElementById('aiccCharVersionsCount');
            if (versionsSection && versionsEl && Array.isArray(card.versions) && card.versions.length > 0) {
                versionsSection.style.display = 'block';
                if (versionsCountEl) versionsCountEl.textContent = `(${card.versions.length})`;
                versionsEl.innerHTML = card.versions.slice(0, 10).map(v => {
                    const label = v?.version || v?.versionNumber || v?.name || 'Version';
                    const notes = v?.changelog || v?.notes || v?.description || '';
                    const date = v?.createdAt ? new Date(v.createdAt).toLocaleDateString() : '';
                    return `<div class="browse-version-row"><strong>${escapeHtml(String(label))}</strong>${date ? ` <span class="browse-char-meta">(${escapeHtml(date)})</span>` : ''}${notes ? `<div>${escapeHtml(stripHtml(String(notes)).slice(0, 220))}</div>` : ''}</div>`;
                }).join('');
            } else if (versionsSection) {
                versionsSection.style.display = 'none';
            }

            this.setPreviewImportState(card, this.isInLocalLibrary(card));
        } catch (error) {
            if (token !== this.detailToken) return;
            if (statusEl) {
                statusEl.style.display = '';
                statusEl.innerHTML = buildProviderNotice({
                    kind: 'warning',
                    title: 'Could not load full details.',
                    message: error?.message || String(error),
                });
            }
            if (descSection && descEl) {
                if (hit.description && hit.description.trim()) {
                    descSection.style.display = 'block';
                    deferCall(descEl, () => renderCardHtmlSecure(hit.description, hit.title, descEl));
                } else {
                    descSection.style.display = 'none';
                    cleanupCreatorNotesContainer?.(descEl);
                    descEl.innerHTML = '';
                }
            }
        }
    }

    markCardAsImported(charId) {
        const grid = document.getElementById('aiccGrid');
        if (!grid) return;
        const card = grid.querySelector(`[data-aicc-id="${CSS.escape(String(charId))}"]`);
        if (!card) return;
        card.classList.add('in-library');
        card.classList.remove('possible-library');
        let badgesEl = card.querySelector('.browse-feature-badges');
        if (!badgesEl) {
            const imgWrap = card.querySelector('.browse-card-image');
            if (imgWrap) {
                imgWrap.insertAdjacentHTML('beforeend', '<div class="browse-feature-badges"></div>');
                badgesEl = imgWrap.querySelector('.browse-feature-badges');
            }
        }
        if (badgesEl) {
            badgesEl.querySelector('.possible-library')?.remove();
            if (!badgesEl.querySelector('.in-library')) {
                badgesEl.insertAdjacentHTML('afterbegin', '<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
            }
        }
    }

    async importSelected() {
        const selected = this.selected;
        if (!selected?.hit?.id) return;
        const cardInfo = selected.detail?.card || selected.hit;
        const btn = document.getElementById('aiccImportBtn');
        if (btn?.disabled) return;

        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Checking...';
        }

        let inheritedGalleryId = null;

        try {
            const duplicateMatches = await checkCharacterForDuplicatesAsync({
                name: cardInfo.title || cardInfo.name || '',
                creator: cardInfo.author || '',
                fullPath: String(cardInfo.id),
                description: stripHtml(cardInfo.description || ''),
            });

            if (this.selected !== selected) return;

            if (duplicateMatches && duplicateMatches.length > 0) {
                if (btn) btn.innerHTML = '<i class="fa-solid fa-exclamation-triangle"></i> Duplicate found...';
                const dupChoice = await showPreImportDuplicateWarning({
                    name: cardInfo.title || cardInfo.name || 'Unnamed',
                    creator: cardInfo.author || '',
                    fullPath: String(cardInfo.id),
                    avatarUrl: cardInfo.avatar || '/img/ai4.png',
                }, duplicateMatches);

                if (this.selected !== selected) return;

                if (dupChoice.choice === 'skip') {
                    showToast('Import cancelled', 'info');
                    this.setPreviewImportState(cardInfo, this.isInLocalLibrary(cardInfo));
                    return;
                }
                if (dupChoice.choice === 'replace') {
                    const toReplace = duplicateMatches[0].char;
                    inheritedGalleryId = getCharacterGalleryId(toReplace);
                    if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Replacing...';
                    const ok = await deleteCharacter(toReplace, false);
                    if (!ok) console.warn('[AICharacterCards] Could not delete existing character, importing anyway');
                }
            }

            if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Downloading PNG...';

            const provider = CoreAPI.getProvider('aicharactercards') || this.provider;
            const result = await provider.importCharacter(cardInfo.id, cardInfo, { inheritedGalleryId });
            if (!result?.success) throw new Error(result?.error || 'Import failed');

            const mediaUrls = result.embeddedMediaUrls || [];
            const galleryPageUrls = result.galleryPageUrls || [];
            const showSummary = (mediaUrls.length > 0 || galleryPageUrls.length > 0)
                && getSetting('importMediaAction') !== 'none';

            await finishBrowseImport({
                view: this,
                summaryArgs: {
                    mediaCharacters: [{
                        characterName: result.characterName,
                        name: result.characterName,
                        fileName: result.fileName,
                        avatar: result.fileName,
                        avatarUrl: result.avatarUrl,
                        mediaUrls,
                        galleryPageUrls,
                        galleryId: result.galleryId,
                        cardData: result.cardData,
                    }],
                },
                showSummary,
                closePreview: () => { if (this.selected === selected) this.closePreview(); },
                importBtn: this.selected === selected ? btn : null,
                characterName: result.characterName,
                avatarFileName: result.fileName,
                markImported: () => this.markCardAsImported(cardInfo.id),
            });
        } catch (error) {
            console.error('[AICharacterCards] Import failed:', error);
            showToast(`AICharacterCards import failed: ${error?.message || error}`, 'error');
            if (btn && this.selected === selected) {
                this.setPreviewImportState(cardInfo, this.isInLocalLibrary(cardInfo));
            }
        }
    }
}

// ========================================
// PROVIDER
// ========================================

let _cachedLinkNode = null;

export class AiccProvider extends ProviderBase {
    constructor() {
        super();
        this.view = new AiccBrowseView(this);
        this.importingIds = new Set();
        this.api = null;
    }

    // ── Identity ────────────────────────────────────────────

    get id() { return 'aicharactercards'; }
    get name() { return 'AICharacterCards'; }
    get icon() { return 'fa-solid fa-id-card'; }
    get iconUrl() { return AICC_ICON_URL; }
    get browseView() { return this.view; }
    get hasView() { return true; }
    get supportsImport() { return true; }
    get supportsInAppPreview() { return true; }
    get supportsBulkLink() { return true; }

    // ── Lifecycle ───────────────────────────────────────────

    async init(api) {
        await super.init(api);
        this.api = api;
    }

    renderFilterBar() { return this.view.renderFilterBar(); }
    renderView() { return this.view.renderView(); }
    renderModals() { return this.view.renderModals(); }

    async activate(container, options = {}) {
        this.view.activate(container, options);
    }

    deactivate() {
        this.view.deactivate();
    }

    // ── Character Linking ───────────────────────────────────

    getLinkInfo(char) {
        const info = char?.data?.extensions?.aicharactercards ?? char?.extensions?.aicharactercards;
        const id = String(info?.id ?? '').trim();
        if (!isValidAiccId(id)) return null;
        return {
            providerId: this.id,
            id,
            fullPath: id,
            linkedAt: info?.linkedAt || null,
        };
    }

    setLinkInfo(char, linkInfo) {
        if (!char) return;
        if (!linkInfo) {
            if (char.data?.extensions) delete char.data.extensions.aicharactercards;
            if (char.extensions) delete char.extensions.aicharactercards;
            return;
        }
        const id = String(linkInfo.id ?? linkInfo.fullPath ?? '').trim();
        if (!isValidAiccId(id)) throw new Error('Invalid AICharacterCards character ID');
        char.data ??= {};
        char.data.extensions ??= { ...char.extensions };
        const previous = char.data.extensions.aicharactercards || {};
        char.data.extensions.aicharactercards = {
            ...previous,
            id,
            author: linkInfo.author ?? previous.author ?? '',
            linkedAt: linkInfo.linkedAt || previous.linkedAt || new Date().toISOString(),
        };
    }

    getCharacterUrl(linkInfo) {
        const id = linkInfo?.id ?? linkInfo?.fullPath;
        return isValidAiccId(id) ? getAiccCharacterUrl(id) : null;
    }

    getListingName(hit) { return hit?.title || hit?.name || null; }

    openLinkUI(char) {
        CoreAPI.openProviderLinkModal?.(char);
    }

    openBulkLinkUI() {
        CoreAPI.openBulkAutoLinkModal?.();
    }

    // ── URL Handling ────────────────────────────────────────

    canHandleUrl(url) {
        if (!url) return false;
        try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            return /^(www\.)?aicharactercards\.com$/i.test(u.hostname)
                && /^\/cards\/[a-z0-9_-]+\/?$/i.test(u.pathname)
                && isValidAiccId(u.pathname.split('/')[2]);
        } catch {
            return false;
        }
    }

    parseUrl(url) {
        if (!this.canHandleUrl(url)) return null;
        const u = new URL(url.startsWith('http') ? url : `https://${url}`);
        return u.pathname.split('/')[2] || null;
    }

    // ── In-App Preview ──────────────────────────────────────

    async buildPreviewObject(_char, link) {
        const id = String(link?.id ?? link?.fullPath ?? '').trim();
        if (!isValidAiccId(id)) return null;
        const detail = await fetchAiccDetail(id);
        return detail?.card || null;
    }

    openPreview(hit) {
        if (!hit) return;
        const original = this.view.hits.find(item => item.id === String(hit.id));
        return this.view.openPreview(original || hit);
    }

    // ── Remote Data & Link Stats ────────────────────────────

    async fetchMetadata(id) {
        const detail = await fetchAiccDetail(id, { refresh: true });
        return detail?.card || null;
    }

    async fetchRemoteCard(linkInfo) {
        const id = String(linkInfo?.id ?? linkInfo?.fullPath ?? '').trim();
        if (!isValidAiccId(id)) return null;
        try {
            const [pngBuffer, detail] = await Promise.all([
                downloadAiccPng(id),
                fetchAiccDetail(id, { refresh: true }).catch(() => null),
            ]);
            const parsed = await parseLocalCardFile({
                name: `aicc_${id}.png`,
                type: 'image/png',
                arrayBuffer: async () => pngBuffer,
            });
            const meta = detail?.card || {};
            return buildAiccV2Card(parsed.cardData, {
                id,
                fallbackName: meta.title || meta.name || '',
                fallbackAuthor: meta.author || '',
                fallbackTags: meta.tags || [],
            });
        } catch (err) {
            debugLog?.('[AiccProvider] fetchRemoteCard failed:', id, err?.message || err);
            return null;
        }
    }

    async fetchLinkStats(linkInfo) {
        const id = String(linkInfo?.id ?? linkInfo?.fullPath ?? '').trim();
        if (!isValidAiccId(id)) return null;
        try {
            const detail = await fetchAiccDetail(id, { refresh: true });
            const card = detail?.card;
            if (!card) return null;
            _cachedLinkNode = card;
            return {
                stat1: card.downloadCount || 0,
                stat2: card.ratingAvg != null ? parseFloat(Number(card.ratingAvg).toFixed(1)) : 0,
                stat3: card.tokenCount || 0,
            };
        } catch (err) {
            debugLog?.('[AiccProvider] fetchLinkStats failed:', id, err?.message || err);
            return null;
        }
    }

    get linkStatFields() {
        return {
            stat1: { icon: 'fa-solid fa-download', label: 'Downloads' },
            stat2: { icon: 'fa-solid fa-star', label: 'Avg Rating' },
            stat3: { icon: 'fa-solid fa-coins', label: 'Tokens' },
        };
    }

    getCachedLinkNode() { return _cachedLinkNode; }
    clearCachedLinkNode() { _cachedLinkNode = null; }

    // ── Bulk Linking & Import Match ─────────────────────────

    async searchForBulkLink(name, creator) {
        try {
            const query = String(name || '').trim();
            if (!query) return [];
            const data = await searchAiccCards({
                page: 1,
                limit: 20,
                query,
                sort: 'popular',
                nsfw: true,
            });
            const creatorLower = String(creator || '').trim().toLowerCase();
            const cards = data.cards || [];
            const sorted = creatorLower
                ? [...cards].sort((a, b) => {
                    const aMatch = (a.author || '').toLowerCase() === creatorLower ? 1 : 0;
                    const bMatch = (b.author || '').toLowerCase() === creatorLower ? 1 : 0;
                    return bMatch - aMatch;
                })
                : cards;
            return sorted.slice(0, 15).map(c => ({
                id: c.id,
                fullPath: c.id,
                name: c.title || c.name,
                avatarUrl: c.avatar,
                rating: c.ratingAvg || 0,
                starCount: c.ratingCount || 0,
                description: stripHtml(c.description || c.excerpt || ''),
                tagline: (c.tags || []).slice(0, 4).join(', '),
                nTokens: c.tokenCount || 0,
                author: c.author || '',
            }));
        } catch (err) {
            debugLog?.('[AiccProvider] searchForBulkLink failed:', err?.message || err);
            return [];
        }
    }

    async searchForImportMatch(name, creator) {
        if (!name) return null;
        try {
            const results = await this.searchForBulkLink(name, creator || '');
            if (!results.length) return null;
            const norm = name.toLowerCase().trim();
            const exact = results.find(r => (r.name || '').toLowerCase().trim() === norm);
            const best = exact || results[0];
            return { id: best.id, fullPath: best.fullPath, hasGallery: false };
        } catch (err) {
            debugLog?.('[AiccProvider] searchForImportMatch failed:', err?.message || err);
            return null;
        }
    }

    // ── Import Pipeline ─────────────────────────────────────

    async importCharacter(id, hitData = null, options = {}) {
        const safeId = String(id ?? '').trim();
        if (!isValidAiccId(safeId)) {
            return { success: false, error: 'Invalid AICharacterCards character ID' };
        }
        if (this.importingIds.has(safeId)) {
            return { success: false, error: 'This AICharacterCards character is already being imported' };
        }
        this.importingIds.add(safeId);

        try {
            options.signal?.throwIfAborted?.();

            const pngBuffer = await downloadAiccPng(safeId, { signal: options.signal });
            options.signal?.throwIfAborted?.();

            // Extract embedded V2/V3 card metadata from the downloaded PNG
            const parsed = await parseLocalCardFile({
                name: `aicc_${safeId}.png`,
                type: 'image/png',
                arrayBuffer: async () => pngBuffer,
            });

            // Resolve metadata fallback (author, tags, avatar)
            let meta = hitData && typeof hitData === 'object' ? hitData : null;
            if (!meta?.author) {
                const detail = await fetchAiccDetail(safeId, { signal: options.signal }).catch(() => null);
                if (detail?.card) meta = { ...meta, ...detail.card };
            }

            const author = meta?.author || parsed.cardData.creator || '';
            const characterCard = buildAiccV2Card(parsed.cardData, {
                id: safeId,
                fallbackName: meta?.title || meta?.name || '',
                fallbackAuthor: author,
                fallbackTags: meta?.tags || [],
            });
            const characterName = characterCard.data.name || meta?.title || meta?.name || 'Unnamed';

            assignGalleryId(characterCard, options, this.api || CoreAPI);
            clearAiccDetailCache(safeId);

            const avatarUrl = meta?.avatar || (meta?.imageUrl ? getAiccAvatarUrl(meta.imageUrl) : null);
            options.signal?.throwIfAborted?.();

            const result = await importFromPng({
                characterCard,
                imageBuffer: pngBuffer,
                fileName: `aicc_${slugify(characterName)}.png`,
                characterName,
                hasGallery: false,
                providerCharId: safeId,
                fullPath: safeId,
                avatarUrl,
                api: this.api || CoreAPI,
            });

            if (result.success) {
                this.view.markCardAsImported(safeId);
            }
            return result;
        } catch (error) {
            debugLog?.('[AiccProvider] importCharacter failed:', safeId, error?.message || error);
            return { success: false, error: error?.message || String(error) };
        } finally {
            this.importingIds.delete(safeId);
        }
    }
}

const aiccProvider = new AiccProvider();
export default aiccProvider;
