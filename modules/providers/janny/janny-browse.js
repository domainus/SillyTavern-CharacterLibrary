// JannyBrowseView - JannyAI browse/search UI for the Online tab

import { BrowseView } from '../browse-view.js';
import CoreAPI from '../../core-api.js';
import { isJanitorBridgeAvailable, warmJanitorClearance } from '../janitor-bridge.js';
import { IMG_PLACEHOLDER, formatNumber, BROWSE_PURIFY_CONFIG, skeletonLines, deferRender, deferCall, isMobileMode, finishBrowseImport, renderBrowseError, copyTextToClipboard } from '../provider-utils.js';
import {
    JANNY_IMAGE_BASE,
    JANNY_SITE_BASE,
    TAG_MAP,
    meiliMultiSearch,
    slugify,
    stripHtml,
    resolveTagNames
} from './janny-api.js';

const {
    onElement: on,
    showToast,
    escapeHtml,
    debugLog,
    getSetting,
    checkCharacterForDuplicatesAsync,
    showPreImportDuplicateWarning,
    deleteCharacter,
    getCharacterGalleryId,
    formatRichText,
    safePurify,
    renderCreatorNotesSecure,
    renderCardHtmlSecure,
    cleanupCreatorNotesContainer,
    debounce,
    getProviderExcludeTags,
    setSetting,
    renderLoadingState,
    renderSkeletonGrid,
} = CoreAPI;

// ========================================
// CONSTANTS
// ========================================



// ========================================
// STATE
// ========================================

let jannyCharacters = [];
let jannyCurrentPage = 1;
let jannyHasMore = true;
let jannyIsLoading = false;
let jannyLoadToken = 0;
let jannyCurrentSearch = '';
/** @type {'sfw'|'all'|'nsfw'} 3-state content mode */
let jannyContentMode = 'sfw';
let jannySortMode = 'newest';
let jannySelectedChar = null;
let jannyGridRenderedCount = 0;

// Filter state - mirrors Chub's filter model for parity
let jannyShowLowQuality = false;
let jannyMinTokens = 29;
let jannyMaxTokens = 100000;
let jannyFilterHideOwned = false;
let jannyFilterHidePossible = false;
/** @type {Set<number>} Active include tag IDs */
let jannyIncludeTags = new Set();
/** @type {Set<number>} Active exclude tag IDs */
let jannyExcludeTags = new Set();
/** @type {Record<string, number>} Live facetDistribution.tagIds from MeiliSearch */
let jannyTagFacets = {};
let jannyAuthorFilter = null;

// View mode & local following state
let jannyViewMode = 'browse';
let jannyFollowedCreators = [];
let jannyFollowingCharacters = [];
let jannyFollowingFiltered = [];
let jannyFollowingLoading = false;
let jannyFollowingSort = 'newest';
let jannyFollowingDisplayLimit = 60;
let _jannyReturnToFollowing = false;

let view; // module-scoped BrowseView instance reference (set once in constructor)

const TAG_NAME_TO_ID = new Map(
    Object.entries(TAG_MAP).map(([id, name]) => [name.toLowerCase(), Number(id)])
);

function parseJannyContentMode(raw) {
    if (raw === 'nsfw') return 'nsfw';
    if (raw === true || raw === 'all') return 'all';
    return 'sfw';
}

function getServerAndClientExcludeTags() {
    const persistent = getProviderExcludeTags('janny') || [];
    const serverIds = new Set(jannyExcludeTags);
    const clientOnlyNames = [];
    for (const raw of persistent) {
        const lower = String(raw || '').trim().toLowerCase();
        if (!lower) continue;
        const id = TAG_NAME_TO_ID.get(lower);
        if (id != null) {
            serverIds.add(id);
        } else {
            clientOnlyNames.push(lower);
        }
    }
    return { serverIds, clientOnlyNames };
}

// ========================================
// SEARCH API
// ========================================

function buildJannyFilters({ includeTags = jannyIncludeTags } = {}) {
    const filters = [];
    filters.push(`totalToken >= ${jannyMinTokens}`);
    filters.push(`totalToken <= ${jannyMaxTokens}`);
    if (jannyContentMode === 'sfw') filters.push('isNsfw = false');
    else if (jannyContentMode === 'nsfw') filters.push('isNsfw = true');
    if (!jannyShowLowQuality) filters.push('isLowQuality = false');
    if (includeTags.size > 0) {
        const tagClauses = [...includeTags].map(id => `tagIds = ${id}`);
        filters.push(tagClauses.join(' AND '));
    }
    const { serverIds } = getServerAndClientExcludeTags();
    for (const id of serverIds) {
        if (!includeTags.has(id)) filters.push(`tagIds != ${id}`);
    }
    return filters;
}

async function searchJanny(opts = {}) {
    const { search = '', page = 1, limit = 80, sort = 'newest' } = opts;

    const filters = buildJannyFilters();

    // MeiliSearch sort
    const sortMap = {
        newest: ['createdAtStamp:desc'],
        oldest: ['createdAtStamp:asc'],
        tokens_desc: ['totalToken:desc'],
        tokens_asc: ['totalToken:asc'],
        relevant: []
    };

    return meiliMultiSearch({
        search,
        page,
        limit,
        filters,
        facets: ['isLowQuality', 'isNsfw', 'tagIds', 'totalToken'],
        sort: sortMap[sort] || sortMap.newest,
        highlight: true,
    });
}

// ========================================
// LOCAL LIBRARY LOOKUP
// ========================================

function isCharInLocalLibrary(jannyChar) {
    if (jannyChar.id && view._lookup.byProviderId.has(String(jannyChar.id))) return true;

    const name = (jannyChar.name || '').toLowerCase().trim();
    const creator = (jannyChar.creatorUsername || '').toLowerCase().trim();
    if (name && creator && view._lookup.byNameAndCreator.has(`${name}|${creator}`)) return true;

    return false;
}

function isCharPossibleMatchObj(h) {
    if (isCharInLocalLibrary(h)) return false;
    return view.isCharPossibleMatch(h.name || '', h.creatorUsername || '');
}

// ========================================
// CARD RENDERING
// ========================================

function applyTagsClamp(tagsEl) {
    if (!tagsEl) return;

    const existingToggle = tagsEl.querySelector('.browse-tags-more');
    if (existingToggle) existingToggle.remove();

    tagsEl.querySelectorAll('.browse-tag-hidden').forEach(tag => {
        tag.classList.remove('browse-tag-hidden');
    });

    tagsEl.classList.remove('browse-tags-collapsed', 'browse-tags-expanded');

    const tags = Array.from(tagsEl.querySelectorAll('.browse-tag'));
    if (!tags.length) return;

    tagsEl.classList.add('browse-tags-collapsed');

    const maxHeightValue = getComputedStyle(tagsEl).getPropertyValue('--browse-tags-max-height').trim();
    const maxHeight = parseFloat(maxHeightValue) || tagsEl.clientHeight || 64;

    let overflowIndex = -1;
    for (let i = 0; i < tags.length; i++) {
        const tag = tags[i];
        const tagBottom = tag.offsetTop + tag.offsetHeight;
        if (tagBottom > maxHeight + 2) {
            overflowIndex = i;
            break;
        }
    }

    if (overflowIndex === -1) {
        tagsEl.classList.remove('browse-tags-collapsed');
        return;
    }

    const toggle = document.createElement('button');
    toggle.type = 'button';
    toggle.className = 'browse-tag browse-tags-more';
    toggle.textContent = '...';
    toggle.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const isCollapsed = tagsEl.classList.contains('browse-tags-collapsed');
        if (isCollapsed) {
            tagsEl.classList.remove('browse-tags-collapsed');
            tagsEl.classList.add('browse-tags-expanded');
            tagsEl.querySelectorAll('.browse-tag-hidden').forEach(tag => tag.classList.remove('browse-tag-hidden'));
            tagsEl.appendChild(toggle);
        } else {
            applyTagsClamp(tagsEl);
        }
    });

    const insertIndex = Math.max(overflowIndex - 1, 0);
    tagsEl.insertBefore(toggle, tags[insertIndex]);
    for (let i = insertIndex; i < tags.length; i++) {
        tags[i].classList.add('browse-tag-hidden');
    }
}

function createJannyCard(hit) {
    const name = hit.name || 'Unknown';
    const desc = stripHtml(hit.description) || '';
    const avatarUrl = hit.avatar ? `${JANNY_IMAGE_BASE}${hit.avatar}` : '/img/ai4.png';
    const tags = resolveTagNames(hit.tagIds).slice(0, 3);
    const tokens = formatNumber(hit.totalToken || 0);
    const charId = hit.id || '';
    const slug = slugify(name);
    const creatorName = hit.creatorUsername || '';
    const inLibrary = isCharInLocalLibrary(hit);
    const possibleTier = inLibrary ? null : view.getPossibleMatchTier(hit.name || '', creatorName);
    const possibleMatch = !!possibleTier?.show;

    const badges = [];
    if (inLibrary) {
        badges.push('<span class="browse-feature-badge in-library" title="In Your Library"><i class="fa-solid fa-check"></i></span>');
    } else if (possibleMatch) {
        badges.push(`<span class="browse-feature-badge possible-library pl-${possibleTier.tier}" title="${possibleTier.tooltip}"><i class="fa-solid fa-check"></i></span>`);
    }

    const createdDate = hit.createdAt
        ? new Date(hit.createdAt).toLocaleDateString()
        : (hit.createdAtStamp ? new Date(hit.createdAtStamp * 1000).toLocaleDateString() : '');
    const dateInfo = createdDate ? `<span class="browse-card-date"><i class="fa-solid fa-clock"></i> ${createdDate}</span>` : '';

    const cardClass = inLibrary ? 'browse-card in-library' : possibleMatch ? 'browse-card possible-library' : 'browse-card';

    return `
        <div class="${cardClass}" data-janny-id="${escapeHtml(String(charId))}" data-slug="${escapeHtml(slug)}" ${desc ? `title="${escapeHtml(desc)}"` : ''}>
            <div class="browse-card-image">
                <img data-src="${escapeHtml(avatarUrl)}" src="${IMG_PLACEHOLDER}" alt="${escapeHtml(name)}" decoding="async" fetchpriority="low" onerror="this.dataset.failed='1';this.src='/img/ai4.png'">
                ${badges.length > 0 ? `<div class="browse-feature-badges">${badges.join('')}</div>` : ''}
            </div>
            <div class="browse-card-body">
                <div class="browse-card-name">${escapeHtml(name)}</div>
                ${creatorName ? `<span class="browse-card-creator-link" data-author="${escapeHtml(creatorName)}" title="Click to see all characters by ${escapeHtml(creatorName)}">${escapeHtml(creatorName)}</span>` : ''}
                <div class="browse-card-tags">
                    ${tags.map(t => `<span class="browse-card-tag" title="${escapeHtml(t)}">${escapeHtml(t)}</span>`).join('')}
                </div>
            </div>
            <div class="browse-card-footer">
                <span class="browse-card-stat" title="Tokens"><i class="fa-solid fa-font"></i> ${tokens}</span>
                ${dateInfo}
            </div>
        </div>
    `;
}

