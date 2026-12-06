/* vod/search.js — search across the whole library.
 *
 * The catalogue can be tens of thousands of titles, so fetching, indexing and
 * filtering it on the main thread freezes the app. All of that goes to a Web
 * Worker; where Workers are unusable the fallback is a slim pre-lower-cased
 * index with early-exit filtering. Either way what is held is an index, not the
 * full objects.
 */
'use strict';

/* ── Global search (Web Worker, main-thread fallback) ─────────────────
   The whole movie + series catalog can be tens of thousands of titles, so
   fetching + indexing + filtering it on the main thread freezes the app. We
   offload all of that to a worker; if Workers aren't usable on a given TV we
   fall back to a slim in-memory index with early-exit filtering. Either way
   the data is a pre-lower-cased index, not the full objects.                */
var SEARCH_LIMIT = 40, SEARCH_MIN = 2;
var searchTimer = null, searchReqId = 0;
var searchWorker = null, searchReady = false, searchUseWorker = false;
var searchIndex = null;        // main-thread fallback (VodSearchIndex)

/* The index is ~50 MB on a large panel. Kept while search is in use (and
   while a title opened from it is on screen), dropped after a few minutes
   closed so browsing the rails doesn't carry it; reopening rebuilds it. */
var SEARCH_KEEP_MS = 3 * 60 * 1000, searchDropTimer = null;
function dropSearchIndex() {
    searchDropTimer = null;
    if (!elSearch.hidden) return;
    if (searchWorker) { try { searchWorker.terminate(); } catch (e) {} }
    searchWorker = null; searchUseWorker = false; searchIndex = null; searchReady = false;
}

/* Called by the detail view: no indexing while a title is on screen. */
function pauseSearchIndex(on) {
    var cmd = on ? 'pause' : 'resume';
    if (searchWorker) searchWorker.postMessage({ cmd: cmd });
    else if (searchIndex && searchIndex[cmd]) searchIndex[cmd]();
}

function openSearch() {
    if (searchDropTimer) { clearTimeout(searchDropTimer); searchDropTimer = null; }
    prevZone = zone;
    elSearch.hidden = false;
    elSearchGrid.innerHTML = '';
    elSearchIn.value = '';
    var hint = document.getElementById('vod-search-hint');
    hint.style.display = ''; hint.textContent = I18n.t('vod.search_hint');
    focusZone('search');
    setTimeout(function () { elSearchIn.focus(); }, 30);
    initSearchEngine();
}
function closeSearch() {
    elSearch.hidden = true;
    elSearchIn.blur();
    releaseCards(elSearchGrid);
    elSearchGrid.innerHTML = '';
    focusZone('rails');
    paintRailFocus();
    if (searchDropTimer) clearTimeout(searchDropTimer);
    searchDropTimer = setTimeout(dropSearchIndex, SEARCH_KEEP_MS);
}

function searchUrls() {
    return {
        movieCats:  apiUrl('action=get_vod_categories'),
        seriesCats: apiUrl('action=get_series_categories'),
        movies:     apiUrl('action=get_vod_streams'),
        series:     apiUrl('action=get_series')
    };
}

/* While the index is still being built, re-run the open query now and then so
   results from newly indexed categories show up without typing again. */
var searchRefreshAt = 0;
function onSearchProgress() {
    var now = Date.now();
    /* Not under an open title: rebuilding the grid there is wasted work. */
    if (elSearch.hidden || !elDetail.hidden || now - searchRefreshAt < 1500) return;
    searchRefreshAt = now;
    if (elSearchIn.value.trim().length >= SEARCH_MIN) runSearch();
}

function initSearchEngine() {
    if (searchWorker || searchIndex) return;     // already initialised
    var urls = searchUrls();
    try {
        if (typeof Worker === 'undefined') throw new Error('no worker');
        searchWorker = new Worker('../dist/js/vod-search-worker.js');
        searchUseWorker = true;
        searchWorker.onmessage = function (ev) {
            var d = ev.data || {};
            if (d.cmd === 'ready') { searchReady = true; if (!elSearch.hidden && elDetail.hidden) runSearch(); }
            else if (d.cmd === 'progress') onSearchProgress();
            else if (d.cmd === 'results') {
                if (d.reqId !== searchReqId) return;   // a newer query superseded this
                renderSearchResults(d.items, d.q, d.ready);
            }
        };
        searchWorker.onerror = function () { searchWorker = null; searchUseWorker = false; initFallbackSearch(urls); };
        searchWorker.postMessage({ cmd: 'load', urls: urls });
    } catch (e) {
        initFallbackSearch(urls);
    }
}

/* Same index on the main thread (vod-search-worker.js is also loaded as a
   plain script by vod.html), for TVs where Workers are unusable. */
function initFallbackSearch(urls) {
    if (searchIndex || typeof VodSearchIndex !== 'function') return;
    searchIndex = VodSearchIndex(function (msg) {
        if (msg.cmd === 'ready') { searchReady = true; if (!elSearch.hidden && elDetail.hidden) runSearch(); }
        else if (msg.cmd === 'progress') onSearchProgress();
    });
    searchIndex.load(urls);
}
function mainThreadSearch(q) {
    return searchIndex.search(q, SEARCH_LIMIT);
}

function runSearch() {
    var q = elSearchIn.value.trim();
    var hint = document.getElementById('vod-search-hint');
    if (q.length < SEARCH_MIN) {
        elSearchGrid.innerHTML = '';
        hint.style.display = ''; hint.textContent = I18n.t('vod.search_min', { n: SEARCH_MIN });
        return;
    }
    searchReqId++;
    if (searchUseWorker && searchWorker) {
        searchWorker.postMessage({ cmd: 'search', q: q, limit: SEARCH_LIMIT, reqId: searchReqId });
    } else if (searchIndex) {
        renderSearchResults(mainThreadSearch(q), q.toLowerCase(), searchReady);
    } else {
        hint.style.display = ''; hint.textContent = I18n.t('vod.search_preparing');
    }
}

function renderSearchResults(items, q, ready) {
    var hint = document.getElementById('vod-search-hint');
    releaseCards(elSearchGrid);
    elSearchGrid.innerHTML = '';
    if (!items || !items.length) {
        hint.style.display = '';
        hint.textContent = ready ? I18n.t('vod.search_none', { q: q }) : I18n.t('vod.search_preparing');
        return;
    }
    hint.style.display = 'none';
    var frag = document.createDocumentFragment();
    items.forEach(function (m) { frag.appendChild(makeCard(m, m.__type)); });
    elSearchGrid.appendChild(frag);
    searchFocus = 0;
}

elSearchIn.addEventListener('input', function () {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(runSearch, 300);
});
