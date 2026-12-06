/* vod/detail.js — the title overlay: artwork, plot, My List, and for a series
 * the season picker and episode list. Also owns starting playback.
 *
 * Subtitles are resolved here rather than in the player, because only this side
 * knows the panel payload the episode came from. The whole season travels with
 * a played episode so the player can offer Next episode without calling back.
 */
'use strict';

/* ── Detail overlay ──────────────────────────────────────────────── */
var detailItem = null, detailIsSeries = false, seasonsData = null, activeSeason = null;

/* Remote focus inside the overlay. Three rows, each with its own index:
     actions  — Play / My List
     seasons  — the season tabs (LEFT/RIGHT switches season right away)
     episodes — every episode of the season
   The overlay is scrolled by hand (detailShow) to keep the focused row on
   screen: scrollIntoView({ block }) is Chrome 61+, and on Chromium 38
   (webOS 3) it left the focused episode below the bottom edge. */
var detailRow = 'actions', actionIdx = 0, seasonIdx = 0, epIdx = 0;
var seasonKeys = [], curEps = [];

function setText(id, txt) { var el = document.getElementById(id); if (el) el.textContent = txt || ''; }

/* Title, plot, credits and badges. Run again when get_series_info arrives:
   titles opened from search carry only a name and a cover. */
function fillDetailText(item) {
    setText('vod-detail-title', titleOf(item));
    setText('vod-detail-plot', item.plot || item.description || '');
    setText('vod-detail-cast', item.cast || '');
    setText('vod-detail-director', item.director || '');
    document.getElementById('vod-detail-cast-row').style.display = item.cast ? '' : 'none';
    document.getElementById('vod-detail-director-row').style.display = item.director ? '' : 'none';

    var meta = [];
    if (yearOf(item))   meta.push('<span class="vod-meta-badge">' + escHtml(yearOf(item)) + '</span>');
    if (ratingOf(item)) meta.push('<span class="vod-meta-badge gold">★ ' + ratingOf(item).toFixed(1) + '</span>');
    if (item.genre)     meta.push('<span class="vod-meta-badge">' + escHtml(item.genre) + '</span>');
    if (item.duration)  meta.push('<span class="vod-meta-badge">' + escHtml(item.duration) + '</span>');
    document.getElementById('vod-detail-meta').innerHTML = meta.join('');
}

function openDetail(item) {
    detailItem = item;
    detailIsSeries = item.__type ? (item.__type === 'series') : (activeType === 'series' || !!item.series_id);
    prevZone = zone;

    /* The backdrop is blurred 34px across the whole screen, so the card's own
       w342 thumbnail — already decoded — is all it needs; a full-size poster
       there was a second huge bitmap for something drawn as a smear. */
    var icon = posterOf(item);
    document.getElementById('vod-detail-poster').src = icon ? sizedPoster(icon, 'w500') : BLANK_GIF;
    var bd = document.getElementById('vod-detail-backdrop');
    bd.style.backgroundImage = icon ? 'url("' + sizedPoster(icon, 'w342') + '")' : 'none';

    fillDetailText(item);

    var seasonsBox = document.getElementById('vod-seasons');
    var playBtn = document.getElementById('vod-play-btn');

    updateListBtn();              // My List / In My List label

    elDetail.hidden = false;
    detailRow = 'actions'; actionIdx = 0; seasonKeys = []; curEps = [];
    /* Nothing keeps DOM focus under the overlay (the search box would
       otherwise take the remote's keys). */
    if (document.activeElement && document.activeElement !== document.body && document.activeElement.blur) document.activeElement.blur();
    if (typeof pauseSearchIndex === 'function') pauseSearchIndex(true);
    document.body.classList.add('vod-detail-open');

    if (detailIsSeries) {
        playBtn.style.display = 'none';
        seasonsBox.hidden = false;
        loadSeries(item);
    } else {
        playBtn.style.display = '';
        seasonsBox.hidden = true;
        // resume label
        var prog = loadProgress()['m:' + item.stream_id];
        setText('vod-play-label', (prog && prog.pos > 30) ? I18n.t('vod.resume') : I18n.t('vod.play'));
        lazyFetchVodInfo(item);
    }
    focusZone('detail');
    paintDetailFocus();
}