// ========================================
// IMAGE OBSERVER
// ========================================

function observeNewCards() {
    const grid = document.getElementById('jannyGrid');
    if (grid) jannyBrowseView.observeImages(grid);
}

// ========================================
// GRID RENDERING
// ========================================

function renderGrid(characters, append = false) {
    const grid = document.getElementById('jannyGrid');
    if (!grid) return;

    if (!append) {
        grid.innerHTML = '';
        jannyGridRenderedCount = 0;
    }

    const startIdx = jannyGridRenderedCount;
    const html = characters.slice(startIdx).map(c => createJannyCard(c)).join('');
    grid.insertAdjacentHTML('beforeend', html);
    jannyGridRenderedCount = characters.length;

    observeNewCards(startIdx);
    updateLoadMore();
}

function updateLoadMore() {
    jannyBrowseView.updateLoadMoreVisibility('jannyLoadMore', jannyHasMore, jannyCharacters.length > 0);
}

// ========================================
// SEARCH / LOAD
// ========================================

async function loadCharacters(append = false) {
    if (append && jannyIsLoading) return;
    const thisToken = ++jannyLoadToken;
    jannyIsLoading = true;

    const grid = document.getElementById('jannyGrid');
    const loadMoreBtn = document.getElementById('jannyLoadMoreBtn');

    if (!append && grid) {
        renderSkeletonGrid(grid);
    }

    if (loadMoreBtn) {
        loadMoreBtn.disabled = true;
        loadMoreBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Loading...';
    }

    try {
        const effectiveSearch = jannyAuthorFilter || jannyCurrentSearch;
        const data = await searchJanny({
            search: effectiveSearch,
            page: jannyCurrentPage,
            limit: 80,
            sort: jannySortMode
        });

        if (thisToken !== jannyLoadToken) return;
        if (!delegatesInitialized) return;

        const result = data?.results?.[0];
        let hits = result?.hits || [];
        const totalPages = result?.totalPages || 1;

        // Capture live MeiliSearch tag facet counts and refresh tag picker if open
        if (result?.facetDistribution?.tagIds) {
            jannyTagFacets = result.facetDistribution.tagIds;
            const tagsDropdown = document.getElementById('jannyTagsDropdown');
            if (tagsDropdown && !tagsDropdown.classList.contains('hidden')) {
                renderTagsList(document.getElementById('jannyTagsSearchInput')?.value || '');
            }
        }

        // Client-side: only persistent exclude tags that didn't map to a MeiliSearch tagId
        const { clientOnlyNames } = getServerAndClientExcludeTags();
        if (clientOnlyNames.length > 0) {
            hits = hits.filter(h => {
                const names = resolveTagNames(h.tagIds).map(n => n.toLowerCase());
                return !clientOnlyNames.some(et => names.includes(et));
            });
        }

        // Client-side: hide owned / possible match characters
        if (jannyFilterHideOwned) {
            hits = hits.filter(h => !isCharInLocalLibrary(h));
        }
        if (jannyFilterHidePossible) {
            hits = hits.filter(h => !isCharPossibleMatchObj(h));
        }

        // Auto-fetch when client-side filters remove too many results
        const hasClientFilters = jannyFilterHideOwned || jannyFilterHidePossible || clientOnlyNames.length > 0;
        if (hasClientFilters && jannyCurrentPage < totalPages) {
            let autoFetches = 0;
            while (hits.length < 80 && jannyCurrentPage < totalPages && autoFetches < 3 && delegatesInitialized) {
                autoFetches++;
                jannyCurrentPage++;
                const moreData = await searchJanny({
                    search: effectiveSearch,
                    page: jannyCurrentPage,
                    limit: 80,
                    sort: jannySortMode
                });
                if (thisToken !== jannyLoadToken || !delegatesInitialized) return;
                const moreResult = moreData?.results?.[0];
                let moreHits = moreResult?.hits || [];
                if (clientOnlyNames.length > 0) {
                    moreHits = moreHits.filter(h => {
                        const names = resolveTagNames(h.tagIds).map(n => n.toLowerCase());
                        return !clientOnlyNames.some(et => names.includes(et));
                    });
                }
                if (jannyFilterHideOwned) moreHits = moreHits.filter(h => !isCharInLocalLibrary(h));
                if (jannyFilterHidePossible) moreHits = moreHits.filter(h => !isCharPossibleMatchObj(h));
                hits = hits.concat(moreHits);
            }
            if (autoFetches > 0) {
                debugLog(`[JannyBrowse] Auto-fetched ${autoFetches} extra page(s) to compensate for "hide owned" filter`);
            }
        }

        if (append) {
            const existingIds = new Set(jannyCharacters.map(c => c.id));
            jannyCharacters = jannyCharacters.concat(hits.filter(h => !h.id || !existingIds.has(h.id)));
        } else {
            jannyCharacters = hits;
        }

        jannyHasMore = jannyCurrentPage < totalPages;

        renderGrid(jannyCharacters, append);

        if (!append && jannyCharacters.length === 0) {
            grid.innerHTML = `
                <div style="grid-column: 1 / -1; padding: 40px; text-align: center; color: var(--text-muted);">
                    <i class="fa-solid fa-ghost" style="font-size: 2rem; opacity: 0.5;"></i>
                    <p style="margin-top: 12px; font-weight: 600;">No matches on JannyAI</p>
                    <p style="margin-top: 8px; font-size: 0.9em;">Try a different search term or relax your tag filters. JannyAI search is keyword-based, broad terms tend to surface more results.</p>
                </div>
            `;
        }

        debugLog('[JannyBrowse] Loaded', hits.length, 'characters, page', jannyCurrentPage, '/', totalPages);

    } catch (err) {
        if (thisToken !== jannyLoadToken) return;
        console.error('[JannyBrowse] Search error:', err);
        showToast(`JannyAI search failed: ${err.message}`, 'error');
        if (!append && grid) {
            renderBrowseError(grid, {
                provider: 'janny',
                error: err,
                message: `Search failed: ${err.message}`,
                flags: { contentMode: jannyContentMode },
                retry: () => loadCharacters(false),
            });
        }
    } finally {
        if (thisToken === jannyLoadToken) {
            jannyIsLoading = false;
            if (loadMoreBtn) {
                loadMoreBtn.disabled = false;
                loadMoreBtn.innerHTML = '<i class="fa-solid fa-plus"></i> Load More';
            }
        }
    }
}

// ========================================
// PREVIEW MODAL
// ========================================

let jannyDetailFetchToken = 0;
let jannyDetailFetchPromise = null;

function openPreviewModal(hit) {
    jannySelectedChar = hit;

    const modal = document.getElementById('jannyCharModal');
    if (!modal) return;
    CoreAPI.resetBrowseSectionCollapseState(modal);

    const name = hit.name || 'Unknown';
    const creatorNotes = stripHtml(hit.description) || '';
    const avatarUrl = hit.avatar ? `${JANNY_IMAGE_BASE}${hit.avatar}` : '/img/ai4.png';
    const tags = resolveTagNames(hit.tagIds);
    const tokens = formatNumber(hit.totalToken || 0);
    const charId = hit.id || '';
    const slug = slugify(name);
    const jannyUrl = `${JANNY_SITE_BASE}/characters/${charId}_character-${slug}`;
    const inLibrary = isCharInLocalLibrary(hit);
    const possibleMatch = !inLibrary && view.isCharPossibleMatch(hit.name || '', hit.creatorUsername || '');

    const createdDate = hit.createdAt
        ? new Date(hit.createdAt).toLocaleDateString()
        : (hit.createdAtStamp ? new Date(hit.createdAtStamp * 1000).toLocaleDateString() : '');

    // Header
    const avatarImg = document.getElementById('jannyCharAvatar');
    avatarImg.src = avatarUrl;
    avatarImg.onerror = () => { avatarImg.src = '/img/ai4.png'; };
    BrowseView.adjustPortraitPosition(avatarImg);
    document.getElementById('jannyCharName').textContent = name;
    document.getElementById('jannyCharCreator').textContent = hit.creatorUsername || hit.creatorId || 'Unknown';
    document.getElementById('jannyOpenInBrowserBtn').href = jannyUrl;

    // Stats
    document.getElementById('jannyCharTokens').textContent = tokens;
    document.getElementById('jannyCharDate').textContent = createdDate || 'Unknown';

    // Tags (clickable: click to include, Shift+click to exclude)
    const tagsEl = document.getElementById('jannyCharTags');
    const tagPairs = Array.isArray(hit.tagIds) && hit.tagIds.length > 0
        ? hit.tagIds.map(id => ({ id: Number(id), name: TAG_MAP[id] || `Tag ${id}` }))
        : tags.map(t => ({ id: TAG_NAME_TO_ID.get(t.toLowerCase()) || 0, name: t }));
    tagsEl.innerHTML = tagPairs.map(t =>
        `<span class="browse-tag clickable" style="cursor:pointer;" data-tag-id="${t.id}" data-tag-name="${escapeHtml(t.name)}" title="Click to include tag · Shift+Click to exclude">${escapeHtml(t.name)}</span>`
    ).join('');
    requestAnimationFrame(() => applyTagsClamp(tagsEl));

    // Creator's Notes (website description - may include inline images from ella.janitorai.com)
    const rawDescription = hit.description || '';
    const creatorNotesSection = document.getElementById('jannyCharCreatorNotesSection');
    const creatorNotesEl = document.getElementById('jannyCharCreatorNotes');
    if (rawDescription.trim()) {
        creatorNotesSection.style.display = 'block';
        if (creatorNotesEl && !creatorNotesEl.querySelector('iframe')) creatorNotesEl.innerHTML = skeletonLines(3);
        deferCall(creatorNotesEl, () => renderCreatorNotesSecure(rawDescription, name, creatorNotesEl));
    } else {
        creatorNotesSection.style.display = 'none';
        if (creatorNotesEl) creatorNotesEl.innerHTML = '';
    }

    // Skeletons across all heavy sections during the fetchAndPopulate network wait.
    const descSection = document.getElementById('jannyCharDescriptionSection');
    const descEl = document.getElementById('jannyCharDescription');
    const scenarioSection = document.getElementById('jannyCharScenarioSection');
    const scenarioEl = document.getElementById('jannyCharScenario');
    const firstMsgSection = document.getElementById('jannyCharFirstMsgSection');
    const firstMsgEl = document.getElementById('jannyCharFirstMsg');
    const examplesSection = document.getElementById('jannyCharExamplesSection');
    const examplesEl = document.getElementById('jannyCharExamples');
    if (descSection && descEl) { descSection.style.display = 'block'; descEl.innerHTML = skeletonLines(3); }
    if (scenarioSection && scenarioEl) { scenarioSection.style.display = 'block'; scenarioEl.innerHTML = skeletonLines(2); }
    if (firstMsgSection && firstMsgEl) { firstMsgSection.style.display = 'block'; firstMsgEl.innerHTML = skeletonLines(4); }
    if (examplesSection && examplesEl) { examplesSection.style.display = 'block'; examplesEl.innerHTML = skeletonLines(3); }

    // Import button state
    const importBtn = document.getElementById('jannyImportBtn');
    delete importBtn.dataset.stubOnly;
    importBtn.title = 'Download to SillyTavern';
    if (inLibrary) {
        importBtn.innerHTML = '<i class="fa-solid fa-check"></i> In Library';
        importBtn.classList.add('secondary');
        importBtn.classList.remove('primary', 'warning');
    } else if (possibleMatch) {
        importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import (Possible Match)';
        importBtn.classList.add('warning');
        importBtn.classList.remove('primary', 'secondary');
    } else {
        importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
        importBtn.classList.add('primary');
        importBtn.classList.remove('secondary', 'warning');
    }
    importBtn.disabled = false;

    modal.classList.remove('hidden');
    const charBody = modal.querySelector('.browse-char-body');
    if (charBody) charBody.scrollTop = 0;

    // Fetch full details in background - store promise so Import can await it
    const fetchToken = ++jannyDetailFetchToken;
    jannyDetailFetchPromise = fetchAndPopulateDetails(hit, fetchToken);
}

