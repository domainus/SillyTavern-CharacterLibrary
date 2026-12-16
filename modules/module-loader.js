/**
 * Module Loader for SillyTavern Character Library
 *
 * Two-tier initialization:
 *   Tier 1 - Loaded immediately (critical for Characters grid / detail modal)
 *   Tier 2 - Lazily loaded on first use via proxy stubs
 */

import ProviderRegistry from './providers/provider-registry.js';
import CoreAPI from './core-api.js';


// ========================================
// CSS LOADER
// ========================================

const MODULE_CSS_VERSION = 92;

function loadModuleCSS(path) {
    return new Promise((resolve) => {
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        const url = new URL(path, import.meta.url);
        url.searchParams.set('v', MODULE_CSS_VERSION);
        link.href = url.href;
        link.onload = resolve;
        link.onerror = resolve;
        document.head.appendChild(link);
    });
}


// ========================================
// LAZY BRIDGE HELPERS
// ========================================

/**
 * Creates a group of window.* bridges that share a single dynamic import.
 * On first invocation of ANY bridge in the group the module is imported once;
 * setupFn then replaces every stub with the real function so subsequent calls
 * go straight through with zero overhead.
 */
function createLazyBridgeGroup(importFn, setupFn) {
    let loading = null;

    function ensureLoaded() {
        if (!loading) {
            loading = importFn().then(mod => {
                setupFn(mod);
                return mod;
            }).catch(err => {
                console.error('[ModuleLoader] Lazy load failed:', err);
                loading = null;
                throw err;
            });
        }
        return loading;
    }

    /**
     * Returns a stub that, on call, triggers the shared import then resolves
     * getTarget() - which by that point has been replaced with the real
     * function by setupFn - and forwards the original arguments.
     */
    function createStub(getTarget) {
        return function (...args) {
            return ensureLoaded().then(() => {
                const realFn = getTarget();
                if (typeof realFn === 'function') {
                    return realFn(...args);
                }
            });
        };
    }

    return { ensureLoaded, createStub };
}


// ========================================
// MODULE REGISTRY
// ========================================

const ModuleLoader = {
    modules: {},
    _lazyLoaders: {},
    _lazyPromises: {},
    initialized: false,

    register(name, module) {
        this.modules[name] = module;
        delete this._lazyLoaders[name];
        window.debugLog?.(`[ModuleLoader] Registered module: ${name}`);
    },

    async initAll(dependencies) {
        for (const [name, module] of Object.entries(this.modules)) {
            try {
                if (module.init && !module._mlInitDone) {
                    await module.init(dependencies);
                    module._mlInitDone = true;
                    window.debugLog?.(`[ModuleLoader] Initialized module: ${name}`);
                }
            } catch (err) {
                console.error(`[ModuleLoader] Failed to initialize module: ${name}`, err);
            }
        }
        this.initialized = true;
    },

    get(name) {
        if (this.modules[name]) return this.modules[name];
        if (this._lazyLoaders[name]) return this._createLazyProxy(name);
        return null;
    },

    async ensureLoaded(name) {
        if (this.modules[name]) return this.modules[name];
        const loader = this._lazyLoaders[name];
        if (loader) {
            await loader();
            return this.modules[name];
        }
        return null;
    },

    _registerLazy(name, loadFn) {
        this._lazyLoaders[name] = () => {
            if (!this._lazyPromises[name]) {
                this._lazyPromises[name] = loadFn().catch(err => {
                    console.error(`[ModuleLoader] Lazy load of '${name}' failed:`, err);
                    delete this._lazyPromises[name];
                    throw err;
                });
            }
            return this._lazyPromises[name];
        };
    },

    /**
     * Returns a Proxy whose property accesses produce async stub functions.
     * Callers like:
     *     const mod = CoreAPI.getModule('batch-tagging');
     *     if (mod?.openModal) { mod.openModal(); }
     * transparently trigger the lazy import on first method call.
     */
    _createLazyProxy(name) {
        const self = this;
        return new Proxy({}, {
            get(target, prop) {
                if (prop === 'then' || prop === Symbol.toPrimitive || prop === Symbol.toStringTag) {
                    return undefined;
                }
                return function (...args) {
                    return self.ensureLoaded(name).then(mod => {
                        if (mod && typeof mod[prop] === 'function') {
                            return mod[prop](...args);
                        }
                    });
                };
            }
        });
    }
};