function detailActions() {
    var a = [], play = document.getElementById('vod-play-btn'), list = document.getElementById('vod-list-btn');
    if (play.style.display !== 'none') a.push(play);
    if (list) a.push(list);
    return a;
}
function seasonTabs() { return Array.prototype.slice.call(document.querySelectorAll('#vod-season-tabs .vod-season-tab')); }

/* Keep `el` on screen: when it is outside the middle of the overlay,
   scroll so it sits at `bias` of the height (0 top, 0.5 middle). */
function detailShow(el, bias) {
    var d = elDetail.getBoundingClientRect(), r = el.getBoundingClientRect();
    var pad = d.height * 0.12;
    if (r.top >= d.top + pad && r.bottom <= d.bottom - pad) return;
    elDetail.scrollTop = Math.max(0, elDetail.scrollTop + (r.top - d.top) - (d.height - r.height) * bias);
}

function renderEpisodes() {
    var html = '';
    for (var i = 0; i < curEps.length; i++) {
        var ep = curEps[i] || {}, num = ep.episode_num != null ? ep.episode_num : '';
        html += '<button class="vod-ep-row" data-idx="' + i + '">' +
            '<span class="vod-ep-num">' + escHtml(num) + '</span>' +
            '<span class="vod-ep-name">' + escHtml(ep.title || I18n.t('vod.episode_n', { n: num })) + '</span>' +
            '<span class="vod-ep-play">' + EP_PLAY_ICON + '</span></button>';
    }
    document.getElementById('vod-episode-list').innerHTML = html;
}

function paintDetailFocus() {
    clearRings();
    var el = null;
    if (detailRow === 'episodes' && curEps.length) {
        el = document.getElementById('vod-episode-list').children[epIdx];
        if (el) detailShow(el, 0.4);
    } else if (detailRow === 'seasons' && seasonKeys.length) {
        el = seasonTabs()[seasonIdx];
        if (el) detailShow(el, 0.3);
    } else {
        detailRow = 'actions';
        var a = detailActions();
        actionIdx = Math.max(0, Math.min(a.length - 1, actionIdx));
        el = a[actionIdx];
        elDetail.scrollTop = 0;
    }
    if (el) el.classList.add('tv-focus-visible');
}

/* Keys while the overlay is open (BACK is handled by nav.js). */
function detailKey(kc) {
    if (detailRow === 'episodes') {
        if (kc === KEY.UP) { if (epIdx > 0) epIdx--; else detailRow = seasonKeys.length ? 'seasons' : 'actions'; }
        else if (kc === KEY.DOWN)  { if (epIdx < curEps.length - 1) epIdx++; }
        else if (kc === KEY.ENTER) { playEpisodeAt(epIdx); return; }
        else return;
    } else if (detailRow === 'seasons') {
        if (kc === KEY.UP) detailRow = 'actions';
        else if (kc === KEY.DOWN || kc === KEY.ENTER) { if (curEps.length) { detailRow = 'episodes'; epIdx = 0; } }
        else if (kc === KEY.LEFT || kc === KEY.RIGHT) {
            var si = seasonIdx + (kc === KEY.RIGHT ? 1 : -1);
            if (si >= 0 && si < seasonKeys.length) { selectSeason(seasonKeys[si]); return; }
        }
        else return;
    } else {
        var a = detailActions();
        /* UP stays put: closing is BACK's job, and an extra UP press used
           to throw the user out of the series. */
        if (kc === KEY.UP) return;
        if (kc === KEY.DOWN) {
            if (seasonKeys.length) detailRow = 'seasons';
            else if (curEps.length) { detailRow = 'episodes'; epIdx = 0; }
        }
        else if (kc === KEY.LEFT)  actionIdx = Math.max(0, actionIdx - 1);
        else if (kc === KEY.RIGHT) actionIdx = Math.min(a.length - 1, actionIdx + 1);
        else if (kc === KEY.ENTER) { if (a[actionIdx]) a[actionIdx].click(); return; }
        else return;
    }
    paintDetailFocus();
}

function playEpisodeAt(i) {
    if (!curEps[i]) return;
    playEpisode(curEps, i, activeSeason, detailItem ? titleOf(detailItem) : '');
}