async function fetchAndPopulateDetails(hit, token) {
    const charId = hit.id || '';
    const slug = slugify(hit.name || 'character');
    const name = hit.name || 'Unknown';

    try {
        const provider = CoreAPI.getProvider('jannyai');
        if (!provider) return;

        let charData = null;
        try {
            const data = await provider.fetchMetadata(`${charId}_character-${slug}`);
            if (data) charData = data;
        } catch (e) {
            console.warn('[JannyBrowse] Detail fetch failed:', e.message);
        }

        // Stale check - user may have opened a different card
        if (token !== jannyDetailFetchToken) return;

        const markStubImportState = () => {
            ['jannyCharScenarioSection', 'jannyCharFirstMsgSection', 'jannyCharExamplesSection'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.style.display = 'none';
            });
            const importBtn = document.getElementById('jannyImportBtn');
            if (importBtn) {
                importBtn.dataset.stubOnly = '1';
                importBtn.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> Import Stub Only';
                importBtn.classList.remove('primary', 'secondary');
                importBtn.classList.add('warning');
                importBtn.title = 'Full definition could not be loaded — click to confirm importing metadata stub only';
                importBtn.disabled = false;
            }
        };

        if (!charData) {
            const descSection = document.getElementById('jannyCharDescriptionSection');
            const descEl = document.getElementById('jannyCharDescription');
            if (descSection && descEl) {
                descSection.style.display = 'block';
                descEl.innerHTML = isJanitorBridgeAvailable()
                    ? '<em style="color: var(--text-secondary, #888)">JannyAI\'s Cloudflare wall blocked the definition fetch. Your Cloudflare pass may have expired: open jannyai.com in this browser, let it load, then reopen this preview. Importing now would save a card with no definition or greeting.</em>'
                    : '<em style="color: var(--text-secondary, #888)">JannyAI now Cloudflare-gates card definitions. Install or update the companion userscript (extras/cl-janitor-bridge.user.js) or cl-helper plugin for reliable access. Importing without it would save a card with no definition or greeting.</em>';
            }
            markStubImportState();
            return;
        }

        // Store full data on the selected char for import
        if (jannySelectedChar?.id === hit.id) {
            jannySelectedChar._fullData = charData;
        }

        // Update creator display with scraped username (MeiliSearch only has UUID)
        if (charData.creatorUsername && token === jannyDetailFetchToken) {
            const creatorEl = document.getElementById('jannyCharCreator');
            if (creatorEl) creatorEl.textContent = charData.creatorUsername;
            if (jannySelectedChar?.id === hit.id) {
                jannySelectedChar.creatorUsername = charData.creatorUsername;
            }
        }

        const personality = charData.personality || '';
        const scenario = charData.scenario || '';
        const firstMessage = charData.firstMessage || '';
        const exampleDialogs = charData.exampleDialogs || '';

        const descSection = document.getElementById('jannyCharDescriptionSection');
        const descEl = document.getElementById('jannyCharDescription');
        if (descSection) {
            if (personality) {
                descSection.style.display = 'block';
                if (descEl) deferCall(descEl, () => renderCardHtmlSecure(personality, name, descEl));
            } else {
                descSection.style.display = 'none';
            }
        }

        const scenarioSection = document.getElementById('jannyCharScenarioSection');
        const scenarioEl = document.getElementById('jannyCharScenario');
        if (scenarioSection && scenario) {
            scenarioSection.style.display = 'block';
            if (scenarioEl) deferRender(scenarioEl, () => safePurify(formatRichText(scenario, name, true), BROWSE_PURIFY_CONFIG));
        } else if (scenarioSection) {
            scenarioSection.style.display = 'none';
        }

        const firstMsgSection = document.getElementById('jannyCharFirstMsgSection');
        const firstMsgEl = document.getElementById('jannyCharFirstMsg');
        if (firstMsgSection && firstMessage) {
            firstMsgSection.style.display = 'block';
            if (firstMsgEl) {
                deferRender(firstMsgEl, () => safePurify(formatRichText(firstMessage, name, true), BROWSE_PURIFY_CONFIG));
                firstMsgEl.dataset.fullContent = firstMessage;
            }
        } else if (firstMsgSection) {
            firstMsgSection.style.display = 'none';
        }

        const examplesSection = document.getElementById('jannyCharExamplesSection');
        const examplesEl = document.getElementById('jannyCharExamples');
        if (examplesSection && exampleDialogs) {
            examplesSection.style.display = 'block';
            if (examplesEl) deferRender(examplesEl, () => safePurify(formatRichText(exampleDialogs, name, true), BROWSE_PURIFY_CONFIG));
        } else if (examplesSection) {
            examplesSection.style.display = 'none';
        }
    } catch (err) {
        debugLog('[JannyBrowse] Detail fetch error:', err);
        if (token === jannyDetailFetchToken) {
            const descEl = document.getElementById('jannyCharDescription');
            if (descEl) descEl.innerHTML = '<em style="color: var(--text-secondary, #888)">Could not load character definition. Importing now would save a card with no definition or greeting; retry before importing.</em>';
            ['jannyCharScenarioSection', 'jannyCharFirstMsgSection', 'jannyCharExamplesSection'].forEach(id => {
                const el = document.getElementById(id);
                if (el) el.style.display = 'none';
            });
            const importBtn = document.getElementById('jannyImportBtn');
            if (importBtn) {
                importBtn.dataset.stubOnly = '1';
                importBtn.innerHTML = '<i class="fa-solid fa-triangle-exclamation"></i> Import Stub Only';
                importBtn.classList.remove('primary', 'secondary');
                importBtn.classList.add('warning');
                importBtn.title = 'Full definition could not be loaded — click to confirm importing metadata stub only';
                importBtn.disabled = false;
            }
        }
    }
}

function cleanupJannyCharModal() {
    BrowseView.closeAvatarViewer();
    CoreAPI.setBrowseAltGreetings(null);
    const creatorEl = document.getElementById('jannyCharCreator');
    if (creatorEl) creatorEl.textContent = '';
    const descEl = document.getElementById('jannyCharDescription');
    if (descEl) cleanupCreatorNotesContainer(descEl);
    const sectionIds = [
        'jannyCharDescription',
        'jannyCharScenario',
        'jannyCharFirstMsg',
        'jannyCharExamples',
        'jannyCharTags',
    ];
    for (const id of sectionIds) {
        const el = document.getElementById(id);
        if (el) el.innerHTML = '';
    }
    const notesEl = document.getElementById('jannyCharCreatorNotes');
    if (notesEl) cleanupCreatorNotesContainer(notesEl);
}

function closePreviewModal() {
    jannyDetailFetchToken++;
    jannyDetailFetchPromise = null;
    cleanupJannyCharModal();
    const modal = document.getElementById('jannyCharModal');
    if (modal) modal.classList.add('hidden');
    jannySelectedChar = null;
}

// ========================================
// IMPORT
// ========================================

async function importCharacter(charData) {
    if (!charData?.id) return;

    const charId = charData.id;
    const slug = slugify(charData.name || 'character');
    const identifier = `${charId}_character-${slug}`;

    const importBtn = document.getElementById('jannyImportBtn');
    if (importBtn) {
        importBtn.disabled = true;
        importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Checking...';
    }

    let inheritedGalleryId = null;

    try {
        const provider = CoreAPI.getProvider('jannyai');
        if (!provider?.importCharacter) throw new Error('JannyAI provider not available');

        // Wait for the detail fetch to finish so _fullData is populated
        if (jannyDetailFetchPromise) {
            try { await jannyDetailFetchPromise; } catch { /* ignore */ }
        }

        const fallbackData = charData._fullData || charData;
        if (!fallbackData.tagIds && charData.tagIds) {
            fallbackData.tagIds = charData.tagIds;
        }

        const charName = fallbackData.name || charData.name || '';
        const charCreator = charData.creatorUsername || fallbackData.creatorUsername || '';

        // === PRE-IMPORT DUPLICATE CHECK ===
        const duplicateMatches = await checkCharacterForDuplicatesAsync({
            name: charName,
            creator: charCreator,
            fullPath: identifier,
            description: fallbackData.personality || fallbackData.description || '',
            first_mes: fallbackData.firstMessage || '',
            scenario: fallbackData.scenario || ''
        });

        if (duplicateMatches && duplicateMatches.length > 0) {
            if (importBtn) importBtn.innerHTML = '<i class="fa-solid fa-exclamation-triangle"></i> Duplicate found...';

            const avatarUrl = charData.avatar ? `${JANNY_IMAGE_BASE}${charData.avatar}` : '/img/ai4.png';
            const result = await showPreImportDuplicateWarning({
                name: charName,
                creator: charCreator,
                fullPath: identifier,
                avatarUrl
            }, duplicateMatches);

            if (result.choice === 'skip') {
                showToast('Import cancelled', 'info');
                if (importBtn) {
                    importBtn.disabled = false;
                    importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
                }
                return;
            }

            if (result.choice === 'replace') {
                const toReplace = duplicateMatches[0].char;
                inheritedGalleryId = getCharacterGalleryId(toReplace);
                if (importBtn) importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Replacing...';
                const deleteSuccess = await deleteCharacter(toReplace, false);
                if (!deleteSuccess) {
                    console.warn('[JannyBrowse] Could not delete existing character, proceeding with import anyway');
                }
            }
        }
        // === END DUPLICATE CHECK ===

        if (importBtn) importBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Importing...';

        const result = await provider.importCharacter(identifier, fallbackData, { inheritedGalleryId });
        if (!result.success) throw new Error(result.error || 'Import failed');

        const mediaUrls = result.embeddedMediaUrls || [];
        const galleryPageUrls = result.galleryPageUrls || [];
        const showSummary = (mediaUrls.length > 0 || galleryPageUrls.length > 0)
            && getSetting('importMediaAction') !== 'none';

        const summaryArgs = {
            mediaCharacters: [{
                characterName: result.characterName,
                name: result.characterName,
                fileName: result.fileName,
                avatar: result.fileName,
                galleryId: result.galleryId,
                mediaUrls,
                galleryPageUrls,
                cardData: result.cardData
            }]
        };

        await finishBrowseImport({
            view,
            summaryArgs,
            showSummary,
            closePreview: closePreviewModal,
            importBtn,
            characterName: result.characterName,
            avatarFileName: result.fileName,
            markImported: () => markCardAsImported(charId),
        });

    } catch (err) {
        console.error('[JannyBrowse] Import failed:', err);
        showToast(`Import failed: ${err.message}`, 'error');
        if (importBtn) {
            importBtn.disabled = false;
            importBtn.innerHTML = '<i class="fa-solid fa-download"></i> Import';
        }
    }
}

