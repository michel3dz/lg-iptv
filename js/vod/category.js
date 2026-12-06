/* vod/category.js — every title in one category, as a grid.
 *
 * Reached from the "···" tile that ends a truncated rail. Reads the same cache
 * the rail filled, so opening it is instant and costs no extra request.
 */
'use strict';

/* ── Category browser ─────────────────────────────────────────────────
   Everything in one category, as a grid. Reached from the "···" tile that
   ends a truncated rail.

   It reads from the same cache the rail filled, so opening it is instant
   and costs no extra request — the full list was already fetched to decide
   the rail needed truncating in the first place. */
var catItems = [], catFocus = 0, catReturn = 'rails';

function openCategory(title, type, catId) {
    var ck = 'vod_content_' + Config.scope(cfg) + '_' + type + '_' + catId;
    var cached = cacheGet(ck);
    catReturn = zone;

    elCategory.hidden = false;
    document.getElementById('vod-category-title').textContent = title || I18n.t('vod.category');
    focusZone('category');

    if (cached && cached.length) { renderCategory(cached, type); return; }

    /* Cache miss (expired between painting the rail and opening it) —
       refetch rather than showing an empty grid. */
    elCategoryGrid.innerHTML = '<div class="vod-cat-loading">' + I18n.t('common.loading') + '</div>';
    var action = type === 'series' ? 'get_series' : 'get_vod_streams';
    fetchCachedList(ck, apiUrl('action=' + action + '&category_id=' + encodeURIComponent(catId)))
        .then(function (data) {
            if (elCategory.hidden) return;                  // user left already
            renderCategory(Array.isArray(data) ? data : [], type);
        })
        .catch(function () {
            elCategoryGrid.innerHTML = '<div class="vod-cat-loading">' + I18n.t('vod.category_failed') + '</div>';
        });
}

/* The grid is built a page at a time as the focus nears its end, not all at
   once. A category can hold thousands of titles; building them all up front
   made thousands of cards — and, on webOS 3, started thousands of poster
   downloads and decodes in the same instant, which is enough on its own for
   the TV to kill the app for memory. */
var CAT_PAGE = 48;
var catType = 'movie', catRendered = 0;

function appendCategoryPage() {
    var end = Math.min(catItems.length, catRendered + CAT_PAGE);
    if (end <= catRendered) return false;
    var frag = document.createDocumentFragment();
    for (var i = catRendered; i < end; i++) frag.appendChild(makeCard(catItems[i], catType));
    elCategoryGrid.appendChild(frag);
    catRendered = end;
    return true;
}
/* Make sure card `idx` exists (and so the rows the D-pad is about to reach). */
function ensureCategoryRendered(idx) {
    while (catRendered <= idx && appendCategoryPage()) {}
}

/* Posters more than a few rows from the focus give their bitmap back; the
   lazy loader brings them back if the focus returns. */
var CAT_KEEP_ROWS = 6;
function trimCategoryPosters(cards, cols) {
    var keep = cols * CAT_KEEP_ROWS;
    for (var i = 0; i < cards.length; i++) {
        if (Math.abs(i - catFocus) > keep) {
            var p = cards[i].firstChild;
            if (p && p.getAttribute && p.getAttribute('data-img')) dehydratePoster(p);
        }
    }
}

/* The magic-remote pointer scrolls without moving the focus; build the next
   page when it nears the bottom too. */
elCategory.addEventListener('scroll', function () {
    if (elCategory.hidden || catRendered >= catItems.length) return;
    if (elCategory.scrollTop + elCategory.clientHeight > elCategory.scrollHeight - 900) appendCategoryPage();
});

function renderCategory(items, type) {
    releaseCards(elCategoryGrid);
    catItems = items;
    catType = type;
    catRendered = 0;
    elCategoryGrid.innerHTML = '';
    document.getElementById('vod-category-count').textContent =
        items.length + (items.length === 1 ? ' title' : ' titles');

    appendCategoryPage();
    catFocus = 0;
    paintCategoryFocus();
}

function closeCategory() {
    elCategory.hidden = true;
    releaseCards(elCategoryGrid);
    elCategoryGrid.innerHTML = '';
    catItems = []; catRendered = 0;
    focusZone(catReturn === 'category' ? 'rails' : catReturn);
    if (zone === 'rails') paintRailFocus(); else paintSidebarFocus();
}

function categoryCards() { return Array.prototype.slice.call(elCategoryGrid.querySelectorAll('.vod-card')); }

/* Column count is measured from the rendered grid rather than assumed, so
   the same code works at every interface scale — the grid is responsive and
   a hardcoded column count would send the D-pad to the wrong row.

   Measured with offsetTop, NOT getBoundingClientRect(): the focused card is
   scaled up by its focus style, which moves its client rect a dozen pixels
   off its neighbours' and made the very first comparison fail — so this
   always returned 1 and every DOWN press moved a single card sideways
   instead of a row down. offsetTop is layout position and ignores
   transforms. */
function gridCols(cards) {
    if (cards.length < 2) return 1;
    var top = cards[0].offsetTop, n = 0;
    for (var i = 0; i < cards.length; i++) {
        if (cards[i].offsetTop !== top) break;
        n++;
    }
    return n || 1;
}

function categoryCols() { return gridCols(categoryCards()); }

function paintCategoryFocus() {
    clearRings();
    var cards = categoryCards();
    if (!cards.length) { document.getElementById('vod-category-back').classList.add('tv-focus-visible'); return; }
    catFocus = Math.max(0, Math.min(cards.length - 1, catFocus));
    cards[catFocus].classList.add('tv-focus-visible');
    cards[catFocus].scrollIntoView({ block: 'nearest' });
    trimCategoryPosters(cards, gridCols(cards));
}

function categoryKey(kc) {
    var cols = categoryCols();
    /* Keep a few rows built ahead of the focus before moving it, so DOWN and
       RIGHT never stop at the end of what happens to be rendered. */
    if (kc === KEY.DOWN || kc === KEY.RIGHT) ensureCategoryRendered(Math.max(0, catFocus) + cols * 4);
    var cards = categoryCards();
    if (kc === KEY.BACK) { closeCategory(); return; }
    if (kc === KEY.UP) {
        /* Off the top row lands on Back, which is the only other control up
           there — so UP always goes somewhere rather than dead-ending. */
        if (catFocus < cols) {
            clearRings();
            document.getElementById('vod-category-back').classList.add('tv-focus-visible');
            catFocus = -1;
        } else { catFocus -= cols; paintCategoryFocus(); }
    } else if (kc === KEY.DOWN) {
        if (catFocus < 0) { catFocus = 0; paintCategoryFocus(); }
        else { catFocus = Math.min(cards.length - 1, catFocus + cols); paintCategoryFocus(); }
    } else if (kc === KEY.LEFT) {
        if (catFocus > 0 && catFocus % cols !== 0) { catFocus--; paintCategoryFocus(); }
    } else if (kc === KEY.RIGHT) {
        if (catFocus >= 0 && catFocus < cards.length - 1) { catFocus++; paintCategoryFocus(); }
    } else if (kc === KEY.ENTER) {
        if (catFocus < 0) { closeCategory(); return; }   // Back is focused
        if (cards[catFocus]) cards[catFocus].click();
    }
}
