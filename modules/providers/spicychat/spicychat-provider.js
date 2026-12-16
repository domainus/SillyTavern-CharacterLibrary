// SpicyChat Online Provider - native Character Library browse, preview, and import
//
// Inspired by and adapted from the community 124kir fork.
// Uses SpicyChat's public read-only catalog & detail endpoints:
// no account login/cookies, no hidden definition extraction, works without cl-helper.

import { ProviderBase } from '../provider-interface.js';
import { BrowseView } from '../browse-view.js';
import CoreAPI from '../../core-api.js';
import {
    IMG_PLACEHOLDER,
    BROWSE_PURIFY_CONFIG,
    assignGalleryId,
    importFromPng,
    fetchWithProxy,
    finishBrowseImport,
    renderBrowseError,
    buildProviderNotice,
    copyTextToClipboard,
    formatNumber,
    skeletonLines,
    deferRender,
    deferCall,
    isMobileMode,
    slugify,
} from '../provider-utils.js';
import {
    searchSpicyCharacters,
    fetchSpicyDetail,
    parseSpicyDetail,
    isSpicyImportable,
} from './spicychat-api.js';

const {
    escapeHtml,
    showToast,
    debugLog,
    getSetting,
    setSetting,
    getProviderExcludeTags,
    formatRichText,
    safePurify,
    renderCardHtmlSecure,
    cleanupCreatorNotesContainer,
    renderSkeletonGrid,
    checkCharacterForDuplicatesAsync,
    showPreImportDuplicateWarning,
    getCharacterGalleryId,
    deleteCharacter,
} = CoreAPI;

const SAFE_ID_RE = /^[a-z0-9_-]{4,128}$/i;
const safeId = value => SAFE_ID_RE.test(String(value || '').trim());

function buildCard(detail) {
    const id = String(detail.id);
    return {
        spec: 'chara_card_v2',
        spec_version: '2.0',
        data: {
            name: detail.name || 'Unnamed',
            description: detail.description || '',
            personality: detail.personality || '',
            scenario: detail.scenario || '',
            first_mes: detail.firstMessage || '',
            mes_example: detail.examples || '',
            system_prompt: detail.systemPrompt || '',
            post_history_instructions: detail.postHistory || '',
            creator_notes: detail.tagline || '',
            creator: detail.creator || '',
            character_version: '',
            tags: detail.tags || [],
            alternate_greetings: detail.alternateGreetings || [],
            extensions: {
                spicychat: {
                    id,
                    path: id,
                    pageName: detail.name,
                    linkedAt: new Date().toISOString(),
                    tagline: detail.tagline || '',
                },
            },
        },
    };
}