function updateListBtn() {
    if (!detailItem) return;
    var saved = inWatchlist(detailItem);
    setText('vod-list-label', saved ? I18n.t('vod.in_my_list') : I18n.t('vod.my_list'));
    var icon = document.getElementById('vod-list-icon');
    if (icon) icon.innerHTML = saved
        ? '<path d="M3.5 9.5L7 13l7.5-8" />'          // check
        : '<path d="M9 3v12M3 9h12" />';              // plus
}

/* Closing a title returns you to whatever you opened it from — the rails,
   the search results, or a category grid. Landing back on the rails after
   browsing 200 titles in a category would throw away the user's place. */
function closeDetail() {
    elDetail.hidden = true;
    if (typeof pauseSearchIndex === 'function') pauseSearchIndex(false);
    document.body.classList.remove('vod-detail-open');
    document.getElementById('vod-detail-backdrop').style.backgroundImage = 'none';
    document.getElementById('vod-detail-poster').src = BLANK_GIF;
    detailItem = null; seasonsData = null;
    var back = (prevZone === 'search' || prevZone === 'category') ? prevZone : 'rails';
    focusZone(back);
    if (back === 'search')        paintSearchFocus();
    else if (back === 'category') paintCategoryFocus();
    else                          paintRailFocus();
}

/* Subtitle extraction lives in data/subtitles.js — every panel shape, the
   embedded-vs-downloadable split, and the sidecar probe are all there. */
var EMPTY_SUBS = { files: [], embedded: [], unknown: 0 };

/* Lazy-fetch richer movie info (plot/cast) + subtitles, once per item.
   Returns the in-flight promise so callers that need `_subs` (i.e. Play)
   can wait for it instead of racing it — previously Play read `_subs`
   synchronously and got undefined whenever the user was quicker than the
   request, which was most of the time. */
function lazyFetchVodInfo(item) {
    if (item._infoPromise) return item._infoPromise;
    if (!item.stream_id) return Promise.resolve(item);
    item._infoPromise = fetchJSON(apiUrl('action=get_vod_info&vod_id=' + encodeURIComponent(item.stream_id)))
        .then(function (data) {
            item._subs = Subs.fromVodInfo(data, cfg);
            /* Record the reply HERE, at the request that actually made it. The
               player retries get_vod_info later and records there, but only for
               movies and only when it comes up empty — so for every other route
               (an episode, a title played straight from the detail view, a
               resume from Continue Watching) Diagnostics could show "0
               subtitles" with nothing to say why. This is the one place that
               sees every movie lookup. */
            try {
                Subs.recordDiag(titleOf(item) || item.name || '', item._subs, {
                    source:     'detail · get_vod_info',
                    panelShape: Subs.describePayload(data),
                    panelRaw:   Subs.rawSample(data)
                });
            } catch (e) {}
            var info = (data && (data.info || data.movie_data)) || data || {};
            /* The file type lives in `movie_data`, not `info` — Xtream puts the
               TMDB metadata in `info` and the stream record in `movie_data`.
               Reading it from `info` found nothing whenever `info` existed (on
               almost every panel), so a title that arrived without its
               extension — every search result, every My List entry — played
               as ".mp4" and failed on anything else. */
            var md = (data && data.movie_data) || {};
            item.container_extension = item.container_extension || md.container_extension ||
                                       info.container_extension || '';
            /* Kept for OpenSubtitles: an id matches far more reliably than a
               title string, which breaks on renames and release tags. */
            item._tmdb = info.tmdb_id || info.tmdb || '';
            item._imdb = info.imdb_id || info.imdb || '';
            item._year = yearOf(info) || yearOf(item) || '';
            if (detailItem !== item) return item;
            if (info.plot || info.description) setText('vod-detail-plot', info.plot || info.description);
            if (info.cast)     { setText('vod-detail-cast', info.cast); document.getElementById('vod-detail-cast-row').style.display = ''; }
            if (info.director) { setText('vod-detail-director', info.director); document.getElementById('vod-detail-director-row').style.display = ''; }
            return item;
        }).catch(function () { item._subs = item._subs || EMPTY_SUBS; return item; });
    return item._infoPromise;
}

/* When the panel named no downloadable files, one speculative look for a
   sidecar file next to the stream. Several panels serve `<stream>.srt`
   without ever mentioning it in the API, and it is the last place a real
   file can come from. Guarded inside Subs.probeSidecars so it can never
   pull down a movie by mistake, and raced against playback below so a
   silent panel can't hold up Play. */