function markCardAsImported(charId) {
    for (const gridId of ['jannyGrid', 'jannyFollowingGrid']) {
        const grid = document.getElementById(gridId);
        if (!grid) continue;
        const card = grid.querySelector(`[data-janny-id="${CSS.escape(String(charId))}"]`);
        if (!card) continue;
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
}

// ========================================
// TAGS RENDERING (Tri-State + Live Facet Counts)
// ========================================

const ALL_TAGS = Object.entries(TAG_MAP)
    .map(([id, name]) => ({ id: Number(id), name }))
    .sort((a, b) => a.name.localeCompare(b.name));

function getTagState(tagId) {
    if (jannyIncludeTags.has(tagId)) return 'include';
    if (jannyExcludeTags.has(tagId)) return 'exclude';
    return 'neutral';
}

function renderTagsList(filter = '') {
    const container = document.getElementById('jannyTagsList');
    if (!container) return;

    const filtered = filter
        ? ALL_TAGS.filter(t => t.name.toLowerCase().includes(filter.toLowerCase()))
        : ALL_TAGS;

    if (filtered.length === 0) {
        container.innerHTML = '<div class="browse-tags-empty">No matching tags</div>';
        return;
    }

    const hasFacets = Object.keys(jannyTagFacets).length > 0;

    container.innerHTML = filtered.map(tag => {
        const state = getTagState(tag.id);
        const stateClass = state === 'include' ? 'state-include' : state === 'exclude' ? 'state-exclude' : 'state-neutral';
        const stateIcon = state === 'include'
            ? '<i class="fa-solid fa-plus"></i>'
            : state === 'exclude'
                ? '<i class="fa-solid fa-minus"></i>'
                : '';
        const stateTitle = state === 'include'
            ? 'Included (click to exclude)'
            : state === 'exclude'
                ? 'Excluded (click to clear)'
                : 'Click to include';
        const facetCount = hasFacets ? (jannyTagFacets[String(tag.id)] ?? 0) : null;
        const countHtml = facetCount != null ? ` <span class="tag-count" style="opacity:0.6;font-size:0.85em;">(${formatNumber(facetCount)})</span>` : '';
        return `
            <div class="browse-tag-filter-item" data-tag-id="${tag.id}">
                <button class="browse-tag-state-btn ${stateClass}" title="${stateTitle}">${stateIcon}</button>
                <span class="tag-label">${escapeHtml(tag.name)}${countHtml}</span>
            </div>
        `;
    }).join('');

    // Bind tri-state click handlers on tag items (neutral -> include -> exclude -> neutral)
    container.querySelectorAll('.browse-tag-filter-item').forEach(item => {
        const tagId = Number(item.dataset.tagId);
        const stateBtn = item.querySelector('.browse-tag-state-btn');

        item.addEventListener('click', () => {
            const current = getTagState(tagId);
            if (current === 'neutral') {
                jannyIncludeTags.add(tagId);
                jannyExcludeTags.delete(tagId);
            } else if (current === 'include') {
                jannyIncludeTags.delete(tagId);
                jannyExcludeTags.add(tagId);
            } else {
                jannyIncludeTags.delete(tagId);
                jannyExcludeTags.delete(tagId);
            }
            cycleTagState(stateBtn, getTagState(tagId));
            updateJannyTagsButton();
            jannyCurrentPage = 1;
            loadCharacters(false);
        });
    });
}

function cycleTagState(btn, state) {
    btn.className = 'browse-tag-state-btn';
    if (state === 'include') {
        btn.classList.add('state-include');
        btn.innerHTML = '<i class="fa-solid fa-plus"></i>';
        btn.title = 'Included (click to exclude)';
    } else if (state === 'exclude') {
        btn.classList.add('state-exclude');
        btn.innerHTML = '<i class="fa-solid fa-minus"></i>';
        btn.title = 'Excluded (click to clear)';
    } else {
        btn.classList.add('state-neutral');
        btn.innerHTML = '';
        btn.title = 'Click to include';
    }
}

function updateJannyTagsButton() {
    const btn = document.getElementById('jannyTagsBtn');
    const label = document.getElementById('jannyTagsBtnLabel');
    if (!btn) return;

    const count = jannyIncludeTags.size + jannyExcludeTags.size;
    if (count > 0) {
        btn.classList.add('has-filters');
        if (label) label.innerHTML = `Tags <span class="tag-count">(${count})</span>`;
    } else {
        btn.classList.remove('has-filters');
        if (label) label.textContent = 'Tags';
    }
}

// ========================================
// LOCAL FOLLOWING (creators)
// ========================================

function loadJannyFollowedCreators() {
    const saved = getSetting('jannyFollowedCreators');
    jannyFollowedCreators = Array.isArray(saved)
        ? saved.filter(c => c && (c.id || c.name)).map(c => ({
            id: String(c.id || c.name).toLowerCase(),
            name: String(c.name || c.id),
            creatorId: c.creatorId || null,
        }))
        : [];
}

function saveJannyFollowedCreators() {
    setSetting('jannyFollowedCreators', jannyFollowedCreators);
}

function isJannyCreatorFollowed(nameOrId) {
    const key = String(nameOrId || '').trim().toLowerCase();
    if (!key) return false;
    return jannyFollowedCreators.some(c => c.id === key || c.name.toLowerCase() === key);
}

function followJannyCreatorLocal(name, creatorId = null) {
    const cleanName = String(name || '').trim().replace(/^@/, '');
    if (!cleanName) return false;
    const key = cleanName.toLowerCase();
    if (isJannyCreatorFollowed(key)) return false;
    jannyFollowedCreators.push({ id: key, name: cleanName, creatorId: creatorId || null });
    saveJannyFollowedCreators();
    updateJannyFollowBtn();
    showToast(`Following ${cleanName}`, 'success');
    return true;
}

function unfollowJannyCreatorLocal(idOrName) {
    const key = String(idOrName || '').trim().toLowerCase();
    const idx = jannyFollowedCreators.findIndex(c => c.id === key || c.name.toLowerCase() === key);
    if (idx === -1) return false;
    const removed = jannyFollowedCreators[idx];
    jannyFollowedCreators.splice(idx, 1);
    saveJannyFollowedCreators();
    updateJannyFollowBtn();
    showToast(`Unfollowed ${removed.name}`, 'info');
    if (jannyViewMode === 'following') {
        jannyFollowingCharacters = jannyFollowingCharacters.filter(c => {
            const cName = (c.creatorUsername || c._followedCreator || '').toLowerCase();
            return cName !== removed.name.toLowerCase();
        });
        renderJannyFollowing(false);
    }
    return true;
}

function updateJannyFollowBtn() {
    const btn = document.getElementById('jannyFollowAuthorBtn');
    if (!btn) return;
    if (!jannyAuthorFilter) {
        btn.style.display = 'none';
        return;
    }
    btn.style.display = '';
    const followed = isJannyCreatorFollowed(jannyAuthorFilter);
    btn.classList.toggle('active', followed);
    btn.innerHTML = followed
        ? '<i class="fa-solid fa-heart"></i> <span>Following</span>'
        : '<i class="fa-regular fa-heart"></i> <span>Follow</span>';
    btn.title = followed ? 'Unfollow this creator' : 'Follow this creator';
}

function switchJannyViewMode(mode) {
    jannyViewMode = mode;
    document.querySelectorAll('.chub-view-btn[data-janny-view]').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.jannyView === mode);
    });

    const browseSection = document.getElementById('jannyBrowseSection');
    const followingSection = document.getElementById('jannyFollowingSection');
    const sortSelect = document.getElementById('jannySortSelect');
    const followingSortSelect = document.getElementById('jannyFollowingSortSelect');
    const tagsBtn = document.getElementById('jannyTagsBtn');

    const sortWrap = sortSelect?.closest('.custom-select-container') || sortSelect;
    const followSortWrap = followingSortSelect?.closest('.custom-select-container') || followingSortSelect;

    if (mode === 'following') {
        browseSection?.classList.add('hidden');
        followingSection?.classList.remove('hidden');
        sortWrap?.classList.add('hidden');
        followSortWrap?.classList.remove('hidden');
        if (tagsBtn) tagsBtn.style.display = 'none';
        document.getElementById('jannyTagsDropdown')?.classList.add('hidden');
        if (jannyFollowingCharacters.length === 0) {
            loadJannyFollowingCharacters(false);
        } else {
            renderJannyFollowing(false);
        }
    } else {
        followingSection?.classList.add('hidden');
        browseSection?.classList.remove('hidden');
        followSortWrap?.classList.add('hidden');
        sortWrap?.classList.remove('hidden');
        if (tagsBtn) tagsBtn.style.display = '';
    }
}