// ========================================
// INITIALIZATION
// ========================================

async function initModuleSystem() {
    window.debugLog?.('[ModuleLoader] Initializing module system (parallel fast-boot)...');

    const dependencies = {};

    // Start provider CSS & all 11 provider imports IMMEDIATELY in parallel — do NOT wait
    // behind 14 sequential Tier 1 imports!
    const providerCssList = [
        './providers/browse-shared.css',
        './providers/multi-search.css',
        './providers/online-lorebooks.css',
        './providers/charavault/charavault-browse.css',
        './providers/spicychat/spicychat-browse.css',
        './providers/chub/chub-browse.css',
        './providers/chartavern/chartavern-browse.css',
        './providers/pygmalion/pygmalion-browse.css',
        './providers/wyvern/wyvern-browse.css',
        './providers/datacat/datacat-browse.css',
        './providers/saucepan/saucepan-browse.css',
        './providers/botbooru/botbooru-browse.css',
        './providers/janitorai/janitorai-browse.css',
    ];
    for (const css of providerCssList) loadModuleCSS(css);

    const providerImports = [
        { name: 'chub', load: () => import('./providers/chub/chub-provider.js') },
        // Ahead of janny for the same-state tie-break: getProviderForUrl prefers ENABLED
        // claimants, so with janitorai disabled (the shipped default) a janitorai.com link
        // resolves to jannyai; once both are enabled this order sends it to the source.
        { name: 'janitorai', load: () => import('./providers/janitorai/janitorai-provider.js') },
        { name: 'janny', load: () => import('./providers/janny/janny-provider.js') },
        { name: 'chartavern', load: () => import('./providers/chartavern/chartavern-provider.js') },
        { name: 'pygmalion', load: () => import('./providers/pygmalion/pygmalion-provider.js') },
        { name: 'wyvern', load: () => import('./providers/wyvern/wyvern-provider.js') },
        { name: 'datacat', load: () => import('./providers/datacat/datacat-provider.js') },
        { name: 'saucepan', load: () => import('./providers/saucepan/saucepan-provider.js') },
        { name: 'botbooru', load: () => import('./providers/botbooru/botbooru-provider.js') },
        { name: 'spicychat', load: () => import('./providers/spicychat/spicychat-provider.js') },
        { name: 'charavault', load: () => import('./providers/charavault/charavault-provider.js') },
        { name: 'risurealm', load: () => import('./providers/risurealm/risurealm-provider.js') },
        { name: 'aicharactercards', load: () => import('./providers/aicharactercards/aicc-provider.js') },
    ];

    // Expose ProviderRegistry right away & notify as soon as the first enabled provider lands
    // so switching to Online is near-instant instead of waiting for all 25 modules sequentially.
    window.ProviderRegistry = ProviderRegistry;
    window.closeActiveBrowseDropdowns = ProviderRegistry.closeActiveBrowseDropdowns;

    let firstProviderReadyFired = false;
    const providerTasks = providerImports.map((entry) =>
        entry.load().then(async (mod) => {
            const p = mod.default;
            if (!p) return;
            ProviderRegistry.registerProvider(p);
            await ProviderRegistry.initSingleProvider?.(p, CoreAPI);
            if (!firstProviderReadyFired && p.hasView && !p.disabledByDefault) {
                firstProviderReadyFired = true;
                window.dispatchEvent(new CustomEvent('cl-providers-ready'));
                if (window.getCurrentView?.() === 'online') {
                    window.activateOnlineProvider?.();
                }
            }
        }).catch((err) => {
            console.warn(`[ModuleLoader] Failed to load ${entry.name} provider:`, err);
        })
    );

    const allProvidersDone = Promise.allSettled(providerTasks).then(async () => {
        try {
            await ProviderRegistry.finalizeProvidersInit?.(CoreAPI);
        } catch (err) {
            console.warn('[ModuleLoader] Provider finalization error:', err);
        }
        window.debugLog?.(`[ModuleLoader] All providers ready (${ProviderRegistry.getAllProviders().length}/${providerImports.length})`);
        window.dispatchEvent(new CustomEvent('cl-providers-ready'));
        window.dispatchEvent(new CustomEvent('cl-providers-updated'));
        if (window.getCurrentView?.() === 'online') {
            window.refreshOnlineProviderSelector?.();
            window.activateOnlineProvider?.();
        }
    });

    // ============================
    // TIER 1 - Parallel immediate modules (zero sequential waterfall!)
    // ============================

    loadModuleCSS('./card-file-ops.css');
    loadModuleCSS('./local-power-tools.css');

    const tier1Tasks = [
        import('./multi-select.js').then(m => {
            loadModuleCSS('./multi-select.css');
            ModuleLoader.register('multi-select', m.default);
        }).catch(err => console.warn('[ModuleLoader] Could not load multi-select module:', err)),

        import('./context-menu.js').then(m => {
            loadModuleCSS('./context-menu.css');
            ModuleLoader.register('context-menu', m.default);
        }).catch(err => console.warn('[ModuleLoader] Could not load context-menu module:', err)),

        import('./gallery-viewer.js').then(m => {
            loadModuleCSS('./gallery-viewer.css');
            ModuleLoader.register('gallery-viewer', m.default);
            window.openGalleryViewerWithImages = m.openViewerWithImages;
            window.closeGalleryViewer = m.closeViewer;
        }).catch(err => console.warn('[ModuleLoader] Could not load gallery-viewer module:', err)),

        import('./character-versions.js').then(m => {
            loadModuleCSS('./character-versions.css');
            ModuleLoader.register('character-versions', m.default);
            window.renderVersionsPane = m.renderVersionsPane;
            window.cleanupVersionsPane = m.cleanupVersionsPane;
            window.autoSnapshotBeforeChange = m.autoSnapshotBeforeChange;
        }).catch(err => console.warn('[ModuleLoader] Could not load character-versions module:', err)),

        import('./card-updates.js').then(m => {
            loadModuleCSS('./card-updates.css');
            ModuleLoader.register('card-updates', m.default);
            window.checkAllCardUpdates = m.checkAllLinkedCharacters;
        }).catch(err => console.warn('[ModuleLoader] Could not load card-updates module:', err)),

        import('./gallery-sync.js').then(m => {
            loadModuleCSS('./gallery-sync.css');
            ModuleLoader.register('gallery-sync', m.default);
            window.auditGalleryIntegrity = m.auditGalleryIntegrity;
            window.updateGallerySyncWarning = m.updateWarningIndicator;
        }).catch(err => console.warn('[ModuleLoader] Could not load gallery-sync module:', err)),

        import('./recommender.js').then(m => {
            loadModuleCSS('./recommender.css');
            ModuleLoader.register('recommender', m.default);
            window.openRecommender = m.openModal;
        }).catch(err => console.warn('[ModuleLoader] Could not load recommender module:', err)),

        import('./custom-css.js').then(m => {
            loadModuleCSS('./custom-css.css');
            ModuleLoader.register('custom-css', m.default);
            window.openCustomCssModal = m.openModal;
        }).catch(err => console.warn('[ModuleLoader] Could not load custom-css module:', err)),

        import('./css-assistant.js').then(m => {
            loadModuleCSS('./css-assistant.css');
            ModuleLoader.register('css-assistant', m.default);
        }).catch(err => console.warn('[ModuleLoader] Could not load css-assistant module:', err)),

        import('./character-creator.js').then(m => {
            loadModuleCSS('./character-creator.css');
            ModuleLoader.register('character-creator', m.default);
            window.openCharacterCreator = m.openModal;
            window.closeCharacterCreator = m.maybeClose;
            window.isCharacterCreatorDirty = m.isDirty;
            window.closeAiStudio = m.closeStudio;
            window.closeNotesPreview = m.closeNotesPreview;
        }).catch(err => console.warn('[ModuleLoader] Could not load character-creator module:', err)),

        import('./lorebook-manager.js').then(m => {
            loadModuleCSS('./lorebook-manager.css');
            ModuleLoader.register('lorebook-manager', m.default);
            window.openLorebookManager = m.openModal;
        }).catch(err => console.warn('[ModuleLoader] Could not load lorebook-manager module:', err)),

        import('./playlists.js').then(m => {
            loadModuleCSS('./playlists.css');
            ModuleLoader.register('playlists', m.default);
            window.playlistsLoadPlaylists = m.loadPlaylists;
            window.playlistsRemoveFromPlaylist = m.removeFromPlaylist;
            window.playlistsGetAll = m.getAllPlaylists;
            window.playlistsGetPlaylist = m.getPlaylist;
            window.playlistsGetCharacters = m.getPlaylistCharacters;
            window.playlistsGetAvatarSet = m.getPlaylistAvatarSet;
            window.playlistsGetForChar = m.getPlaylistsForChar;
            window.playlistsIsCharInAny = m.isCharInAnyPlaylist;
            window.playlistsOnCharDeleted = m.onCharacterDeleted;
            window.playlistsPruneDeleted = m.pruneDeletedCharacters;
            window.openPlaylistPicker = m.openPlaylistPicker;
            window.openPlaylistManager = m.openPlaylistManager;
        }).catch(err => console.warn('[ModuleLoader] Could not load playlists module:', err)),

        import('./media-download-queue.js').then(m => {
            loadModuleCSS('./media-download-queue.css');
            ModuleLoader.register('media-download-queue', m.default);
            window.enqueueMediaDownloadJob = m.enqueueJob;
            window.mediaDownloadQueueOnCharDeleted = m.onCharacterDeleted;
        }).catch(err => console.warn('[ModuleLoader] Could not load media-download-queue module:', err)),

        import('./tag-utils.js').then(m => {
            window.TagUtils = m;
        }).catch(err => console.warn('[ModuleLoader] Could not load tag-utils module:', err)),
    ];

    // Gallery Extractors - lazy-loaded on first use to save memory
    let _extractorsLoaded = false;
    async function ensureExtractorsLoaded() {
        if (_extractorsLoaded) return;
        _extractorsLoaded = true;
        try {
            const { findCharacterGalleryUrls, extractGalleryImages, identifyGallerySources } = await import('./gallery-extractors/extractor-registry.js');
            await Promise.all([
                import('./gallery-extractors/imgchest.js'),
                import('./gallery-extractors/imgbb.js'),
                import('./gallery-extractors/gdrive.js'),
                import('./gallery-extractors/catbox.js'),
                import('./gallery-extractors/mega.js'),
                import('./gallery-extractors/postimg.js'),
                import('./gallery-extractors/imgbox.js'),
                import('./gallery-extractors/civitai.js'),
                import('./gallery-extractors/dropbox.js'),
                import('./gallery-extractors/pixiv.js')
            ]);
            window.findCharacterGalleryUrls = findCharacterGalleryUrls;
            window.extractGalleryImages = extractGalleryImages;
            window.identifyGallerySources = identifyGallerySources;
            window.debugLog?.('[ModuleLoader] Gallery extractors loaded (on demand)');
        } catch (err) {
            _extractorsLoaded = false;
            console.warn('[ModuleLoader] Could not load gallery extractors:', err);
        }
    }
    window.ensureExtractorsLoaded = ensureExtractorsLoaded;

    // Register Tier 2 lazy bridges immediately (zero network cost)
    setupLazyBatchTagging();
    setupLazyTagsManager();
    setupLazyBatchTransfer();
    loadModuleCSS('./chats.css');
    setupLazyChats();

    await Promise.allSettled([...tier1Tasks, allProvidersDone]);

    // Initialize all Tier 1 modules
    await ModuleLoader.initAll(dependencies);

    window.debugLog?.('[ModuleLoader] Module system ready');
}