function withSidecars(subs, streamUrl) {
    if (subs.files.length || !streamUrl) return Promise.resolve(subs);
    return Subs.probeSidecars(streamUrl).then(function (found) {
        if (!found.length) return subs;
        return { files: found, embedded: subs.embedded, unknown: subs.unknown };
    })['catch'](function () { return subs; });
}

/* Play once subtitles are known, but never let a slow or dead panel block
   playback — whichever of the two fires first wins. `build(subs)` receives
   the full { files, embedded, unknown } result. */
function playWhenSubsReady(item, build, streamUrl) {
    var done = false;
    function go(subs) { if (done) return; done = true; playItem(build(subs || EMPTY_SUBS)); }

    if (item && item._subs) {
        withSidecars(item._subs, streamUrl).then(go);
        setTimeout(function () { go(item._subs); }, 2500);
        return;
    }
    if (!item || !item.stream_id) { go(EMPTY_SUBS); return; }
    lazyFetchVodInfo(item)
        .then(function () { return withSidecars(item._subs || EMPTY_SUBS, streamUrl); })
        .then(go);
    setTimeout(function () { go(item._subs); }, 2500);
}

/* ── Series: seasons + episodes ──────────────────────────────────── */
function loadSeries(item) {
    var tabs = document.getElementById('vod-season-tabs');
    var list = document.getElementById('vod-episode-list');
    tabs.innerHTML = ''; list.innerHTML = '<div class="vod-ep-loading">' + I18n.t('vod.loading_episodes') + '</div>';
    seasonsData = null; seasonKeys = []; curEps = [];
    fetchJSON(apiUrl('action=get_series_info&series_id=' + encodeURIComponent(item.series_id)))
        .then(function (data) {
            /* Same reasoning as the movie lookup: this is the only request that
               sees the series reply, and an episode's subtitles live inside it.
               Recorded before the detailItem guard so a user who has already
               moved on still leaves the evidence behind. The sample is of one
               episode rather than the whole series — a full season's JSON is
               far past what the diagnostics pane can show, and every episode
               carries the same subtitle shape. */
            try {
                var firstEp = null, byS = (data && data.episodes) || {};
                for (var sk in byS) {
                    if (Object.prototype.hasOwnProperty.call(byS, sk) && byS[sk] && byS[sk].length) {
                        firstEp = byS[sk][0]; break;
                    }
                }
                if (firstEp) {
                    Subs.recordDiag(titleOf(item) || '', Subs.fromEpisode(firstEp, cfg), {
                        source:     'detail · get_series_info',
                        panelShape: Subs.describePayload(firstEp),
                        panelRaw:   Subs.rawSample(firstEp)
                    });
                }
            } catch (e) {}
            if (detailItem !== item) return;
            var inf = data && data.info;
            if (inf) {
                var filled = false;
                ['plot', 'cast', 'director', 'genre', 'releaseDate', 'release_date', 'rating', 'rating_5based', 'year'].forEach(function (k) {
                    if ((item[k] === undefined || item[k] === null || item[k] === '') && inf[k] !== undefined && inf[k] !== null && inf[k] !== '') {
                        item[k] = inf[k]; filled = true;
                    }
                });
                if (!item.cover && inf.cover) item.cover = inf.cover;
                if (filled) fillDetailText(item);
            }
            var eps = data && data.episodes;
            if (!eps) { list.innerHTML = '<div class="vod-ep-loading">' + I18n.t('vod.no_episodes') + '</div>'; return; }
            seasonsData = eps;
            var seasons = Object.keys(eps).sort(function (a, b) { return (+a) - (+b); });
            seasonKeys = seasons;
            tabs.innerHTML = '';
            seasons.forEach(function (sn, i) {
                var t = document.createElement('button');
                t.className = 'vod-season-tab' + (i === 0 ? ' active' : '');
                t.textContent = I18n.t('vod.season_short', { n: sn });
                t.dataset.season = sn;
                t.addEventListener('click', function () { selectSeason(sn); });
                tabs.appendChild(t);
            });
            if (seasons.length) selectSeason(seasons[0]);
            else list.innerHTML = '<div class="vod-ep-loading">' + I18n.t('vod.no_episodes') + '</div>';
        }).catch(function () {
            list.innerHTML = '<div class="vod-ep-loading">' + I18n.t('vod.episodes_failed') + '</div>';
        });
}