class SpicyChatBrowseView extends BrowseView {
    constructor(provider) {
        super(provider);
        this.page = 1;
        this.query = '';
        this.sort = 'trending';
        this.nsfw = getSetting('spicyNsfw') === true;
        this.hideHidden = getSetting('spicyHideHiddenDefinitions') === true;
        this.hideOwned = false;
        this.hidePossible = false;
        this.tagInclude = new Set();
        this.tagExclude = new Set();
        this.tagFacets = [];
        this.tagSearch = '';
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

    get previewModalId() { return 'spicyCharModal'; }

    getSearchInputId(mode) { return mode === 'character' ? 'spicySearch' : null; }

    getSearchPlaceholder(mode) {
        return mode === 'character' ? 'Search SpicyChat characters...' : super.getSearchPlaceholder(mode);
    }

    getSettingsConfig() {
        return {
            browseSortOptions: [
                { value: 'trending', label: 'Trending' },
                { value: 'rating', label: 'Top Rated' },
                { value: 'popular', label: 'Popular' },
                { value: 'newest', label: 'Newest' },
            ],
            followingSortOptions: [],
            viewModes: [],
        };
    }

    applyDefaults(defaults) {
        if (!defaults) return;
        if (defaults.sort && this.getSettingsConfig().browseSortOptions.some(o => o.value === defaults.sort)) {
            this.sort = defaults.sort;
            const sortEl = document.getElementById('spicySort');
            if (sortEl) {
                sortEl.value = defaults.sort;
                sortEl._customSelect?.update?.();
            }
        }
        if (defaults.hideOwned) {
            this.hideOwned = true;
            const el = document.getElementById('spicyFilterHideOwned');
            if (el) el.checked = true;
        }
        if (defaults.hidePossible) {
            this.hidePossible = true;
            const el = document.getElementById('spicyFilterHidePossible');
            if (el) el.checked = true;
        }
        this.updateFiltersButton();
    }

    get mobileFilterIds() {
        return {
            sort: 'spicySort',
            tags: 'spicyTagsSummary',
            filters: 'spicyFiltersBtn',
            nsfw: 'spicyNsfw',
            refresh: 'spicyRefresh',
        };
    }

    _getImageGridIds() { return ['spicyGrid']; }

    _extractProviderIds(char, ids) {
        const link = this.provider?.getLinkInfo?.(char);
        if (link?.id) ids.add(String(link.id));
    }

    isInLocalLibrary(hit) {
        if (hit?.id && this._lookup.byProviderId.has(String(hit.id))) return true;
        const name = (hit?.name || '').toLowerCase().trim();
        const creator = (hit?.creator || '').toLowerCase().trim();
        if (name && creator && this._lookup.byNameAndCreator.has(`${name}|${creator}`)) return true;
        return false;
    }

    isPossibleMatchHit(hit) {
        if (this.isInLocalLibrary(hit)) return false;
        return this.isCharPossibleMatch(hit?.name || '', hit?.creator || '');
    }

    _cardPossibleTier(card, name) {
        const creator = card.dataset.spicyCreator || '';
        return this.getPossibleMatchTier(name, creator);
    }

    refreshInLibraryBadges() {
        const grid = document.getElementById('spicyGrid');
        if (!grid) return;
        for (const card of grid.querySelectorAll('.browse-card.in-library')) {
            const hit = {
                id: card.dataset.spicyId,
                name: card.querySelector('.browse-card-name')?.textContent || '',
                creator: card.dataset.spicyCreator || '',
            };
            if (this.isInLocalLibrary(hit)) continue;
            card.classList.remove('in-library');
            card.querySelector('.browse-feature-badge.in-library')?.remove();
        }
        super.refreshInLibraryBadges(card => this.isInLocalLibrary({
            id: card.dataset.spicyId,
            name: card.querySelector('.browse-card-name')?.textContent || '',
            creator: card.dataset.spicyCreator || '',
        }));
    }

    renderFilterBar() {
        const sortOpt = (value, label) =>
            `<option value="${value}" ${this.sort === value ? 'selected' : ''}>${label}</option>`;
        return `
            <div class="browse-sort-container">
                <select id="spicySort" class="glass-select" aria-label="SpicyChat sorting" title="Sort order">
                    ${sortOpt('trending', '🔥 Trending')}
                    ${sortOpt('rating', '⭐ Top Rated')}
                    ${sortOpt('popular', '👑 Popular')}
                    ${sortOpt('newest', '🆕 Newest')}
                </select>
            </div>

            <div class="browse-tags-dropdown-container" style="position: relative;">
                <button type="button" id="spicyTagsSummary" class="glass-btn" aria-controls="spicyTagsPanel" title="Tag filters">
                    <i class="fa-solid fa-tags"></i> <span id="spicyTagsBtnLabel">Tags</span>
                </button>
                <div id="spicyTagsPanel" class="dropdown-menu browse-tags-dropdown hidden">
                    <div class="browse-tags-search-row">
                        <input id="spicyTagSearch" type="search" placeholder="Find or add tag..." autocomplete="one-time-code" aria-label="Find SpicyChat tags">
                        <button id="spicyTagClear" type="button" class="glass-btn icon-only" title="Clear all tag filters">
                            <i class="fa-solid fa-rotate-left"></i>
                        </button>
                    </div>
                    <div id="spicyTagOptions" class="browse-tags-list"></div>
                    <div class="spicy-tags-hint">Click tag: include &rarr; exclude &rarr; off. Include matches any selected tag.</div>
                </div>
            </div>

            <div class="browse-more-filters" style="position: relative;">
                <button type="button" id="spicyFiltersBtn" class="glass-btn" title="Additional filters">
                    <i class="fa-solid fa-sliders"></i> <span>Features</span>
                </button>
                <div id="spicyFiltersDropdown" class="dropdown-menu browse-features-dropdown hidden" style="width: 260px;">
                    <div class="dropdown-section-title">Definitions:</div>
                    <label class="filter-checkbox" title="Only show SpicyChat characters with public definitions (required for import)">
                        <input type="checkbox" id="spicyHideHidden"> <i class="fa-solid fa-lock-open"></i> Hide Hidden Definitions
                    </label>
                    <div class="dropdown-section-title">Library:</div>
                    <label class="filter-checkbox">
                        <input type="checkbox" id="spicyFilterHideOwned"> <i class="fa-solid fa-check"></i> Hide Owned Characters
                    </label>
                    <label class="filter-checkbox">
                        <input type="checkbox" id="spicyFilterHidePossible"> <i class="fa-solid fa-check" style="color: #f0a500;"></i> Hide Possible Matches
                    </label>
                </div>
            </div>

            <button type="button" id="spicyNsfw" class="glass-btn nsfw-toggle" title="Toggle NSFW content">
                <i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>
            </button>

            <button id="spicyRefresh" type="button" class="glass-btn icon-only" title="Refresh">
                <i class="fa-solid fa-sync"></i>
            </button>
        `;
    }

    renderView() {
        return `
            <div class="browse-section" id="spicyBrowseSection">
                <div class="browse-search-bar">
                    <div class="browse-search-input-wrapper">
                        <i class="fa-solid fa-search"></i>
                        <input id="spicySearch" type="search" placeholder="Search SpicyChat characters..." autocomplete="one-time-code" maxlength="140">
                        <button id="spicyClearSearchBtn" class="browse-search-clear hidden" type="button" title="Clear search">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                        <button id="spicySubmit" class="browse-search-submit" type="button" aria-label="Search">
                            <i class="fa-solid fa-arrow-right"></i>
                        </button>
                    </div>
                </div>
                <div id="spicyStatus" class="spicy-status-bar hidden" role="status" aria-live="polite"></div>
                <div id="spicyGrid" class="browse-grid"></div>
                <div class="browse-load-more" id="spicyLoadMore" style="display: none;">
                    <button id="spicyMoreBtn" class="glass-btn" type="button">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>
        `;
    }

    renderModals() {
        return `
            <div id="spicyCharModal" class="modal-overlay hidden" role="dialog" aria-modal="true" aria-label="SpicyChat character preview">
                <div class="modal-glass browse-char-modal">
                    <div class="modal-header">
                        <div class="browse-char-header-info">
                            <img id="spicyCharAvatar" src="/img/ai4.png" alt="" class="browse-char-avatar" role="button" tabindex="0" title="View full-size avatar" aria-label="View full-size avatar">
                            <div>
                                <h2 id="spicyCharName">Character</h2>
                                <p class="browse-char-meta" id="spicyCharAuthor"></p>
                            </div>
                        </div>
                        <div class="modal-controls">
                            <button id="spicyCopyUrlBtn" type="button" class="action-btn secondary icon-only browse-copy-url-btn" title="Copy character URL">
                                <i class="fa-solid fa-link"></i>
                            </button>
                            <a id="spicyOpenOriginal" href="#" target="_blank" rel="noopener noreferrer" class="action-btn secondary" title="Open on SpicyChat">
                                <i class="fa-solid fa-external-link"></i> Open
                            </a>
                            <button id="spicyImport" type="button" class="action-btn primary" disabled>
                                <i class="fa-solid fa-spinner fa-spin"></i> Checking...
                            </button>
                            <button id="spicyClose" type="button" class="close-btn" aria-label="Close">&times;</button>
                        </div>
                    </div>
                    <div class="browse-char-body">
                        <div class="browse-char-tagline" id="spicyCharTaglineBox" style="display: none;">
                            <i class="fa-solid fa-quote-left"></i>
                            <div id="spicyCharTagline" class="browse-tagline-text"></div>
                        </div>
                        <div class="browse-char-meta-grid">
                            <div class="browse-char-stats">
                                <div class="browse-stat">
                                    <i class="fa-solid fa-message"></i>
                                    <span id="spicyCharMessages">0</span> messages
                                </div>
                                <div class="browse-stat" id="spicyCharVisibility">
                                    <i class="fa-solid fa-circle-info"></i>
                                    <span>Loading definition status...</span>
                                </div>
                            </div>
                            <div id="spicyCharTags" class="browse-char-tags"></div>
                        </div>
                        <div id="spicyDetailStatus" role="status" aria-live="polite" style="display: none;"></div>
                        <div class="browse-char-section" id="spicyCharDescriptionSection" style="display: none;">
                            <h3 class="browse-section-title" data-section="spicyCharDescription" data-label="Description" data-icon="fa-solid fa-scroll" title="Click to expand">
                                <i class="fa-solid fa-scroll"></i> Description
                            </h3>
                            <div id="spicyCharDescription" class="scrolling-text"></div>
                        </div>
                        <div class="browse-char-section" id="spicyCharScenarioSection" style="display: none;">
                            <h3 class="browse-section-title" data-section="spicyCharScenario" data-label="Scenario" data-icon="fa-solid fa-theater-masks" title="Click to expand">
                                <i class="fa-solid fa-theater-masks"></i> Scenario
                            </h3>
                            <div id="spicyCharScenario" class="scrolling-text"></div>
                        </div>
                        <div class="browse-char-section" id="spicyCharFirstMessageSection" style="display: none;">
                            <h3 class="browse-section-title" data-section="spicyCharFirstMessage" data-label="First Message" data-icon="fa-solid fa-message" title="Click to expand">
                                <i class="fa-solid fa-message"></i> First Message
                            </h3>
                            <div id="spicyCharFirstMessage" class="scrolling-text first-message-preview"></div>
                        </div>
                        <div class="browse-char-section" id="spicyCharAltGreetingsSection" style="display: none;">
                            <h3 class="browse-section-title" data-section="browseAltGreetings" data-label="Alternate Greetings" data-icon="fa-solid fa-comments" title="Click to expand">
                                <i class="fa-solid fa-comments"></i> Alternate Greetings <span class="browse-section-count" id="spicyCharAltGreetingsCount"></span>
                            </h3>
                            <div id="spicyCharAltGreetings" class="browse-alt-greetings-list"></div>
                        </div>
                        <div class="browse-char-section browse-section-collapsed" id="spicyCharExamplesSection" style="display: none;">
                            <h3 class="browse-section-title" data-section="spicyCharExamples" data-label="Example Dialogues" data-icon="fa-solid fa-comments" title="Click to expand">
                                <i class="fa-solid fa-comments"></i> Example Dialogues
                                <span class="browse-section-inline-toggle" title="Toggle inline"><i class="fa-solid fa-chevron-down"></i></span>
                            </h3>
                            <div id="spicyCharExamples" class="scrolling-text"></div>
                        </div>
                    </div>
                </div>
            </div>
        `;
    }

    init() {
        super.init();
        this.buildLocalLibraryLookup();

        const sortEl = document.getElementById('spicySort');
        if (sortEl) CoreAPI.initCustomSelect?.(sortEl);

        const grid = document.getElementById('spicyGrid');
        if (grid) {
            grid.addEventListener('click', e => {
                // Clickable tag chips on grid cards: click = include, Shift+click = exclude
                const tagChip = e.target.closest('.browse-card-tag.browse-tag-clickable');
                if (tagChip) {
                    e.stopPropagation();
                    const tag = tagChip.dataset.tag;
                    if (tag) this.applyTagChipFilter(tag, e.shiftKey);
                    return;
                }
                const card = e.target.closest('.browse-card[data-spicy-id]');
                if (!card) return;
                const hit = this.hits.find(h => h.id === card.dataset.spicyId);
                if (hit) void this.openPreview(hit);
            });
            this.observeImages(grid);
        }

        const searchInput = document.getElementById('spicySearch');
        const clearBtn = document.getElementById('spicyClearSearchBtn');
        document.getElementById('spicySubmit')?.addEventListener('click', () => this.newSearch());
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

        document.getElementById('spicySort')?.addEventListener('change', () => this.newSearch());

        document.getElementById('spicyNsfw')?.addEventListener('click', () => {
            this.nsfw = !this.nsfw;
            setSetting('spicyNsfw', this.nsfw);
            this.updateNsfwButton();
            this.newSearch();
        });

        const tagsPanel = document.getElementById('spicyTagsPanel');
        const filtersDropdown = document.getElementById('spicyFiltersDropdown');

        document.getElementById('spicyTagsSummary')?.addEventListener('click', e => {
            e.stopPropagation();
            CoreAPI.closeAllTopbarDropdowns?.();
            filtersDropdown?.classList.add('hidden');
            tagsPanel?.classList.toggle('hidden');
        });
        tagsPanel?.addEventListener('click', e => e.stopPropagation());

        const tagSearchInput = document.getElementById('spicyTagSearch');
        tagSearchInput?.addEventListener('input', e => {
            this.tagSearch = e.target.value.trim().toLocaleLowerCase();
            this.renderTagOptions();
        });
        tagSearchInput?.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                e.preventDefault();
                const raw = tagSearchInput.value.trim();
                if (!raw) return;
                this.addTagFromInput(raw, e.shiftKey);
                tagSearchInput.value = '';
                this.tagSearch = '';
                this.renderTagOptions();
            }
        });

        document.getElementById('spicyTagClear')?.addEventListener('click', () => {
            this.tagInclude.clear();
            this.tagExclude.clear();
            this.renderTagOptions();
            this.newSearch();
        });

        document.getElementById('spicyFiltersBtn')?.addEventListener('click', e => {
            e.stopPropagation();
            CoreAPI.closeAllTopbarDropdowns?.();
            tagsPanel?.classList.add('hidden');
            filtersDropdown?.classList.toggle('hidden');
        });
        filtersDropdown?.addEventListener('click', e => e.stopPropagation());

        document.getElementById('spicyHideHidden')?.addEventListener('change', e => {
            this.hideHidden = e.target.checked;
            setSetting('spicyHideHiddenDefinitions', this.hideHidden);
            this.updateFiltersButton();
            this.newSearch();
        });
        document.getElementById('spicyFilterHideOwned')?.addEventListener('change', e => {
            this.hideOwned = e.target.checked;
            this.updateFiltersButton();
            this.rerenderFilteredGrid();
        });
        document.getElementById('spicyFilterHidePossible')?.addEventListener('change', e => {
            this.hidePossible = e.target.checked;
            this.updateFiltersButton();
            this.rerenderFilteredGrid();
        });

        this._registerDropdownDismiss([
            { dropdownId: 'spicyTagsPanel', buttonId: 'spicyTagsSummary' },
            { dropdownId: 'spicyFiltersDropdown', buttonId: 'spicyFiltersBtn' },
        ]);

        document.getElementById('spicyRefresh')?.addEventListener('click', () => this.newSearch());
        document.getElementById('spicyMoreBtn')?.addEventListener('click', () => { void this.loadMore(); });
        this.wirePreview();
    }

    wirePreview() {
        const modal = document.getElementById('spicyCharModal');
        if (!modal || modal.dataset.spicyWired) return;
        modal.dataset.spicyWired = '1';

        BrowseView.wireTitleScroll(
            document.getElementById('spicyCharName'),
            modal,
            modal.querySelector('.browse-char-modal')
        );

        const avatar = modal.querySelector('#spicyCharAvatar');
        const openAvatar = event => {
            if (isMobileMode()) return;
            event.stopPropagation();
            const source = this.selected?.detail?.avatar || this.selected?.hit?.avatar;
            if (!source) return;
            try {
                const url = new URL(source);
                if (url.protocol !== 'https:') return;
                // SpicyChat CDN thumbnails can include ?class=avatar256x256; omit for full resolution.
                if (url.hostname === 'cdn.nd-api.com') url.searchParams.delete('class');
                BrowseView.openAvatarViewer(url.href, avatar.src);
            } catch (error) {
                console.warn('[SpicyChat] Cannot open full-size avatar:', error?.message || error);
            }
        };
        avatar?.addEventListener('click', openAvatar);
        avatar?.addEventListener('keydown', event => {
            if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                openAvatar(event);
            }
        });

        modal.querySelector('#spicyCopyUrlBtn')?.addEventListener('click', () => {
            const url = this.selected?.detail?.url || this.selected?.hit?.url;
            if (url) copyTextToClipboard(url, 'Character URL copied');
        });

        // Clickable tag chips in preview modal (click = include, Shift+click = exclude)
        modal.querySelector('#spicyCharTags')?.addEventListener('click', e => {
            const chip = e.target.closest('.browse-tag.browse-tag-clickable[data-tag]');
            if (!chip) return;
            const tag = chip.dataset.tag;
            if (!tag) return;
            this.closePreview();
            this.applyTagChipFilter(tag, e.shiftKey);
        });

        modal.querySelector('#spicyClose')?.addEventListener('click', () => this.closePreview());
        modal.addEventListener('click', e => { if (e.target === modal) this.closePreview(); });
        modal.querySelector('#spicyImport')?.addEventListener('click', () => { void this.importSelected(); });

        window.registerOverlay?.({ id: 'spicyCharModal', tier: 7, close: () => this.closePreview() });
    }

    applyTagChipFilter(tag, exclude = false) {
        const canonical = this.findCanonicalTag(tag);
        if (exclude) {
            this.tagInclude.delete(canonical);
            this.tagExclude.add(canonical);
            showToast(`Excluded tag "${canonical}"`, 'info');
        } else {
            this.tagExclude.delete(canonical);
            this.tagInclude.add(canonical);
            showToast(`Filtering by tag "${canonical}"`, 'info');
        }
        this.renderTagOptions();
        if (this.active) this.newSearch();
    }

    findCanonicalTag(rawTag) {
        const lower = String(rawTag || '').trim().toLocaleLowerCase();
        const facetMatch = this.tagFacets.find(t => t.name.toLocaleLowerCase() === lower);
        return facetMatch ? facetMatch.name : String(rawTag || '').trim();
    }

    addTagFromInput(raw, exclude = false) {
        const tag = this.findCanonicalTag(raw);
        if (!tag) return;
        if (exclude) {
            this.tagInclude.delete(tag);
            this.tagExclude.add(tag);
        } else {
            this.tagExclude.delete(tag);
            this.tagInclude.add(tag);
        }
        this.renderTagOptions();
        this.newSearch();
    }

    updateNsfwButton() {
        const btn = document.getElementById('spicyNsfw');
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
        const btn = document.getElementById('spicyFiltersBtn');
        if (!btn) return;
        const count = [this.hideHidden, this.hideOwned, this.hidePossible].filter(Boolean).length;
        btn.classList.toggle('has-filters', count > 0);
        const span = btn.querySelector('span');
        if (span) span.textContent = count > 0 ? `Features (${count})` : 'Features';
    }

    activate(container, options = {}) {
        this.active = true;
        this.nsfw = getSetting('spicyNsfw') === true;
        this.hideHidden = getSetting('spicyHideHiddenDefinitions') === true;

        if (options.domRecreated) {
            this.query = '';
            this.sort = 'trending';
            this.tagFacets = [];
            this.tagSearch = '';
            this.hits = [];
            this.ids.clear();
            this.page = 1;
            this.hasMore = true;
            this.loading = false;
            this.renderedCount = 0;
        }
        super.activate(container, options);
        this.buildLocalLibraryLookup();

        const input = document.getElementById('spicySearch');
        if (input) input.value = this.query;
        document.getElementById('spicyClearSearchBtn')?.classList.toggle('hidden', !this.query);

        const sort = document.getElementById('spicySort');
        if (sort) {
            sort.value = this.sort;
            sort._customSelect?.update?.();
        }
        const hideHiddenEl = document.getElementById('spicyHideHidden');
        if (hideHiddenEl) hideHiddenEl.checked = this.hideHidden;
        const hideOwnedEl = document.getElementById('spicyFilterHideOwned');
        if (hideOwnedEl) hideOwnedEl.checked = this.hideOwned;
        const hidePossibleEl = document.getElementById('spicyFilterHidePossible');
        if (hidePossibleEl) hidePossibleEl.checked = this.hidePossible;

        this.updateNsfwButton();
        this.updateFiltersButton();
        this.renderTagOptions();

        const grid = document.getElementById('spicyGrid');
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
        CoreAPI.setBrowseAltGreetings?.(null);
        const descEl = document.getElementById('spicyCharDescription');
        if (descEl) {
            cleanupCreatorNotesContainer(descEl);
            descEl.innerHTML = '';
        }
        for (const id of ['spicyCharScenario', 'spicyCharFirstMessage', 'spicyCharAltGreetings', 'spicyCharExamples', 'spicyCharTags', 'spicyDetailStatus']) {
            const el = document.getElementById(id);
            if (el) el.innerHTML = '';
        }
    }

    closePreview() {
        this.detailToken++;
        this.selected = null;
        this.cleanupPreviewModal();
        document.getElementById('spicyCharModal')?.classList.add('hidden');
    }

    canLoadMore() { return this.active && this.hasMore && !this.loading; }

    loadMore() { return this.loadPage(false); }

    newSearch() {
        this.query = document.getElementById('spicySearch')?.value?.trim() || '';
        this.sort = document.getElementById('spicySort')?.value || 'trending';
        document.getElementById('spicyClearSearchBtn')?.classList.toggle('hidden', !this.query);
        void this.loadPage(true);
    }

    passesClientFilters(hit) {
        if (!this.nsfw && hit.isNsfw) return false;
        if (this.hideHidden && !hit.definitionVisible) return false;
        if (this.hideOwned && this.isInLocalLibrary(hit)) return false;
        if (this.hidePossible && this.isPossibleMatchHit(hit)) return false;
        return true;
    }

    rerenderFilteredGrid() {
        const grid = document.getElementById('spicyGrid');
        if (!grid) return;
        grid.innerHTML = '';
        this.renderedCount = 0;
        this.renderGrid();
    }

    renderTagOptions() {
        const list = document.getElementById('spicyTagOptions');
        const summary = document.getElementById('spicyTagsSummary');
        const label = document.getElementById('spicyTagsBtnLabel');
        const activeCount = this.tagInclude.size + this.tagExclude.size;

        if (summary) summary.classList.toggle('has-filters', activeCount > 0);
        if (label) {
            label.innerHTML = activeCount > 0 ? `Tags <span class="tag-count">(${activeCount})</span>` : 'Tags';
        }
        if (!list) return;

        // Preserve selected tags even when the current facet page has no matching entries.
        const known = new Map(this.tagFacets.map(t => [t.name, t.count]));
        for (const tag of [...this.tagInclude, ...this.tagExclude]) {
            if (!known.has(tag)) known.set(tag, null);
        }

        const searchLower = this.tagSearch;
        const matches = [...known.entries()]
            .filter(([tag]) => !searchLower || tag.toLocaleLowerCase().includes(searchLower))
            .sort(([a, countA], [b, countB]) => {
                const rankA = this.tagInclude.has(a) ? 0 : this.tagExclude.has(a) ? 1 : 2;
                const rankB = this.tagInclude.has(b) ? 0 : this.tagExclude.has(b) ? 1 : 2;
                if (rankA !== rankB) return rankA - rankB;
                return (countB || 0) - (countA || 0) || a.localeCompare(b);
            });

        const rawInput = document.getElementById('spicyTagSearch')?.value?.trim() || '';
        const hasExact = rawInput && matches.some(([tag]) => tag.toLocaleLowerCase() === searchLower);
        const showCustomAdd = rawInput.length >= 2 && !hasExact;

        if (!matches.length && !showCustomAdd) {
            list.innerHTML = '<div class="browse-tags-empty">No tags in current results</div>';
            return;
        }

        const customAddHtml = showCustomAdd ? `
            <div class="browse-tag-filter-item browse-tag-custom-add" data-custom-tag="${escapeHtml(rawInput)}">
                <button type="button" class="browse-tag-state-btn state-include" title="Add tag filter"><i class="fa-solid fa-plus"></i></button>
                <span class="tag-label">Add <strong>${escapeHtml(rawInput)}</strong> as filter</span>
            </div>
        ` : '';

        list.innerHTML = customAddHtml + matches.map(([tag, count]) => {
            const included = this.tagInclude.has(tag);
            const excluded = this.tagExclude.has(tag);
            const stateClass = included ? 'state-include' : excluded ? 'state-exclude' : 'state-neutral';
            const stateIcon = included ? '<i class="fa-solid fa-plus"></i>' : excluded ? '<i class="fa-solid fa-minus"></i>' : '';
            const stateTitle = included ? 'Included (click to exclude)' : excluded ? 'Excluded (click to clear)' : 'Click to include';
            return `
                <div class="browse-tag-filter-item" data-tag-name="${escapeHtml(tag)}">
                    <button type="button" class="browse-tag-state-btn ${stateClass}" title="${stateTitle}">${stateIcon}</button>
                    <span class="tag-label">${escapeHtml(tag)}</span>
                    ${count != null ? `<span class="tag-count">${formatNumber(count)}</span>` : ''}
                </div>
            `;
        }).join('');

        list.querySelector('.browse-tag-custom-add')?.addEventListener('click', event => {
            event.stopPropagation();
            const input = document.getElementById('spicyTagSearch');
            this.addTagFromInput(rawInput, event.shiftKey);
            if (input) input.value = '';
            this.tagSearch = '';
            this.renderTagOptions();
        });

        list.querySelectorAll('.browse-tag-filter-item[data-tag-name]').forEach(item => {
            const tag = item.dataset.tagName;
            item.addEventListener('click', event => {
                event.stopPropagation();
                if (this.tagInclude.has(tag)) {
                    this.tagInclude.delete(tag);
                    this.tagExclude.add(tag);
                } else if (this.tagExclude.has(tag)) {
                    this.tagExclude.delete(tag);
                } else {
                    this.tagInclude.add(tag);
                }
                this.renderTagOptions();
                this.newSearch();
            });
        });
    }

    status(text) {
        const el = document.getElementById('spicyStatus');
        if (!el) return;
        el.textContent = text || '';
        el.classList.toggle('hidden', !text);
    }

    async loadPage(reset = false) {
        if (!this.active || (!reset && (this.loading || !this.hasMore))) return;
        const token = ++this.token;
        try { this.fetchController?.abort(); } catch { /* already settled */ }
        this.fetchController = new AbortController();
        const signal = this.fetchController.signal;

        const requestedPage = reset ? 1 : this.page;
        const grid = document.getElementById('spicyGrid');
        const more = document.getElementById('spicyMoreBtn');

        if (reset) {
            this.page = 1;
            this.hits = [];
            this.ids.clear();
            this.hasMore = true;
            this.renderedCount = 0;
            this.status('');
            if (grid) renderSkeletonGrid(grid);
        }

        this.loading = true;
        if (more) {
            more.disabled = true;
            more.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading...';
        }

        try {
            const persistentExcludes = getProviderExcludeTags('spicychat') || [];
            const allExcludes = [...new Set([...this.tagExclude, ...persistentExcludes])];

            const result = await searchSpicyCharacters({
                query: this.query,
                page: requestedPage,
                perPage: 24,
                nsfw: this.nsfw,
                sort: this.sort,
                hideHidden: this.hideHidden,
                includeTags: [...this.tagInclude],
                excludeTags: allExcludes,
                signal,
            });
            if (token !== this.token || !this.active) return;

            this.tagFacets = result.tagFacets || [];
            this.renderTagOptions();

            for (const hit of result.hits) {
                if (!this.nsfw && hit.isNsfw) continue;
                if (this.ids.has(hit.id)) continue;
                this.ids.add(hit.id);
                this.hits.push(hit);
            }

            this.page = requestedPage + 1;
            this.hasMore = requestedPage * result.perPage < result.found && requestedPage < 100 && result.hits.length > 0;

            if (reset && grid) grid.innerHTML = '';
            this.renderGrid();

            const visibleCount = this.hits.filter(h => this.passesClientFilters(h)).length;
            if (reset && visibleCount === 0 && grid) {
                grid.innerHTML = `
                    <div class="browse-empty">
                        <i class="fa-solid fa-pepper-hot"></i>
                        <h3>No characters found</h3>
                        <p>Try a different search term or relax your tag filters.</p>
                    </div>
                `;
            }

            this.status(result.found
                ? `Found ${result.found.toLocaleString()} SpicyChat character${result.found === 1 ? '' : 's'}${this.hideHidden ? ' with public definitions' : ''}`
                : '');
            debugLog('[SpicyChat] Loaded page', requestedPage, 'hits:', result.hits.length, 'found:', result.found);
        } catch (error) {
            if (token !== this.token || !this.active) return;
            if (error?.name === 'AbortError') return;
            console.warn('[SpicyChat] Search failed:', error);
            if (reset && grid) {
                this.status('');
                renderBrowseError(grid, {
                    provider: 'spicychat',
                    error,
                    title: 'SpicyChat search failed',
                    view: 'browse',
                    flags: { nsfw: this.nsfw, hideHidden: this.hideHidden },
                    retry: () => this.loadPage(true),
                });
            } else {
                showToast(`SpicyChat load failed: ${error?.message || error}`, 'error');
            }
        } finally {
            if (token === this.token) {
                this.loading = false;
                if (more) {
                    more.disabled = false;
                    more.innerHTML = '<i class="fa-solid fa-plus"></i> Load More';
                }
                this.updateLoadMoreVisibility('spicyLoadMore', this.hasMore, this.hits.length > 0);
            }
        }
    }

    createCardHtml(hit) {
        const name = hit.name || 'Unnamed';
        const creator = hit.creator || '';
        const tagline = hit.title || '';
        const inLibrary = this.isInLocalLibrary(hit);
        const possibleTier = inLibrary ? null : this.getPossibleMatchTier(name, creator);
        const possibleMatch = !!possibleTier?.show;

        const badges = [];
        if (inLibrary) {
            badges.push('<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
        } else if (possibleMatch) {
            badges.push(`<span class="browse-feature-badge possible-library pl-${possibleTier.tier}" title="${escapeHtml(possibleTier.tooltip)}"><i class="fa-solid fa-check"></i></span>`);
        }
        if (hit.definitionStatus === false) {
            badges.push('<span class="browse-feature-badge spicy-hidden-def" title="Definition hidden by creator (cannot import)"><i class="fa-solid fa-lock"></i></span>');
        }

        const cardClass = inLibrary ? 'browse-card in-library' : possibleMatch ? 'browse-card possible-library' : 'browse-card';
        const hasAvatar = !!hit.avatar;
        const imgTag = hasAvatar
            ? `<img data-src="${escapeHtml(hit.avatar)}" src="${IMG_PLACEHOLDER}" alt="${escapeHtml(name)}" decoding="async" fetchpriority="low" onerror="this.dataset.failed='1';this.src='/img/ai4.png';this.closest('.browse-card-image')?.classList.add('loaded')">`
            : `<img src="/img/ai4.png" alt="${escapeHtml(name)}">`;

        const tagsHtml = (hit.tags || []).slice(0, 3).map(tag =>
            `<span class="browse-card-tag browse-tag-clickable" data-tag="${escapeHtml(tag)}" title="${escapeHtml(tag)} — Click to include, Shift+click to exclude">${escapeHtml(tag)}</span>`
        ).join('');

        return `
            <div class="${cardClass}" data-spicy-id="${escapeHtml(hit.id)}" data-spicy-creator="${escapeHtml(creator.toLowerCase().trim())}" ${tagline ? `title="${escapeHtml(tagline.slice(0, 300))}"` : ''}>
                <div class="browse-card-image${hasAvatar ? '' : ' loaded'}">
                    ${imgTag}
                    ${badges.length ? `<div class="browse-feature-badges">${badges.join('')}</div>` : ''}
                    ${hit.isNsfw ? '<span class="browse-nsfw-badge">NSFW</span>' : ''}
                </div>
                <div class="browse-card-body">
                    <div class="browse-card-name">${escapeHtml(name)}</div>
                    ${creator ? `<div class="browse-card-creator">@${escapeHtml(creator)}</div>` : ''}
                    <div class="browse-card-tags">${tagsHtml}</div>
                </div>
                <div class="browse-card-footer">
                    <span class="browse-card-stat" title="Messages"><i class="fa-solid fa-message"></i> ${formatNumber(hit.messages || 0)}</span>
                </div>
            </div>
        `;
    }

    renderGrid() {
        const grid = document.getElementById('spicyGrid');
        if (!grid) return;

        const filteredHits = this.hits.filter(h => this.passesClientFilters(h));
        const existing = new Set([...grid.querySelectorAll('[data-spicy-id]')].map(node => node.dataset.spicyId));
        const toAdd = filteredHits.filter(h => !existing.has(h.id));

        if (toAdd.length) {
            grid.insertAdjacentHTML('beforeend', toAdd.map(h => this.createCardHtml(h)).join(''));
        }
        this.renderedCount = filteredHits.length;

        this.observeImages(grid);
        this.updateLoadMoreVisibility('spicyLoadMore', this.hasMore, filteredHits.length > 0);
    }

    renderAltGreetings(greetings, charName) {
        const section = document.getElementById('spicyCharAltGreetingsSection');
        const listEl = document.getElementById('spicyCharAltGreetings');
        const countEl = document.getElementById('spicyCharAltGreetingsCount');
        if (!section || !listEl) return;

        const clean = (Array.isArray(greetings) ? greetings : []).filter(g => typeof g === 'string' && g.trim());
        if (!clean.length) {
            section.style.display = 'none';
            listEl.innerHTML = '';
            if (countEl) countEl.textContent = '';
            CoreAPI.setBrowseAltGreetings?.([]);
            return;
        }

        const buildPreview = (text) => {
            const collapsed = (text || '').replace(/\s+/g, ' ').trim();
            return collapsed.length > 90 ? `${collapsed.slice(0, 87)}...` : collapsed;
        };

        section.style.display = 'block';
        listEl.innerHTML = clean.map((greeting, idx) => `
            <details class="browse-alt-greeting" data-greeting-idx="${idx}">
                <summary>
                    <span class="browse-alt-greeting-index">#${idx + 1}</span>
                    <span class="browse-alt-greeting-preview">${escapeHtml(buildPreview(greeting))}</span>
                    <span class="browse-alt-greeting-chevron"><i class="fa-solid fa-chevron-down"></i></span>
                </summary>
                <div class="browse-alt-greeting-body"></div>
            </details>
        `).join('');

        listEl.querySelectorAll('details.browse-alt-greeting').forEach(details => {
            details.addEventListener('toggle', () => {
                if (!details.open) return;
                const body = details.querySelector('.browse-alt-greeting-body');
                if (body && !body.dataset.rendered) {
                    const idx = parseInt(details.dataset.greetingIdx, 10);
                    if (clean[idx] != null) {
                        deferRender(body, () => safePurify(formatRichText(clean[idx], charName, true), BROWSE_PURIFY_CONFIG));
                    }
                    body.dataset.rendered = '1';
                }
            }, { once: true });
        });

        if (countEl) countEl.textContent = `(${clean.length})`;
        CoreAPI.setBrowseAltGreetings?.(clean);
    }

    renderPreviewTags(tags) {
        const tagsEl = document.getElementById('spicyCharTags');
        if (!tagsEl) return;
        const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
        tagsEl.innerHTML = list.map(tag =>
            `<span class="browse-tag browse-tag-clickable" data-tag="${escapeHtml(tag)}" title="Click to include · Shift+Click to exclude">${escapeHtml(tag)}</span>`
        ).join('');
    }

    setPreviewImportState(detail, inLibrary) {
        const importBtn = document.getElementById('spicyImport');
        if (!importBtn) return;

        if (!detail) {
            importBtn.disabled = true;
            importBtn.classList.add('primary');
            importBtn.classList.remove('secondary', 'warning');
            importBtn.innerHTML = '<i class="fa-solid fa-ban"></i> Unavailable';
            return;
        }

        if (!isSpicyImportable(detail)) {
            importBtn.disabled = true;
            importBtn.classList.add('secondary');
            importBtn.classList.remove('primary', 'warning');
            importBtn.innerHTML = '<i class="fa-solid fa-lock"></i> Import Unavailable';
            importBtn.title = 'The creator did not publish a complete definition and greeting';
            return;
        }

        importBtn.disabled = false;
        importBtn.title = 'Download to SillyTavern';
        if (inLibrary) {
            importBtn.innerHTML = '<i class="fa-solid fa-check"></i> In Library';
            importBtn.classList.add('secondary');
            importBtn.classList.remove('primary', 'warning');
        } else if (this.isCharPossibleMatch(detail.name, detail.creator)) {
            importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import (Possible Match)';
            importBtn.classList.add('warning');
            importBtn.classList.remove('primary', 'secondary');
        } else {
            importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
            importBtn.classList.add('primary');
            importBtn.classList.remove('secondary', 'warning');
        }
    }

    populateSectionRich(sectionId, elId, text, charName) {
        const section = document.getElementById(sectionId);
        const el = document.getElementById(elId);
        if (!section) return;
        if (text && String(text).trim()) {
            section.style.display = 'block';
            if (el) deferRender(el, () => safePurify(formatRichText(text, charName, true), BROWSE_PURIFY_CONFIG));
        } else {
            section.style.display = 'none';
            if (el) el.innerHTML = '';
        }
    }

    async openPreview(hit) {
        if (!hit?.id) return;
        this.closeDropdowns();
        this.injectModals();
        this.wirePreview();

        this.cleanupPreviewModal();
        this.selected = { hit, detail: null, raw: null };
        const token = ++this.detailToken;

        const modal = document.getElementById('spicyCharModal');
        if (!modal) return;
        CoreAPI.resetBrowseSectionCollapseState?.(modal);

        const avatar = document.getElementById('spicyCharAvatar');
        if (avatar) {
            avatar.src = hit.avatar || '/img/ai4.png';
            avatar.onerror = () => { avatar.src = '/img/ai4.png'; };
            BrowseView.adjustPortraitPosition(avatar);
        }

        const setText = (id, text) => {
            const node = document.getElementById(id);
            if (node) node.textContent = text || '';
        };
        setText('spicyCharName', hit.name || 'Unnamed');
        setText('spicyCharAuthor', hit.creator ? 'by @' + hit.creator : '');
        setText('spicyCharMessages', formatNumber(hit.messages || 0));

        const taglineBox = document.getElementById('spicyCharTaglineBox');
        const taglineEl = document.getElementById('spicyCharTagline');
        if (taglineBox && taglineEl) {
            if (hit.title && hit.title.trim()) {
                taglineEl.textContent = hit.title.trim();
                taglineBox.style.display = 'flex';
            } else {
                taglineEl.textContent = '';
                taglineBox.style.display = 'none';
            }
        }

        const visEl = document.getElementById('spicyCharVisibility');
        if (visEl) visEl.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> <span>Loading definition status...</span>';

        const statusEl = document.getElementById('spicyDetailStatus');
        if (statusEl) {
            statusEl.style.display = 'none';
            statusEl.innerHTML = '';
        }

        this.renderPreviewTags(hit.tags || []);

        const openLink = document.getElementById('spicyOpenOriginal');
        if (openLink) openLink.href = hit.url || ('https://spicychat.ai/chatbot/' + encodeURIComponent(hit.id));

        const importBtn = document.getElementById('spicyImport');
        if (importBtn) {
            importBtn.disabled = true;
            importBtn.classList.add('primary');
            importBtn.classList.remove('secondary', 'warning');
            importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Checking...';
        }

        // Show skeletons while detail loads
        for (const [sectionId, elId, lines] of [
            ['spicyCharDescriptionSection', 'spicyCharDescription', 3],
            ['spicyCharFirstMessageSection', 'spicyCharFirstMessage', 3],
        ]) {
            const sec = document.getElementById(sectionId);
            const el = document.getElementById(elId);
            if (sec && el) {
                sec.style.display = 'block';
                el.innerHTML = skeletonLines(lines);
            }
        }
        for (const id of ['spicyCharScenarioSection', 'spicyCharAltGreetingsSection', 'spicyCharExamplesSection']) {
            const sec = document.getElementById(id);
            if (sec) sec.style.display = 'none';
        }

        modal.classList.remove('hidden');
        const body = modal.querySelector('.browse-char-body');
        if (body) body.scrollTop = 0;

        try {
            const raw = await fetchSpicyDetail(hit.id);
            if (token !== this.detailToken) return;
            const detail = parseSpicyDetail(raw, hit);
            this.selected.detail = detail;
            this.selected.raw = raw;

            if (detail.avatar && avatar && (!hit.avatar || avatar.src.endsWith('/img/ai4.png'))) {
                avatar.src = detail.avatar;
                BrowseView.adjustPortraitPosition(avatar);
            }

            if (visEl) {
                visEl.innerHTML = detail.definitionVisible
                    ? '<i class="fa-solid fa-lock-open"></i> <span>Public definition</span>'
                    : '<i class="fa-solid fa-lock"></i> <span>Definition hidden by creator</span>';
            }

            if (taglineBox && taglineEl) {
                if (detail.tagline) {
                    taglineEl.textContent = detail.tagline;
                    taglineBox.style.display = 'flex';
                } else {
                    taglineEl.textContent = '';
                    taglineBox.style.display = 'none';
                }
            }

            this.renderPreviewTags(detail.tags);

            if (statusEl) {
                if (!detail.definitionVisible) {
                    statusEl.style.display = '';
                    statusEl.innerHTML = buildProviderNotice({
                        kind: 'hidden',
                        title: 'Definition hidden by creator.',
                        message: 'SpicyChat creators can keep definitions private. Only characters with public definitions can be imported.',
                    });
                } else if (!isSpicyImportable(detail)) {
                    statusEl.style.display = '';
                    statusEl.innerHTML = buildProviderNotice({
                        kind: 'warning',
                        title: 'Incomplete public definition.',
                        message: 'Import is disabled because this listing is missing a complete definition or greeting.',
                    });
                } else {
                    statusEl.style.display = 'none';
                    statusEl.innerHTML = '';
                }
            }

            // Render Description through the sandboxed iframe pipeline when visible
            const descSection = document.getElementById('spicyCharDescriptionSection');
            const descEl = document.getElementById('spicyCharDescription');
            const descText = detail.definitionVisible ? (detail.description || detail.personality || '') : '';
            if (descSection && descEl) {
                if (descText.trim()) {
                    descSection.style.display = 'block';
                    if (!descEl.querySelector('iframe')) descEl.innerHTML = skeletonLines(3);
                    deferCall(descEl, () => renderCardHtmlSecure(descText, detail.name, descEl));
                } else {
                    descSection.style.display = 'none';
                    cleanupCreatorNotesContainer(descEl);
                    descEl.innerHTML = '';
                }
            }

            this.populateSectionRich('spicyCharScenarioSection', 'spicyCharScenario', detail.scenario, detail.name);
            this.populateSectionRich('spicyCharFirstMessageSection', 'spicyCharFirstMessage', detail.firstMessage, detail.name);
            this.renderAltGreetings(detail.alternateGreetings, detail.name);
            this.populateSectionRich('spicyCharExamplesSection', 'spicyCharExamples', detail.examples, detail.name);

            this.setPreviewImportState(detail, this.isInLocalLibrary(hit));
        } catch (error) {
            if (token !== this.detailToken) return;
            if (visEl) visEl.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> <span>Details unavailable</span>';
            if (statusEl) {
                statusEl.style.display = '';
                statusEl.innerHTML = buildProviderNotice({
                    kind: 'error',
                    title: 'Could not load character details.',
                    message: error?.message || String(error),
                });
            }
            const descEl = document.getElementById('spicyCharDescription');
            if (descEl) cleanupCreatorNotesContainer(descEl);
            for (const id of ['spicyCharDescriptionSection', 'spicyCharScenarioSection', 'spicyCharFirstMessageSection', 'spicyCharAltGreetingsSection', 'spicyCharExamplesSection']) {
                const sec = document.getElementById(id);
                if (sec) sec.style.display = 'none';
            }
            this.setPreviewImportState(null, false);
        }
    }

    markCardAsImported(charId) {
        const grid = document.getElementById('spicyGrid');
        if (!grid) return;
        const card = grid.querySelector(`[data-spicy-id="${CSS.escape(String(charId))}"]`);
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
        if (!selected?.detail || !isSpicyImportable(selected.detail)) return;
        const btn = document.getElementById('spicyImport');
        if (btn?.disabled) return;

        if (btn) {
            btn.disabled = true;
            btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Checking...';
        }

        let inheritedGalleryId = null;

        try {
            const detail = selected.detail;
            const duplicateMatches = await checkCharacterForDuplicatesAsync({
                name: detail.name || '',
                creator: detail.creator || '',
                fullPath: String(detail.id),
                description: detail.description || '',
                first_mes: detail.firstMessage || '',
                scenario: detail.scenario || '',
            });

            if (this.selected !== selected) return;

            if (duplicateMatches && duplicateMatches.length > 0) {
                if (btn) btn.innerHTML = '<i class="fa-solid fa-exclamation-triangle"></i> Duplicate found...';
                const dupChoice = await showPreImportDuplicateWarning({
                    name: detail.name || 'Unnamed',
                    creator: detail.creator || '',
                    fullPath: String(detail.id),
                    avatarUrl: detail.avatar || '/img/ai4.png',
                }, duplicateMatches);

                if (this.selected !== selected) return;

                if (dupChoice.choice === 'skip') {
                    showToast('Import cancelled', 'info');
                    this.setPreviewImportState(detail, this.isInLocalLibrary(selected.hit));
                    return;
                }
                if (dupChoice.choice === 'replace') {
                    const toReplace = duplicateMatches[0].char;
                    inheritedGalleryId = getCharacterGalleryId(toReplace);
                    if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Replacing...';
                    const ok = await deleteCharacter(toReplace, false);
                    if (!ok) console.warn('[SpicyChat] Could not delete existing character, importing anyway');
                }
            }

            if (btn) btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importing...';

            const provider = CoreAPI.getProvider('spicychat') || this.provider;
            const result = await provider.importCharacter(detail.id, selected.hit, { inheritedGalleryId });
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
                markImported: () => this.markCardAsImported(detail.id),
            });
        } catch (error) {
            console.error('[SpicyChat] Import failed:', error);
            showToast(`SpicyChat import failed: ${error?.message || error}`, 'error');
            if (btn && this.selected === selected) {
                this.setPreviewImportState(selected.detail, this.isInLocalLibrary(selected.hit));
            }
        }
    }
}