async function loadJannyFollowingCharacters(force = false) {
    if (jannyFollowingLoading) return;
    const grid = document.getElementById('jannyFollowingGrid');
    if (!grid) return;

    loadJannyFollowedCreators();
    if (jannyFollowedCreators.length === 0) {
        jannyFollowingCharacters = [];
        jannyFollowingFiltered = [];
        grid.innerHTML = `
            <div style="grid-column: 1 / -1; padding: 48px 20px; text-align: center; color: var(--text-muted);">
                <i class="fa-solid fa-user-group" style="font-size: 2.2rem; opacity: 0.45;"></i>
                <p style="margin-top: 12px; font-weight: 600;">No followed JannyAI creators yet</p>
                <p style="margin-top: 6px; font-size: 0.9em;">Click a creator on any card and press <strong>Follow</strong>, or use <strong>Manage</strong> above to add creators.</p>
            </div>
        `;
        const lm = document.getElementById('jannyFollowingLoadMore');
        if (lm) lm.style.display = 'none';
        return;
    }

    if (!force && jannyFollowingCharacters.length > 0) {
        renderJannyFollowing(false);
        return;
    }

    jannyFollowingLoading = true;
    renderSkeletonGrid(grid);

    try {
        const filters = buildJannyFilters({ includeTags: new Set() });
        const all = [];
        const seen = new Set();
        const BATCH_SIZE = 4;

        for (let i = 0; i < jannyFollowedCreators.length; i += BATCH_SIZE) {
            const batch = jannyFollowedCreators.slice(i, i + BATCH_SIZE);
            const settled = await Promise.allSettled(batch.map(creator =>
                meiliMultiSearch({
                    search: creator.name,
                    page: 1,
                    limit: 40,
                    filters,
                    sort: ['createdAtStamp:desc'],
                }).then(data => ({ creator, hits: data?.results?.[0]?.hits || [] }))
            ));
            for (const s of settled) {
                if (s.status !== 'fulfilled') continue;
                const { creator, hits } = s.value;
                const targetLower = creator.name.toLowerCase();
                for (const h of hits) {
                    if (!h?.id || seen.has(h.id)) continue;
                    // Prefer strict creator match when creatorUsername/creatorId is available
                    const hitUser = (h.creatorUsername || '').toLowerCase();
                    if (hitUser && hitUser !== targetLower) continue;
                    if (creator.creatorId && h.creatorId && h.creatorId !== creator.creatorId) continue;
                    seen.add(h.id);
                    all.push({ ...h, _followedCreator: creator.name });
                }
            }
        }

        jannyFollowingCharacters = all;
        jannyFollowingDisplayLimit = 60;
        renderJannyFollowing(false);
    } catch (err) {
        console.error('[JannyBrowse] Following load failed:', err);
        renderBrowseError(grid, {
            provider: 'janny',
            error: err,
            view: 'following',
            message: `Failed to load followed creators: ${err.message}`,
            retry: () => loadJannyFollowingCharacters(true),
        });
    } finally {
        jannyFollowingLoading = false;
    }
}

function renderJannyFollowing(append = false) {
    const grid = document.getElementById('jannyFollowingGrid');
    if (!grid) return;

    let list = [...jannyFollowingCharacters];
    if (jannyContentMode === 'sfw') list = list.filter(h => !h.isNsfw);
    else if (jannyContentMode === 'nsfw') list = list.filter(h => !!h.isNsfw);
    if (jannyFilterHideOwned) list = list.filter(h => !isCharInLocalLibrary(h));
    if (jannyFilterHidePossible) list = list.filter(h => !isCharPossibleMatchObj(h));

    const { clientOnlyNames } = getServerAndClientExcludeTags();
    if (clientOnlyNames.length > 0) {
        list = list.filter(h => {
            const names = resolveTagNames(h.tagIds).map(n => n.toLowerCase());
            return !clientOnlyNames.some(et => names.includes(et));
        });
    }

    list.sort((a, b) => {
        if (jannyFollowingSort === 'oldest') return (a.createdAtStamp || 0) - (b.createdAtStamp || 0);
        if (jannyFollowingSort === 'tokens_desc') return (b.totalToken || 0) - (a.totalToken || 0);
        if (jannyFollowingSort === 'name_asc') return (a.name || '').localeCompare(b.name || '');
        if (jannyFollowingSort === 'name_desc') return (b.name || '').localeCompare(a.name || '');
        return (b.createdAtStamp || 0) - (a.createdAtStamp || 0);
    });

    jannyFollowingFiltered = list;
    const slice = list.slice(0, jannyFollowingDisplayLimit);

    if (slice.length === 0) {
        grid.innerHTML = `
            <div style="grid-column: 1 / -1; padding: 40px; text-align: center; color: var(--text-muted);">
                <i class="fa-solid fa-ghost" style="font-size: 2rem; opacity: 0.5;"></i>
                <p style="margin-top: 12px;">No matching characters from followed creators</p>
            </div>
        `;
    } else if (append) {
        const prevCount = grid.querySelectorAll('.browse-card').length;
        grid.insertAdjacentHTML('beforeend', slice.slice(prevCount).map(createJannyCard).join(''));
    } else {
        grid.innerHTML = slice.map(createJannyCard).join('');
    }

    jannyBrowseView.observeImages(grid);
    jannyBrowseView.updateLoadMoreVisibility(
        'jannyFollowingLoadMore',
        jannyFollowingDisplayLimit < jannyFollowingFiltered.length,
        jannyFollowingFiltered.length > 0
    );
}

function updateJannyFiltersButton() {
    const btn = document.getElementById('jannyFiltersBtn');
    if (!btn) return;

    const count = [jannyShowLowQuality, jannyFilterHideOwned, jannyFilterHidePossible].filter(Boolean).length;
    btn.classList.toggle('has-filters', count > 0);
    const span = btn.querySelector('span');
    if (span) span.textContent = count > 0 ? `Features (${count})` : 'Features';
}

// ========================================
// EVENT WIRING
// ========================================

let delegatesInitialized = false;
let modalEventsAttached = false;