/* The season's episodes in a form the PLAYER can use, so "Next episode"
   there needs no API call and works even if the panel is slow or down by
   the time an episode ends. Kept slim — this rides in localStorage. */
var PLAYLIST_CAP = 120;

function epSubs(ep) {
    try { return Subs.fromEpisode(ep, cfg) || EMPTY_SUBS; } catch (e) { return EMPTY_SUBS; }
}

function epEntry(ep) {
    var num = ep.episode_num != null ? ep.episode_num : '';
    return {
        id:    ep.id,
        ext:   ep.container_extension || (ep.info && ep.info.container_extension) || 'mp4',
        num:   num,
        title: ep.title || I18n.t('vod.episode_n', { n: num }),
        subs:  epSubs(ep)
    };
}

/* Up to PLAYLIST_CAP episodes around `idx`, for the player's Next episode.
   It used to be the first 120 of the season, and the list showed only those:
   on long seasons (soaps, anime) later episodes were missing, and resuming
   one of them lost its subtitles and Next episode. */
function playlistAround(eps, idx) {
    var start = Math.max(0, Math.min(idx - 5, eps.length - PLAYLIST_CAP));
    var list = eps.slice(start, start + PLAYLIST_CAP).map(epEntry);
    return { list: list, index: idx - start };
}

function selectSeason(sn) {
    activeSeason = sn;
    seasonIdx = Math.max(0, seasonKeys.indexOf(String(sn)));
    seasonTabs().forEach(function (t) {
        t.classList.toggle('active', t.dataset.season === String(sn));
    });
    var eps = (seasonsData && seasonsData[sn]) || [];
    /* Some panels send a season as an object keyed by number. */
    if (!Array.isArray(eps)) {
        eps = Object.keys(eps).sort(function (a, b) { return (+a) - (+b); }).map(function (k) { return eps[k]; });
    }
    curEps = eps; epIdx = 0;
    if (curEps.length) renderEpisodes();
    else {
        document.getElementById('vod-episode-list').innerHTML = '<div class="vod-ep-loading">' + I18n.t('vod.no_episodes') + '</div>';
        if (detailRow === 'episodes') detailRow = 'seasons';
    }
    paintDetailFocus();
}
var EP_PLAY_ICON = '<svg class="ico ico-fill" viewBox="0 0 24 24" aria-hidden="true"><path d="M7 4.5l12.5 7.5L7 19.5z"/></svg>';

/* Start one episode of a season. The episodes around it travel with it so
   the player can move to the next one on its own. */
function playEpisode(eps, idx, season, seriesName) {
    if (!eps[idx]) return;
    var pl = playlistAround(eps, idx);
    var item = pl.list[pl.index];
    var meta = {
        type: 'episode', id: item.id, ext: item.ext,
        name: (seriesName ? seriesName + ' · ' : '') + item.title,
        icon: posterOf(detailItem || {}),
        series_id: detailItem && detailItem.series_id,
        season: season, episode: item.num,
        subs: item.subs,
        series_name: seriesName,
        playlist: pl.list, playlist_index: pl.index,
        search_name: seriesName,
        tmdb_id: (detailItem && detailItem._tmdb) || '',
        imdb_id: (detailItem && detailItem._imdb) || ''
    };
    /* Same sidecar look as movies, raced against a 2s cap so a silent panel
       never delays starting the episode. */
    if (item.subs.files.length) { playItem(meta); return; }
    var started = false;
    function go(subs) { if (started) return; started = true; meta.subs = subs; playItem(meta); }
    withSidecars(item.subs, buildEpisodeUrl(item.id, item.ext)).then(go);
    setTimeout(function () { go(item.subs); }, 2000);
}

/* ── Playback navigation ─────────────────────────────────────────── */
/* `meta.subs` is a { files, embedded, unknown } result from data/subtitles.js.
   Both halves cross to the player: the files become <track>s, and the
   embedded list is what lets the player say "your provider lists 2 tracks
   inside this video" instead of "no subtitles found". */