// ========================================
// LAZY: BATCH TAGGING
// ========================================

function setupLazyBatchTagging() {
    ModuleLoader._registerLazy('batch-tagging', async () => {
        const mod = await import('./batch-tagging.js');
        // Awaited: the first open otherwise paints the modal unstyled until the link lands
        await loadModuleCSS('./batch-tagging.css');
        ModuleLoader.register('batch-tagging', mod.default);
        await mod.default.init({});
        mod.default._mlInitDone = true;
        window.debugLog?.('[ModuleLoader] Lazy-loaded batch-tagging');
    });
}


// ========================================
// LAZY: TAGS MANAGER
// ========================================

function setupLazyTagsManager() {
    ModuleLoader._registerLazy('tags-manager', async () => {
        const mod = await import('./tags-manager.js');
        await loadModuleCSS('./tags-manager.css');
        ModuleLoader.register('tags-manager', mod.default);
        await mod.default.init({});
        mod.default._mlInitDone = true;
        window.debugLog?.('[ModuleLoader] Lazy-loaded tags-manager');
    });
}


// ========================================
// LAZY: BATCH TRANSFER (bundle export/import)
// ========================================

function setupLazyBatchTransfer() {
    ModuleLoader._registerLazy('batch-transfer', async () => {
        const mod = await import('./batch-transfer.js');
        await loadModuleCSS('./batch-transfer.css');
        ModuleLoader.register('batch-transfer', mod.default);
        await mod.default.init({});
        mod.default._mlInitDone = true;
        window.debugLog?.('[ModuleLoader] Lazy-loaded batch-transfer');
    });

    // library.js's import modal routes dropped .zip bundles here
    window.openBatchImportReview = (...args) =>
        ModuleLoader.ensureLoaded('batch-transfer').then(mod => mod?.openImportReview?.(...args));
}