function initJannyView() {
    jannyContentMode = parseJannyContentMode(getSetting('jannyNsfw'));
    loadJannyFollowedCreators();

    if (delegatesInitialized) return;
    delegatesInitialized = true;

    // Convert native selects to styled custom dropdowns
    const sortEl = document.getElementById('jannySortSelect');
    if (sortEl) CoreAPI.initCustomSelect?.(sortEl);

    const followingSortEl = document.getElementById('jannyFollowingSortSelect');
    if (followingSortEl) {
        CoreAPI.initCustomSelect?.(followingSortEl);
        const wrap = followingSortEl.closest('.custom-select-container') || followingSortEl;
        if (jannyViewMode !== 'following') wrap.classList.add('hidden');
    }

    // View mode toggle (Browse / Following)
    document.querySelectorAll('.chub-view-btn[data-janny-view]').forEach(btn => {
        btn.addEventListener('click', () => {
            const mode = btn.dataset.jannyView;
            if (mode && mode !== jannyViewMode) {
                _jannyReturnToFollowing = false;
                switchJannyViewMode(mode);
            }
        });
    });

    // Following grid card click → open preview / author filter
    const followingGrid = document.getElementById('jannyFollowingGrid');
    if (followingGrid) {
        followingGrid.addEventListener('click', (e) => {
            const authorLink = e.target.closest('.browse-card-creator-link');
            if (authorLink) {
                e.stopPropagation();
                const author = authorLink.dataset.author;
                if (author) {
                    _jannyReturnToFollowing = true;
                    switchJannyViewMode('browse');
                    filterByAuthor(author);
                }
                return;
            }
            const card = e.target.closest('.browse-card');
            if (!card) return;
            const charId = card.dataset.jannyId;
            if (!charId) return;
            const hit = jannyFollowingCharacters.find(c => String(c.id) === charId);
            if (hit) openPreviewModal(hit);
        });
    }

    on('jannyFollowingSortSelect', 'change', () => {
        const el = document.getElementById('jannyFollowingSortSelect');
        if (!el) return;
        jannyFollowingSort = el.value;
        jannyFollowingDisplayLimit = 60;
        renderJannyFollowing(false);
    });

    on('jannyFollowingLoadMoreBtn', 'click', () => {
        jannyFollowingDisplayLimit += 60;
        renderJannyFollowing(true);
    });

    // Follow/Unfollow button in author banner
    on('jannyFollowAuthorBtn', 'click', () => {
        if (!jannyAuthorFilter) return;
        if (isJannyCreatorFollowed(jannyAuthorFilter)) {
            unfollowJannyCreatorLocal(jannyAuthorFilter);
        } else {
            const matchingHit = jannyCharacters.find(
                c => (c.creatorUsername || '').toLowerCase() === jannyAuthorFilter.toLowerCase()
            );
            followJannyCreatorLocal(jannyAuthorFilter, matchingHit?.creatorId || null);
        }
    });

    // Grid card click → open preview (delegation)
    const grid = document.getElementById('jannyGrid');
    if (grid) {
        grid.addEventListener('click', (e) => {
            const authorLink = e.target.closest('.browse-card-creator-link');
            if (authorLink) {
                e.stopPropagation();
                const author = authorLink.dataset.author;
                if (author) filterByAuthor(author);
                return;
            }

            const card = e.target.closest('.browse-card');
            if (!card) return;
            const charId = card.dataset.jannyId;
            if (!charId) return;
            const hit = jannyCharacters.find(c => String(c.id) === charId);
            if (hit) openPreviewModal(hit);
        });
    }

    // Search
    on('jannySearchInput', 'keydown', (e) => {
        if (e.key === 'Enter') {
            e.preventDefault();
            doSearch();
        }
    });
    on('jannySearchInput', 'input', (e) => {
        const clearBtn = document.getElementById('jannyClearSearchBtn');
        if (clearBtn) clearBtn.classList.toggle('hidden', !e.target.value.trim());
    });
    on('jannySearchBtn', 'click', () => doSearch());
    on('jannyClearSearchBtn', 'click', () => {
        const input = document.getElementById('jannySearchInput');
        const clearBtn = document.getElementById('jannyClearSearchBtn');
        if (input) input.value = '';
        if (clearBtn) clearBtn.classList.add('hidden');
        jannyCurrentSearch = '';
        jannyAuthorFilter = null;
        jannyCurrentPage = 1;
        const authorBanner = document.getElementById('jannyAuthorBanner');
        if (authorBanner) authorBanner.classList.add('hidden');
        loadCharacters(false);
    });

    // Load More
    on('jannyLoadMoreBtn', 'click', () => {
        jannyCurrentPage++;
        loadCharacters(true);
    });

    // 3-state content mode toggle: SFW Only -> All -> NSFW Only -> SFW Only
    on('jannyNsfwToggle', 'click', () => {
        jannyContentMode = jannyContentMode === 'sfw' ? 'all' : jannyContentMode === 'all' ? 'nsfw' : 'sfw';
        setSetting('jannyNsfw', jannyContentMode === 'all' ? true : jannyContentMode === 'sfw' ? false : 'nsfw');
        updateNsfwToggle();
        if (jannyViewMode === 'following') {
            jannyFollowingCharacters = [];
            loadJannyFollowingCharacters(true);
        } else {
            jannyCurrentPage = 1;
            loadCharacters(false);
        }
    });
    updateNsfwToggle();

    // Sort mode
    on('jannySortSelect', 'change', () => {
        const el = document.getElementById('jannySortSelect');
        if (el) jannySortMode = el.value;

        // Sync search input if user typed without pressing Enter
        const input = document.getElementById('jannySearchInput');
        if (input) jannyCurrentSearch = input.value.trim();

        jannyCurrentPage = 1;
        loadCharacters(false);
    });

    // Refresh
    // Author filter banner
    on('jannyClearAuthorBtn', 'click', () => clearAuthorFilter());

    on('jannyRefreshBtn', 'click', () => {
        if (jannyViewMode === 'following') {
            jannyFollowingCharacters = [];
            jannyFollowingDisplayLimit = 60;
            loadJannyFollowingCharacters(true);
        } else {
            jannyCurrentPage = 1;
            loadCharacters(false);
        }
    });

    // ── Tags dropdown ──
    const tagsDropdown = document.getElementById('jannyTagsDropdown');

    on('jannyTagsBtn', 'click', (e) => {
        e.stopPropagation();
        CoreAPI.closeAllTopbarDropdowns();
        if (filtersDropdown) filtersDropdown.classList.add('hidden');
        if (tagsDropdown) {
            tagsDropdown.classList.toggle('hidden');
            if (!tagsDropdown.classList.contains('hidden')) {
                renderTagsList(document.getElementById('jannyTagsSearchInput')?.value || '');
            }
        }
    });

    if (tagsDropdown) tagsDropdown.addEventListener('click', (e) => e.stopPropagation());

    renderTagsList();

    const tagSearchInput = document.getElementById('jannyTagsSearchInput');
    if (tagSearchInput) {
        const debouncedFilter = debounce((val) => renderTagsList(val), 200);
        tagSearchInput.addEventListener('input', () => debouncedFilter(tagSearchInput.value));
    }

    on('jannyTagsClearBtn', 'click', () => {
        jannyIncludeTags.clear();
        jannyExcludeTags.clear();
        renderTagsList(document.getElementById('jannyTagsSearchInput')?.value || '');
        updateJannyTagsButton();
        jannyCurrentPage = 1;
        loadCharacters(false);
    });

    // Min/Max tokens
    const tokenDebounce = debounce(() => {
        jannyCurrentPage = 1;
        loadCharacters(false);
    }, 500);

    on('jannyMinTokens', 'change', () => {
        const el = document.getElementById('jannyMinTokens');
        if (el) jannyMinTokens = parseInt(el.value, 10) || 0;
        tokenDebounce();
    });
    on('jannyMaxTokens', 'change', () => {
        const el = document.getElementById('jannyMaxTokens');
        if (el) jannyMaxTokens = parseInt(el.value, 10) || 100000;
        tokenDebounce();
    });

    // ── Features dropdown ──
    const filtersDropdown = document.getElementById('jannyFiltersDropdown');

    on('jannyFiltersBtn', 'click', (e) => {
        e.stopPropagation();
        CoreAPI.closeAllTopbarDropdowns();
        if (tagsDropdown) tagsDropdown.classList.add('hidden');
        if (filtersDropdown) filtersDropdown.classList.toggle('hidden');
    });

    if (filtersDropdown) filtersDropdown.addEventListener('click', (e) => e.stopPropagation());

    on('jannyFilterLowQuality', 'change', () => {
        const el = document.getElementById('jannyFilterLowQuality');
        if (el) jannyShowLowQuality = el.checked;
        updateJannyFiltersButton();
        jannyCurrentPage = 1;
        loadCharacters(false);
    });

    on('jannyFilterHideOwned', 'change', () => {
        const el = document.getElementById('jannyFilterHideOwned');
        if (el) jannyFilterHideOwned = el.checked;
        updateJannyFiltersButton();
        if (jannyViewMode === 'following') {
            renderJannyFollowing(false);
        } else {
            jannyCurrentPage = 1;
            loadCharacters(false);
        }
    });

    on('jannyFilterHidePossible', 'change', () => {
        const el = document.getElementById('jannyFilterHidePossible');
        if (el) jannyFilterHidePossible = el.checked;
        updateJannyFiltersButton();
        if (jannyViewMode === 'following') {
            renderJannyFollowing(false);
        } else {
            jannyCurrentPage = 1;
            loadCharacters(false);
        }
    });

    // Close dropdowns when clicking outside
    jannyBrowseView._registerDropdownDismiss([
        { dropdownId: 'jannyTagsDropdown', buttonId: 'jannyTagsBtn' },
        { dropdownId: 'jannyFiltersDropdown', buttonId: 'jannyFiltersBtn' }
    ]);

    // ── Preview modal events (only attach once - modal DOM persists across provider switches) ──
    if (!modalEventsAttached) {
        modalEventsAttached = true;

        const jannyOverlay = document.getElementById('jannyCharModal');
        BrowseView.wireTitleScroll(document.getElementById('jannyCharName'), jannyOverlay, jannyOverlay?.querySelector('.browse-char-modal'));

        on('jannyCharClose', 'click', () => closePreviewModal());

        // Copy character URL button
        on('jannyCopyUrlBtn', 'click', () => {
            if (!jannySelectedChar?.id) return;
            const slug = slugify(jannySelectedChar.name || 'character');
            const url = `${JANNY_SITE_BASE}/characters/${jannySelectedChar.id}_character-${slug}`;
            copyTextToClipboard(url, 'Character URL copied');
        });

        // Clickable tag chips in preview modal (click = include, Shift+click = exclude)
        const charTagsEl = document.getElementById('jannyCharTags');
        if (charTagsEl) {
            charTagsEl.addEventListener('click', (e) => {
                if (e.target.closest('.browse-tags-more')) return;
                const chip = e.target.closest('.browse-tag[data-tag-name]');
                if (!chip) return;
                const tagName = chip.dataset.tagName;
                const tagId = Number(chip.dataset.tagId) || TAG_NAME_TO_ID.get((tagName || '').toLowerCase());
                if (!tagId) return;

                if (e.shiftKey) {
                    jannyIncludeTags.delete(tagId);
                    jannyExcludeTags.add(tagId);
                    showToast(`Excluded tag "${tagName}"`, 'info');
                } else {
                    jannyExcludeTags.delete(tagId);
                    jannyIncludeTags.add(tagId);
                    showToast(`Filtering by tag "${tagName}"`, 'info');
                }
                updateJannyTagsButton();
                renderTagsList(document.getElementById('jannyTagsSearchInput')?.value || '');
                closePreviewModal();
                if (jannyViewMode === 'following') switchJannyViewMode('browse');
                jannyCurrentPage = 1;
                loadCharacters(false);
            });
        }

        const creatorLink = document.getElementById('jannyCharCreator');
        if (creatorLink) {
            creatorLink.addEventListener('click', (e) => {
                e.preventDefault();
                const name = creatorLink.textContent.trim();
                if (name && name !== 'Unknown') {
                    closePreviewModal();
                    if (jannyViewMode === 'following') {
                        _jannyReturnToFollowing = true;
                        switchJannyViewMode('browse');
                    }
                    filterByAuthor(name);
                }
            });
        }

        // Avatar click → full-size image viewer (desktop only at event time; on mobile
        // bail before stopPropagation so the delegated tap runs)
        const jannyAvatar = document.getElementById('jannyCharAvatar');
        if (jannyAvatar) {
            jannyAvatar.addEventListener('click', (e) => {
                if (isMobileMode()) return;
                e.stopPropagation();
                if (!jannyAvatar.src || jannyAvatar.src.endsWith('/img/ai4.png')) return;
                BrowseView.openAvatarViewer(jannyAvatar.src);
            });
        }

        on('jannyImportBtn', 'click', () => {
            if (!jannySelectedChar) return;
            const importBtn = document.getElementById('jannyImportBtn');
            if (importBtn?.dataset.stubOnly === '1') {
                const confirmed = window.confirm(
                    'The full character definition could not be loaded (blocked by Cloudflare). Import a metadata-only stub card with no definition or greeting?'
                );
                if (!confirmed) return;
            }
            importCharacter(jannySelectedChar);
        });

        const modalOverlay = document.getElementById('jannyCharModal');
        if (modalOverlay) {
            modalOverlay.addEventListener('click', (e) => {
                if (e.target === modalOverlay) closePreviewModal();
            });
        }

        window.registerOverlay?.({ id: 'jannyCharModal', tier: 7, close: () => closePreviewModal() });
        window.registerOverlay?.({ id: 'jannyAuthorBanner', tier: 9, close: () => clearAuthorFilter() });
    }
}

function doSearch() {
    const input = document.getElementById('jannySearchInput');
    const clearBtn = document.getElementById('jannyClearSearchBtn');
    const val = (input?.value || '').trim();

    if (jannyAuthorFilter) {
        jannyAuthorFilter = null;
        const banner = document.getElementById('jannyAuthorBanner');
        if (banner) banner.classList.add('hidden');
    }

    jannyCurrentSearch = val;
    jannyCurrentPage = 1;

    if (clearBtn) {
        clearBtn.classList.toggle('hidden', !val);
    }

    // When searching with text, default to relevance sort
    const sortSelect = document.getElementById('jannySortSelect');
    if (val && sortSelect && jannySortMode === 'newest') {
        jannySortMode = 'relevant';
        sortSelect.value = 'relevant';
        sortSelect._customSelect?.update?.();
    }

    loadCharacters(false);
}

function filterByAuthor(authorName) {
    jannyAuthorFilter = authorName;
    view._cdRef = { creatorName: authorName };
    jannyCurrentSearch = '';
    jannyCurrentPage = 1;
    jannySortMode = 'relevant';

    const sortSelect = document.getElementById('jannySortSelect');
    if (sortSelect) {
        sortSelect.value = 'relevant';
        sortSelect._customSelect?.update?.();
    }

    const searchInput = document.getElementById('jannySearchInput');
    if (searchInput) searchInput.value = '';
    const clearBtn = document.getElementById('jannyClearSearchBtn');
    if (clearBtn) clearBtn.classList.add('hidden');

    const banner = document.getElementById('jannyAuthorBanner');
    const bannerName = document.getElementById('jannyAuthorBannerName');
    if (banner && bannerName) {
        bannerName.textContent = authorName;
        banner.classList.remove('hidden');
        window.pushOverlayGuard?.();
    }
    updateJannyFollowBtn();

    loadCharacters(false);
}

function clearAuthorFilter() {
    jannyAuthorFilter = null;

    const banner = document.getElementById('jannyAuthorBanner');
    if (banner) banner.classList.add('hidden');
    updateJannyFollowBtn();

    if (_jannyReturnToFollowing) {
        _jannyReturnToFollowing = false;
        switchJannyViewMode('following');
        return;
    }

    jannyCharacters = [];
    jannyCurrentPage = 1;
    loadCharacters(false);
}