/* One navigation per page load, enforced here rather than at each call site.

   Every path into playItem already guards itself, but each guard is local: if
   the play path is entered TWICE — which a TV remote makes easy, since OK
   commonly fires both a click and a keydown — there are two independent guards
   and playItem runs twice, milliseconds apart.

   The second call cannot win the navigation; the browser has already committed
   to the first href. But its localStorage write DOES land, replacing the
   metadata the in-flight navigation is about to read. The player then finds a
   token that doesn't match its url and correctly discards the whole handover —
   losing subtitles, resume position and the Next-episode button together, for
   what the user experienced as a single button press.

   Observed in the wild as two tokens minted 9ms apart, the stored one later
   than the one in the url. */
var _navigating = false;

function playItem(meta) {
    if (_navigating) return;
    _navigating = true;
    try { startPlayback(meta); }
    catch (e) { _navigating = false; throw e; }
}

function startPlayback(meta) {
    var url = meta.type === 'episode' ? buildEpisodeUrl(meta.id, meta.ext) : buildMovieUrl(meta.id, meta.ext);
    var key = (meta.type === 'episode' ? 'e:' : 'm:') + meta.id;
    var subs = meta.subs || EMPTY_SUBS;

    Subs.recordDiag(meta.name || '', subs, { source: meta.type });

    /* Pairs this metadata with the navigation below, so the player can accept it
       without having to compare url strings that took different routes. */
    var token = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

    var payload = {
        url: url, token: token,
        key: key, type: meta.type, id: meta.id, ext: meta.ext,
        name: meta.name || '', icon: meta.icon || '',
        series_id: meta.series_id || '', season: meta.season || '', episode: meta.episode || '',
        resume: meta.resume || 0,
        subs: subs.files || [],
        subs_embedded: subs.embedded || [],
        subs_unknown: subs.unknown || 0,
        /* The rest of the season, so the player can offer Next episode without
           going back to the panel. Optional — the player refetches it from
           series_id if it isn't here. */
        series_name: meta.series_name || '',
        playlist: meta.playlist || null,
        playlist_index: (typeof meta.playlist_index === 'number') ? meta.playlist_index : -1,
        /* Search hints for OpenSubtitles in the player. `search_name` is the
           title to look up — for an episode that's the SERIES name, not
           "Series · Episode", which matches nothing. */
        search_name: meta.search_name || meta.name || '',
        year: meta.year || '', tmdb_id: meta.tmdb_id || '', imdb_id: meta.imdb_id || ''
    };

    Store.setRaw('iptv_play_url', url);
    Store.setRaw('iptv_play_title', meta.name || '');

    /* This write MUST land. The player reads it to know what it is playing, and
       discards it wholesale if the url inside doesn't match the one it was
       given — so a rejected write doesn't degrade one feature, it silently
       costs subtitles, resume position AND the next-episode button, while
       leaving the previous title's metadata in place to be rejected.

       The playlist is by far the largest part and the only optional one, so a
       quota failure drops it and retries rather than losing everything. */
    if (!Store.set('iptv_play_meta', payload)) {
        payload.playlist = null;
        payload.playlist_index = -1;
        Store.set('iptv_play_meta', payload);
    }

    window.location.href = '../pages/player.html?t=' + encodeURIComponent(token) +
                           '&url=' + encodeURIComponent(url) +
                           '&title=' + encodeURIComponent(meta.name || '');
}

function playCurrentMovie() {
    if (!detailItem) return;
    var item = detailItem;
    /* The file type is part of the stream URL, so a title that arrived without
       one (from an older index, or a My List entry) waits for the panel to say
       what it is rather than guessing ".mp4" — the subtitle race below would
       otherwise start playback after 2.5s with the guess. The lookup settles
       either way, so this can't hang. */
    if (!item.container_extension && item.stream_id) {
        lazyFetchVodInfo(item).then(function () {
            if (detailItem === item) startMovie(item);
        });
        return;
    }
    startMovie(item);
}

function startMovie(item) {
    var prog = loadProgress()['m:' + item.stream_id];
    var ext  = item.container_extension || 'mp4';
    playWhenSubsReady(item, function (subs) {
        return {
            type: 'movie', id: item.stream_id, ext: item.container_extension || 'mp4',
            name: titleOf(item), icon: posterOf(item),
            resume: (prog && prog.pos > 30) ? prog.pos : 0,
            subs: subs,
            search_name: titleOf(item),
            year: item._year || yearOf(item) || '',
            tmdb_id: item._tmdb || '', imdb_id: item._imdb || ''
        };
    }, buildMovieUrl(item.stream_id, ext));
}

