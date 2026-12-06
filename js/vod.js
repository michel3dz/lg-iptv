/* vod.js — VOD startup.
 *
 * The page is assembled from the modules below, loaded in dependency order by
 * pages/vod.html:
 *
 *   vod/state.js     shared state, config aliases, DOM refs
 *   vod/library.js   Continue Watching + My List
 *   vod/cards.js     poster card and "see all" tile
 *   vod/rails.js     category rails, section switch
 *   vod/detail.js    title overlay, seasons/episodes, playback
 *   vod/category.js  full-category grid
 *   vod/search.js    library-wide search
 *   vod/nav.js       focus model, sidebar, key dispatcher
 *   vod.js           this file — boot
 *
 * Wrapped in a function purely so the guard clauses below can `return` out of
 * startup without a chain of else branches.
 */
'use strict';

(function boot() {
    /* ── Boot ────────────────────────────────────────────────────────── */
    if (!cfg) { showStatus(I18n.t('common.no_server_detail'), false); return; }
    if (cfg.type === 'm3u') { showStatus(I18n.t('vod.m3u_unsupported'), false); return; }
    if (!cfg.server_url) { showStatus(I18n.t('common.no_server_detail'), false); return; }
    cardIndex = 0; railIndex = 0;
    zone = 'rails';
    _focusRailsAfterRender = true;   // land in the rails once content first renders
    loadType('movie');
}());