function updateNsfwToggle() {
    const btn = document.getElementById('jannyNsfwToggle');
    if (!btn) return;

    if (jannyContentMode === 'nsfw') {
        btn.classList.add('active');
        btn.innerHTML = '<i class="fa-solid fa-fire-flame-curved"></i> <span>NSFW Only</span>';
        btn.title = 'Showing NSFW only — click to switch to SFW Only';
    } else if (jannyContentMode === 'all') {
        btn.classList.add('active');
        btn.innerHTML = '<i class="fa-solid fa-fire"></i> <span>All</span>';
        btn.title = 'Showing SFW & NSFW — click to switch to NSFW Only';
    } else {
        btn.classList.remove('active');
        btn.innerHTML = '<i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>';
        btn.title = 'Showing SFW only — click to show All (SFW + NSFW)';
    }
}

// ========================================
// BROWSE VIEW CLASS
// ========================================

class JannyBrowseView extends BrowseView {

    constructor(provider) {
        super(provider);
        view = this;
    }

    _extractProviderIds(char, idSet) {
        const jannyData = char.data?.extensions?.jannyai;
        if (jannyData?.id) idSet.add(String(jannyData.id));
    }

    get previewModalId() { return 'jannyCharModal'; }

    // ── Following Manager ───────────────────────────────────

    get supportsFollowingManager() { return true; }
    get hasModeToggle() { return true; }

    async getFollowedCreators() {
        loadJannyFollowedCreators();
        return jannyFollowedCreators.map((c, i) => ({
            id: c.id,
            name: c.name,
            creatorId: c.creatorId || null,
            followedAt: i,
        }));
    }