/* Continue Watching stores no subtitle list (it predates one), so re-resolve
   it for movies rather than resuming without subtitles. Episodes would need
   the whole series payload again — not worth the wait, so they resume with
   only a sidecar look. */
function resumePlay(entry) {
    var isEpisode = entry.type === 'episode';
    /* For a movie, the panel's own answer about the file type wins over the
       one saved with the progress: titles played from search before that was
       fixed were saved as ".mp4" whatever they really were, and resuming them
       failed the same way. */
    var lookup = { stream_id: entry.id };
    var build = function (subs, extra) {
        var m = {
            type: isEpisode ? 'episode' : 'movie',
            id: entry.id, ext: (!isEpisode && lookup.container_extension) || entry.ext,
            name: entry.name, icon: entry.icon,
            series_id: entry.series_id, season: entry.season, episode: entry.episode,
            resume: entry.pos || 0,
            subs: subs
        };
        if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) m[k] = extra[k];
        return m;
    };

    if (isEpisode) {
        resumeEpisode(entry, build);
        return;
    }
    lazyFetchVodInfo(lookup).then(function () {
        playWhenSubsReady(lookup, build, buildMovieUrl(entry.id, lookup.container_extension || entry.ext));
    });
}

/* Resuming an episode has to rebuild the season alongside it. Continue Watching
   stores one episode, not the series — so without this, picking up a show from
   the home rails gave no Next episode button, which is precisely where someone
   binge-watching would expect one. One request to get_series_info is enough,
   and it is raced against a cap so a slow panel delays nothing: worst case you
   resume without the button, exactly as before. */
function resumeEpisode(entry, build) {
    var epUrl = buildEpisodeUrl(entry.id, entry.ext);
    var started = false;
    function go(subs, extra) {
        if (started) return;
        started = true;
        playItem(build(subs || EMPTY_SUBS, extra));
    }

    if (!entry.series_id) {
        withSidecars(EMPTY_SUBS, epUrl).then(function (s) { go(s); });
        setTimeout(function () { go(EMPTY_SUBS); }, 2000);
        return;
    }

    fetchJSON(apiUrl('action=get_series_info&series_id=' + encodeURIComponent(entry.series_id)))
        .then(function (data) {
            var eps = (data && data.episodes) || {};
            /* The stored season is the reliable key, but panels are inconsistent
               about its type, so fall back to hunting for the episode id. */
            var season = String(entry.season);
            var list = eps[season] || eps[Number(season)] || null;
            if (!list) {
                for (var k in eps) {
                    if (!Object.prototype.hasOwnProperty.call(eps, k)) continue;
                    for (var i = 0; i < eps[k].length; i++) {
                        if (String(eps[k][i].id) === String(entry.id)) { list = eps[k]; season = k; break; }
                    }
                    if (list) break;
                }
            }
            if (!list) { go(EMPTY_SUBS); return; }

            var idx = -1;
            for (var j = 0; j < list.length; j++) {
                if (String(list[j].id) === String(entry.id)) { idx = j; break; }
            }
            if (idx < 0) { go(EMPTY_SUBS); return; }
            var pl = playlistAround(list, idx);

            var seriesName = (entry.name || '').split(' · ')[0] || '';
            go(pl.list[pl.index].subs, {
                series_name: seriesName,
                playlist: pl.list,
                playlist_index: pl.index,
                search_name: seriesName,
                season: season
            });
        })
        .catch(function () { go(EMPTY_SUBS); });

    /* Never let the series lookup hold up playback. */
    setTimeout(function () { go(EMPTY_SUBS); }, 2500);
}

document.getElementById('vod-play-btn').addEventListener('click', playCurrentMovie);
/* Pointer: one listener for the rows, which are rebuilt as the list moves. */
document.getElementById('vod-episode-list').addEventListener('click', function (e) {
    var n = e.target;
    while (n && n !== this && !(n.classList && n.classList.contains('vod-ep-row'))) n = n.parentNode;
    if (!n || n === this) return;
    epIdx = +n.getAttribute('data-idx'); detailRow = 'episodes';
    playEpisodeAt(epIdx);
});
document.getElementById('vod-list-btn').addEventListener('click', function () {
    if (!detailItem) return;
    toggleWatchlist(detailItem);
    updateListBtn();
});