class SpicyChatProvider extends ProviderBase {
    constructor() {
        super();
        this.view = new SpicyChatBrowseView(this);
        this.importingIds = new Set();
        this.api = null;
    }

    // ── Identity ────────────────────────────────────────────

    get id() { return 'spicychat'; }
    get name() { return 'SpicyChat'; }
    get icon() { return 'fa-solid fa-pepper-hot'; }
    get iconUrl() { return "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23dc2626'/%3E%3Cpath d='M19.5 6.5c.8 2.2.2 4-1.2 5.2 2.4.7 4.2 3.2 4.2 6.3 0 4.3-3.1 7.5-7.2 7.5-3.3 0-5.8-2.2-5.8-5.3 0-2.5 1.4-4.7 3.7-6.3-.3 1.4.2 2.5 1.2 3 .3-2.5 1.8-4.7 4.1-6.2.1-1.6.4-3 1-4.2z' fill='%23fff'/%3E%3C/svg%3E"; }
    get beta() { return true; }
    get disabledByDefault() { return false; }
    get browseView() { return this.view; }
    get hasView() { return true; }
    get supportsImport() { return true; }
    get supportsInAppPreview() { return true; }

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
        const info = char?.data?.extensions?.spicychat ?? char?.extensions?.spicychat;
        const id = [info?.id, info?.path].find(safeId);
        return id == null ? null : { providerId: this.id, id: String(id), fullPath: String(id) };
    }

    setLinkInfo(char, linkInfo) {
        if (!char) return;
        if (!linkInfo) {
            if (char.data?.extensions) delete char.data.extensions.spicychat;
            if (char.extensions) delete char.extensions.spicychat;
            return;
        }

        const id = String(linkInfo.id || linkInfo.fullPath || '').trim();
        if (!safeId(id)) throw new Error('Invalid SpicyChat character ID');
        char.data ??= {};
        char.data.extensions ??= { ...char.extensions };
        const previous = char.data.extensions.spicychat || {};
        const fallback = char.data.extensions.cl || {};
        char.data.extensions.spicychat = {
            ...previous,
            id,
            path: id,
            pageName: previous.pageName ?? fallback.pageName ?? linkInfo.pageName ?? '',
            tagline: previous.tagline ?? fallback.tagline ?? linkInfo.tagline ?? '',
            linkedAt: previous.linkedAt ?? new Date().toISOString(),
        };
    }

    getCharacterUrl(linkInfo) {
        const id = linkInfo?.id || linkInfo?.fullPath;
        return safeId(id) ? 'https://spicychat.ai/chatbot/' + encodeURIComponent(String(id).trim()) : null;
    }

    getListingName(hit) { return hit?.name || null; }

    canHandleUrl(url) {
        if (!url) return false;
        try {
            const u = new URL(url.startsWith('http') ? url : `https://${url}`);
            return /^(www\.)?spicychat\.ai$/i.test(u.hostname)
                && /^\/(chatbot|chat)\/[\w-]+\/?$/.test(u.pathname)
                && safeId(u.pathname.split('/')[2]);
        } catch {
            return false;
        }
    }

    parseUrl(url) {
        if (!this.canHandleUrl(url)) return null;
        const u = new URL(url.startsWith('http') ? url : `https://${url}`);
        return u.pathname.split('/')[2] || null;
    }

    openLinkUI(char) {
        CoreAPI.openProviderLinkModal?.(char);
    }

    // ── In-App Preview ──────────────────────────────────────

    async buildPreviewObject(_char, link) {
        if (!safeId(link?.id)) return null;
        const id = String(link.id).trim();
        const raw = await fetchSpicyDetail(id);
        const detail = parseSpicyDetail(raw, { id });
        return { ...detail, id, title: detail.tagline };
    }

    openPreview(hit) {
        if (!hit) return;
        const original = this.view.hits.find(item => item.id === hit.id);
        return this.view.openPreview(original || hit);
    }

    // ── Remote Data & Update Checking ───────────────────────

    getComparableFields() {
        return [
            {
                path: 'extensions.spicychat.tagline',
                label: 'SpicyChat Tagline',
                icon: 'fa-solid fa-quote-left',
                optional: true,
                group: 'tagline',
                groupLabel: 'Tagline',
            },
        ];
    }

    async fetchMetadata(id) {
        const raw = await fetchSpicyDetail(id, { refresh: true });
        return {
            id,
            name: typeof raw.name === 'string' ? raw.name.trim() : '',
            tagline: parseSpicyDetail(raw, { id }).tagline,
        };
    }

    async fetchRemoteCard(link) {
        const id = link?.id || link?.fullPath;
        if (!safeId(id)) return null;
        try {
            const raw = await fetchSpicyDetail(id, { refresh: true });
            const detail = parseSpicyDetail(raw, { id });
            if (!detail.definitionVisible) return null;

            const card = buildCard(detail);
            // The API does not distinguish omitted or empty fields from an intentional clear.
            const unavailable = new Set([
                'creator_notes', 'character_book', 'nickname', 'group_only_greetings',
                'depth_prompt.prompt', 'depth_prompt.depth', 'depth_prompt.role',
            ]);
            for (const [field, value] of Object.entries(card.data)) {
                if (!value || (Array.isArray(value) && value.length === 0)) unavailable.add(field);
            }
            const name = typeof raw.name === 'string' ? raw.name.trim() : '';
            if (!name) unavailable.add('name');
            if (!detail.definition) unavailable.add('description');
            card._listingName = name;
            card._unavailableFields = unavailable;
            return card;
        } catch (error) {
            console.error('[SpicyChatProvider] fetchRemoteCard failed:', id, error);
            return null;
        }
    }

    // ── Import Pipeline ─────────────────────────────────────

    async importCharacter(id, hit = {}, options = {}) {
        const safeCharId = String(id ?? '').trim();
        if (!safeId(safeCharId)) return { success: false, error: 'Invalid SpicyChat character ID' };
        if (this.importingIds.has(safeCharId)) {
            return { success: false, error: 'This SpicyChat card is already being imported' };
        }
        this.importingIds.add(safeCharId);
        try {
            options.signal?.throwIfAborted();
            const raw = await fetchSpicyDetail(safeCharId, { refresh: true, signal: options.signal });
            const detail = parseSpicyDetail(raw, { id: safeCharId, ...(hit || {}) });
            if (!isSpicyImportable(detail)) {
                throw new Error('The creator has not published a complete character definition and greeting');
            }
            const card = buildCard(detail);
            assignGalleryId(card, options, this.api || CoreAPI);

            let imageBuffer = null;
            if (detail.avatar) {
                try {
                    const image = await fetchWithProxy(detail.avatar, { signal: options.signal });
                    const mime = image.headers.get('content-type') || '';
                    if (!mime.toLowerCase().startsWith('image/')) throw new Error('Avatar is not an image');
                    const contentLength = Number(image.headers.get('content-length'));
                    if (contentLength > 8 * 1024 * 1024) throw new Error('Avatar too large');
                    imageBuffer = await image.arrayBuffer();
                    if (imageBuffer.byteLength > 8 * 1024 * 1024) throw new Error('Avatar too large');
                } catch (error) {
                    console.warn('[SpicyChat] Avatar unavailable, using placeholder:', error?.message);
                }
            }
            options.signal?.throwIfAborted();

            return await importFromPng({
                characterCard: card,
                imageBuffer,
                fileName: `spicy_${slugify(detail.name || safeCharId)}.png`,
                characterName: detail.name,
                hasGallery: false,
                providerCharId: detail.id,
                fullPath: detail.id,
                avatarUrl: detail.avatar || null,
                api: this.api || CoreAPI,
            });
        } catch (error) {
            console.error('[SpicyChat] Import error:', error);
            return {
                success: false,
                error: error?.message || String(error),
                status: error?.status,
                retryAfter: error?.retryAfter,
            };
        } finally {
            this.importingIds.delete(safeCharId);
        }
    }
}

export default new SpicyChatProvider();