    async followCreator(query) {
        if (!query) return null;
        let clean = String(query).trim();
        // Accept JannyAI creator/search URL or @handle
        const urlMatch = clean.match(/jannyai\.com\/(?:creators?|users?)\/([^/?#]+)/i);
        if (urlMatch) clean = decodeURIComponent(urlMatch[1]);
        clean = clean.replace(/^@/, '').trim();
        if (!clean) return null;

        if (isJannyCreatorFollowed(clean)) {
            showToast('Already following this creator', 'info');
            return null;
        }

        // Best-effort lookup to normalize casing/creatorId
        let resolvedName = clean;
        let resolvedCreatorId = null;
        try {
            const res = await meiliMultiSearch({ search: clean, page: 1, limit: 10 });
            const hits = res?.results?.[0]?.hits || [];
            const match = hits.find(h => (h.creatorUsername || '').toLowerCase() === clean.toLowerCase());
            if (match) {
                resolvedName = match.creatorUsername || clean;
                resolvedCreatorId = match.creatorId || null;
            }
        } catch { /* save name directly */ }

        followJannyCreatorLocal(resolvedName, resolvedCreatorId);
        if (jannyViewMode === 'following') {
            jannyFollowingCharacters = [];
            loadJannyFollowingCharacters(true);
        }
        return { id: resolvedName.toLowerCase(), name: resolvedName };
    }

    async unfollowCreator(id) {
        unfollowJannyCreatorLocal(id);
        return true;
    }

    browseCreatorFromManager(creator) {
        _jannyReturnToFollowing = true;
        switchJannyViewMode('browse');
        filterByAuthor(creator.name);
    }

    getFollowingManagerSortOptions() {
        return [
            { value: 'name_asc', label: 'Name A-Z' },
            { value: 'name_desc', label: 'Name Z-A' },
            { value: 'recent', label: 'Recently Added' },
        ];
    }

    getSettingsConfig() {
        return {
            browseSortOptions: [
                { value: 'newest', label: 'Newest' },
                { value: 'oldest', label: 'Oldest' },
                { value: 'tokens_desc', label: 'Most Tokens' },
                { value: 'tokens_asc', label: 'Least Tokens' },
            ],
            followingSortOptions: [
                { value: 'newest', label: 'Newest Created' },
                { value: 'oldest', label: 'Oldest First' },
                { value: 'tokens_desc', label: 'Most Tokens' },
                { value: 'name_asc', label: 'Name A-Z' },
                { value: 'name_desc', label: 'Name Z-A' },
            ],
            viewModes: [
                { value: 'browse', label: 'Browse' },
                { value: 'following', label: 'Following' },
            ],
        };
    }

    closePreview() {
        closePreviewModal();
    }

    get mobileFilterIds() {
        return {
            sort: 'jannySortSelect',
            timelineSort: 'jannyFollowingSortSelect',
            tags: 'jannyTagsBtn',
            filters: 'jannyFiltersBtn',
            nsfw: 'jannyNsfwToggle',
            refresh: 'jannyRefreshBtn',
            modeBrowseSelector: '.chub-view-btn[data-janny-view="browse"]',
            modeFollowSelector: '.chub-view-btn[data-janny-view="following"]',
            modeBtnClass: 'chub-view-btn',
        };
    }

    // ── Filter Bar ──────────────────────────────────────────

    renderFilterBar() {
        return `
            <!-- Mode Toggle -->
            <div class="chub-view-toggle">
                <button class="chub-view-btn active" data-janny-view="browse" title="Browse all characters">
                    <i class="fa-solid fa-compass"></i> <span>Browse</span>
                </button>
                <button class="chub-view-btn" data-janny-view="following" title="Characters from creators you follow">
                    <i class="fa-solid fa-users"></i> <span>Following</span>
                </button>
            </div>

            <!-- Sort -->
            <div class="browse-sort-container">
                <select id="jannySortSelect" class="glass-select" title="Sort order">
                    <optgroup label="Date">
                        <option value="newest" ${jannySortMode === 'newest' ? 'selected' : ''}>🆕 Newest</option>
                        <option value="oldest" ${jannySortMode === 'oldest' ? 'selected' : ''}>🕐 Oldest</option>
                    </optgroup>
                    <optgroup label="Tokens">
                        <option value="tokens_desc" ${jannySortMode === 'tokens_desc' ? 'selected' : ''}>📊 Most Tokens</option>
                        <option value="tokens_asc" ${jannySortMode === 'tokens_asc' ? 'selected' : ''}>📊 Least Tokens</option>
                    </optgroup>
                    <optgroup label="Search">
                        <option value="relevant" ${jannySortMode === 'relevant' ? 'selected' : ''}>🔍 Relevance</option>
                    </optgroup>
                </select>
                <select id="jannyFollowingSortSelect" class="glass-select hidden" title="Sort following timeline">
                    <option value="newest" selected>🆕 Newest Created</option>
                    <option value="oldest">🕐 Oldest First</option>
                    <option value="tokens_desc">📊 Most Tokens</option>
                    <option value="name_asc">📝 Name A-Z</option>
                    <option value="name_desc">📝 Name Z-A</option>
                </select>
            </div>

            <!-- Tags & Advanced Filters -->
            <div class="browse-tags-dropdown-container" style="position: relative;">
                <button id="jannyTagsBtn" class="glass-btn" title="Tag filters and advanced options">
                    <i class="fa-solid fa-tags"></i> <span id="jannyTagsBtnLabel">Tags</span>
                </button>
                <div id="jannyTagsDropdown" class="dropdown-menu browse-tags-dropdown hidden">
                    <div class="browse-tags-search-row">
                        <input type="search" id="jannyTagsSearchInput" placeholder="Search tags..." autocomplete="one-time-code">
                        <button id="jannyTagsClearBtn" class="glass-btn icon-only" title="Clear all tag filters">
                            <i class="fa-solid fa-rotate-left"></i>
                        </button>
                    </div>
                    <div class="browse-tags-list" id="jannyTagsList"></div>
                    <hr style="margin: 10px 0; border-color: var(--glass-border);">
                    <div class="dropdown-section-title"><i class="fa-solid fa-gear"></i> Advanced Options</div>
                    <div class="browse-advanced-option">
                        <label><i class="fa-solid fa-text-width"></i> Min Tokens</label>
                        <input type="number" id="jannyMinTokens" class="glass-input-small" value="${jannyMinTokens}" min="0" max="100000" step="100">
                    </div>
                    <div class="browse-advanced-option">
                        <label><i class="fa-solid fa-text-width"></i> Max Tokens</label>
                        <input type="number" id="jannyMaxTokens" class="glass-input-small" value="${jannyMaxTokens}" min="0" max="500000" step="1000">
                    </div>
                </div>
            </div>

            <!-- Feature Filters -->
            <div class="browse-more-filters" style="position: relative;">
                <button id="jannyFiltersBtn" class="glass-btn" title="Additional filters">
                    <i class="fa-solid fa-sliders"></i> <span>Features</span>
                </button>
                <div id="jannyFiltersDropdown" class="dropdown-menu browse-features-dropdown hidden" style="width: 240px;">
                    <div class="dropdown-section-title">Content:</div>
                    <label class="filter-checkbox"><input type="checkbox" id="jannyFilterLowQuality"> <i class="fa-solid fa-filter-circle-xmark"></i> Show Low-Quality</label>
                    <hr style="margin: 8px 0; border-color: var(--glass-border);">
                    <div class="dropdown-section-title">Library:</div>
                    <label class="filter-checkbox"><input type="checkbox" id="jannyFilterHideOwned"> <i class="fa-solid fa-check"></i> Hide Owned Characters</label>
                    <label class="filter-checkbox"><input type="checkbox" id="jannyFilterHidePossible"> <i class="fa-solid fa-check" style="color: #f0a500;"></i> Hide Possible Matches</label>
                </div>
            </div>

            <!-- NSFW toggle -->
            <button id="jannyNsfwToggle" class="glass-btn nsfw-toggle" title="Toggle NSFW content">
                <i class="fa-solid fa-shield-halved"></i> <span>SFW Only</span>
            </button>

            <!-- Refresh -->
            <button id="jannyRefreshBtn" class="glass-btn icon-only" title="Refresh">
                <i class="fa-solid fa-sync"></i>
            </button>
        `;
    }

    // ── Main View ───────────────────────────────────────────

    renderView() {
        return `
            <div id="jannyBrowseSection" class="browse-section">
                <div class="browse-search-bar">
                    <div class="browse-search-input-wrapper">
                        <i class="fa-solid fa-search"></i>
                        <input type="search" id="jannySearchInput" placeholder="Search JannyAI characters..." autocomplete="one-time-code">
                        <button id="jannyClearSearchBtn" class="browse-search-clear hidden" title="Clear search">
                            <i class="fa-solid fa-xmark"></i>
                        </button>
                        <button id="jannySearchBtn" class="browse-search-submit">
                            <i class="fa-solid fa-arrow-right"></i>
                        </button>
                    </div>
                </div>

                <!-- Author Filter Banner -->
                <div id="jannyAuthorBanner" class="browse-author-banner hidden">
                    <div class="browse-author-banner-content">
                        <i class="fa-solid fa-magnifying-glass"></i>
                        <span>Searching for <strong id="jannyAuthorBannerName">Author</strong> <span class="browse-author-banner-hint">(keyword search, may include unrelated results)</span></span>
                    </div>
                    <div class="browse-author-banner-actions">
                        <button id="jannyFollowAuthorBtn" class="glass-btn" title="Follow this creator" style="display: none;">
                            <i class="fa-regular fa-heart"></i> <span>Follow</span>
                        </button>
                        <button id="jannyClearAuthorBtn" class="glass-btn icon-only" title="Clear author filter">
                            <i class="fa-solid fa-times"></i>
                        </button>
                    </div>
                </div>

                <!-- Results Grid -->
                <div id="jannyGrid" class="browse-grid"></div>

                <!-- Load More -->
                <div class="browse-load-more" id="jannyLoadMore" style="display: none;">
                    <button id="jannyLoadMoreBtn" class="glass-btn">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>

            <!-- Following Section -->
            <div id="jannyFollowingSection" class="browse-section hidden">
                <div class="chub-timeline-header">
                    <div class="chub-timeline-header-left">
                        <h3><i class="fa-solid fa-clock"></i> Timeline</h3>
                        <p>Characters from JannyAI creators you follow</p>
                    </div>
                    <div class="chub-timeline-header-right">
                        <button class="follow-mgr-toggle-btn glass-btn" id="jannyaiFollowMgrToggle"
                                title="Manage followed creators">
                            <i class="fa-solid fa-users-gear"></i> Manage
                        </button>
                    </div>
                </div>
                ${this.renderFollowingManagerPanel()}
                <div id="jannyFollowingGrid" class="browse-grid"></div>
                <div class="browse-load-more" id="jannyFollowingLoadMore" style="display: none;">
                    <button id="jannyFollowingLoadMoreBtn" class="glass-btn">
                        <i class="fa-solid fa-plus"></i> Load More
                    </button>
                </div>
            </div>
        `;
    }

    // ── Modals ──────────────────────────────────────────────

    renderModals() {
        return `
    <div id="jannyCharModal" class="modal-overlay hidden">
        <div class="modal-glass browse-char-modal">
            <div class="modal-header">
                <div class="browse-char-header-info">
                    <img id="jannyCharAvatar" src="/img/ai4.png" alt="" class="browse-char-avatar">
                    <div>
                        <h2 id="jannyCharName">Character Name</h2>
                        <p class="browse-char-meta">
                            by <a id="jannyCharCreator" href="#" class="creator-link browse-meta-identity" title="Click to see all characters by this author">Creator</a>
                        </p>
                    </div>
                </div>
                <div class="modal-controls">
                    <button id="jannyCopyUrlBtn" class="action-btn secondary icon-only" title="Copy character URL">
                        <i class="fa-solid fa-link"></i>
                    </button>
                    <a id="jannyOpenInBrowserBtn" href="#" target="_blank" class="action-btn secondary" title="Open on JannyAI">
                        <i class="fa-solid fa-external-link"></i> Open
                    </a>
                    <button id="jannyImportBtn" class="action-btn primary" title="Download to SillyTavern">
                        <i class="fa-solid fa-download"></i> Import
                    </button>
                    <button class="close-btn" id="jannyCharClose">&times;</button>
                </div>
            </div>
            <div class="browse-char-body">
                <div class="browse-char-meta-grid">
                    <div class="browse-char-stats">
                        <div class="browse-stat">
                            <i class="fa-solid fa-message"></i>
                            <span id="jannyCharTokens">0</span> tokens
                        </div>
                        <div class="browse-stat">
                            <i class="fa-solid fa-calendar"></i>
                            <span id="jannyCharDate">Unknown</span>
                        </div>
                    </div>
                    <div class="browse-char-tags" id="jannyCharTags"></div>
                </div>

                <!-- Creator's Notes (website description, may contain images) -->
                <div class="browse-char-section" id="jannyCharCreatorNotesSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="jannyCharCreatorNotes" data-label="Creator's Notes" data-icon="fa-solid fa-feather-pointed" title="Click to expand">
                        <i class="fa-solid fa-feather-pointed"></i> Creator's Notes
                    </h3>
                    <div id="jannyCharCreatorNotes" class="scrolling-text"></div>
                </div>

                <!-- Description (personality field) -->
                <div class="browse-char-section" id="jannyCharDescriptionSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="jannyCharDescription" data-label="Description" data-icon="fa-solid fa-scroll" title="Click to expand">
                        <i class="fa-solid fa-scroll"></i> Description
                    </h3>
                    <div id="jannyCharDescription" class="scrolling-text"></div>
                </div>

                <!-- Scenario -->
                <div class="browse-char-section" id="jannyCharScenarioSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="jannyCharScenario" data-label="Scenario" data-icon="fa-solid fa-theater-masks" title="Click to expand">
                        <i class="fa-solid fa-theater-masks"></i> Scenario
                    </h3>
                    <div id="jannyCharScenario" class="scrolling-text"></div>
                </div>

                <!-- Example Dialogs -->
                <div class="browse-char-section browse-section-collapsed" id="jannyCharExamplesSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="jannyCharExamples" data-label="Example Dialogs" data-icon="fa-solid fa-comments" title="Click to expand">
                        <i class="fa-solid fa-comments"></i> Example Dialogs
                        <span class="browse-section-inline-toggle" title="Toggle inline"><i class="fa-solid fa-chevron-down"></i></span>
                    </h3>
                    <div id="jannyCharExamples" class="scrolling-text"></div>
                </div>

                <!-- First Message -->
                <div class="browse-char-section" id="jannyCharFirstMsgSection" style="display: none;">
                    <h3 class="browse-section-title" data-section="jannyCharFirstMsg" data-label="First Message" data-icon="fa-solid fa-message" title="Click to expand">
                        <i class="fa-solid fa-message"></i> First Message
                    </h3>
                    <div id="jannyCharFirstMsg" class="scrolling-text first-message-preview"></div>
                </div>
            </div>
        </div>
    </div>`;
    }

    // ── Lifecycle ───────────────────────────────────────────

    _getImageGridIds() { return ['jannyGrid', 'jannyFollowingGrid']; }

    canLoadMore() {
        if (jannyViewMode === 'following') {
            return jannyFollowingDisplayLimit < jannyFollowingFiltered.length;
        }
        return jannyHasMore && !jannyIsLoading && jannyViewMode === 'browse';
    }

    loadMore() {
        if (jannyViewMode === 'following') {
            jannyFollowingDisplayLimit += 60;
            renderJannyFollowing(true);
            return;
        }
        jannyCurrentPage++;
        loadCharacters(true);
    }

    init() {
        super.init();
        loadJannyFollowedCreators();
        this.buildLocalLibraryLookup();
        initJannyView();
        const grid = document.getElementById('jannyGrid');
        if (grid) this.observeImages(grid);
        // No initial load here: init() runs before applyDefaults(), so activate() issues it.
    }

    getSearchInputId(mode) {
        return mode === 'character' ? 'jannySearchInput' : null;
    }

    applyDefaults(defaults) {
        if (defaults.view === 'following') {
            switchJannyViewMode('following');
        }
        if (defaults.sort) {
            if (jannyViewMode === 'browse') {
                jannySortMode = defaults.sort;
                const el = document.getElementById('jannySortSelect');
                if (el) {
                    el.value = defaults.sort;
                    el._customSelect?.update?.();
                }
            } else {
                jannyFollowingSort = defaults.sort;
                const el = document.getElementById('jannyFollowingSortSelect');
                if (el) {
                    el.value = defaults.sort;
                    el._customSelect?.update?.();
                }
            }
        }
        if (defaults.hideOwned) {
            jannyFilterHideOwned = true;
            const el = document.getElementById('jannyFilterHideOwned');
            if (el) el.checked = true;
        }
        if (defaults.hidePossible) {
            jannyFilterHidePossible = true;
            const el = document.getElementById('jannyFilterHidePossible');
            if (el) el.checked = true;
        }
        if (defaults.hideOwned || defaults.hidePossible) updateJannyFiltersButton();
    }

    activate(container, options = {}) {
        if (options.domRecreated) {
            jannyCurrentSearch = '';
            jannyAuthorFilter = null;
            jannyCharacters = [];
            jannyCurrentPage = 1;
            jannyHasMore = true;
            jannyIsLoading = false;
            jannyGridRenderedCount = 0;
            jannyViewMode = 'browse';
            jannyFollowingCharacters = [];
            jannyFollowingFiltered = [];
            jannyFollowingDisplayLimit = 60;
        }
        const wasInitialized = this._initialized;
        super.activate(container, options);

        if (wasInitialized && this._initialized && !options.domRecreated) {
            delegatesInitialized = true;
            this.buildLocalLibraryLookup();
            this.reconnectImageObserver();
        }

        // Test for real cards, not child nodes: an aborted load leaves skeletons.
        const grid = document.getElementById('jannyGrid');
        const painted = !!grid?.querySelector('.browse-card');
        if (jannyViewMode === 'following') {
            if (jannyFollowingCharacters.length === 0) loadJannyFollowingCharacters(false);
        } else if (jannyCharacters.length === 0) {
            loadCharacters(false);
        } else if (!painted) {
            jannyGridRenderedCount = 0;
            renderGrid(jannyCharacters, false);
        }

        // Browsing itself rides MeiliSearch (CORS-open), but opening any card needs the
        // Cloudflare-gated page fetch. Clear it now, while the user is still scanning the grid,
        // so the first card they open does not sit through a refresh. Probe-first, so a valid
        // clearance costs one request and no tab; fire-and-forget so activation never blocks.
        warmJanitorClearance(`${JANNY_SITE_BASE}/characters/search`).catch(() => {});
    }

    // ── Library Lookup (BrowseView contract) ────────────────

    refreshInLibraryBadges() {
        super.refreshInLibraryBadges(card => {
            const id = card.dataset.jannyId;
            const name = card.querySelector('.browse-card-name')?.textContent || '';
            const creatorUsername = card.querySelector('.browse-card-creator-link')?.textContent || '';
            return isCharInLocalLibrary({ id, name, creatorUsername });
        });
    }

    deactivate() {
        jannyDetailFetchToken++;
        delegatesInitialized = false;
        super.deactivate();
        this.disconnectImageObserver();
    }
}

const jannyBrowseView = new JannyBrowseView(null);

// Expose for library.js to call from viewOnProvider (linked character preview)
window.openJannyCharPreview = function(hit) {
    openPreviewModal(hit);
};

export default jannyBrowseView;