// ========================================
// LAZY: CHATS
// ========================================

function setupLazyChats() {
    const { createStub } = createLazyBridgeGroup(
        () => import('./chats.js'),
        (mod) => {
            const chats = mod.default;
            ModuleLoader.register('chats', chats);
            chats.init({});
            chats._mlInitDone = true;

            window.chatsModule = {
                fetchCharacterChats: chats.fetchCharacterChats,
                createNewChat: chats.createNewChat,
                loadAllChats: chats.loadAllChats,
                renderChats: chats.renderChats,
                clearChatCache: chats.clearChatCache,
                openChatPreview: chats.openChatPreview,
                setChatBoundWorld: chats.setChatBoundWorld,
                listCharacterChatsWithMeta: chats.listCharacterChatsWithMeta,
                listAllChatsWithMeta: chats.listAllChatsWithMeta,
            };

            window.fetchCharacterChats = chats.fetchCharacterChats;
            window.createNewChat = chats.createNewChat;

            window.debugLog?.('[ModuleLoader] Lazy-loaded chats');
        }
    );

    const chatStub = (method) => createStub(() => window.chatsModule?.[method]);

    window.chatsModule = {
        fetchCharacterChats: chatStub('fetchCharacterChats'),
        createNewChat: chatStub('createNewChat'),
        loadAllChats: chatStub('loadAllChats'),
        renderChats: chatStub('renderChats'),
        clearChatCache: chatStub('clearChatCache'),
        openChatPreview: chatStub('openChatPreview'),
        setChatBoundWorld: chatStub('setChatBoundWorld'),
        listCharacterChatsWithMeta: chatStub('listCharacterChatsWithMeta'),
        listAllChatsWithMeta: chatStub('listAllChatsWithMeta'),
    };

    window.fetchCharacterChats = chatStub('fetchCharacterChats');
    window.createNewChat = chatStub('createNewChat');

    // Lazy-loaded power tool entrypoints (zero boot cost)
    window.openFollowedCreatorsFeedModal = async (...args) => {
        const mod = await import('./providers/followed-feed.js');
        return mod.openFollowedCreatorsFeedModal(...args);
    };
    window.openUpdateDashboardModal = async (...args) => {
        const mod = await import('./update-dashboard.js');
        return mod.openUpdateDashboardModal(...args);
    };
    window.openTagNormalizerModal = async (...args) => {
        const mod = await import('./tag-normalizer.js');
        return mod.openTagNormalizerModal(...args);
    };

    // Wire Cmd+K / Ctrl+K Command Palette immediately (lightweight ESM)
    import('./command-palette.js').catch((err) => {
        console.warn('[ModuleLoader] Command Palette failed to load:', err);
    });
}


// ========================================
// EXPOSE & BOOTSTRAP
// ========================================

window.ModuleLoader = ModuleLoader;

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initModuleSystem);
} else {
    queueMicrotask(initModuleSystem);
}
