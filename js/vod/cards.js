/* vod/cards.js — the poster card, and the "see all" tile that ends a truncated
 * rail.
 *
 * Posters load lazily (IntersectionObserver, or a scroll check where there is
 * none) and are dropped again when far off screen; a rail that scrolls out of
 * view has its cards destroyed entirely (see rails.js), so a library of 20 000
 * posters never becomes 20 000 decoded images in memory.
 */
'use strict';

/* ── Poster size ─────────────────────────────────────────────────────
   Most panels hand out TMDB artwork at full size (/original/ or
   w600_and_h900_bestv2): a 2000×3000 poster is ~24 MB once decoded, for a
   card drawn ~260 px wide. A few rails of those is how webOS ran out of
   memory and restarted the app. TMDB serves any size from the same path, so
   ask for the one actually drawn. Other hosts are left alone: there is no
   portable way to ask them for less. */
var TMDB_SIZE_RE = /(\/\/image\.tmdb\.org\/t\/p\/)[^\/]+\//i;
function sizedPoster(url, size) {
    return url ? String(url).replace(TMDB_SIZE_RE, '$1' + (size || 'w342') + '/') : '';
}

/* ── Lazy posters ────────────────────────────────────────────────────
   A card keeps its poster URL in data-img and only gets an <img> while it is
   near the screen. Cards far away are "dehydrated" (the <img> is dropped), so
   a long grid never holds more than a few screens of decoded posters.

   IntersectionObserver does the watching where it exists. webOS 3 and 4
   (Chromium 38/53) have none, and the old fallback set every src at once —
   a 2 000-title category decoded 2 000 posters in one go. There, a debounced
   check on scroll does the same job. `.lazy` marks a poster still waiting. */
var BLANK_GIF = 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==';

var imgObserver = ('IntersectionObserver' in window)
    ? new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
            if (!en.isIntersecting) return;
            imgObserver.unobserve(en.target);
            hydratePoster(en.target);
        });
    }, { rootMargin: '300px' })
    : null;

function posterImg(poster) {
    var c = poster.firstChild;
    return (c && c.tagName === 'IMG') ? c : null;
}

function hydratePoster(poster) {
    var src = poster.getAttribute('data-img');
    poster.classList.remove('lazy');
    if (!src || poster.classList.contains('no-img') || posterImg(poster)) return;
    var img = document.createElement('img');
    img.alt = '';
    img.onerror = function () {
        img.onerror = null;
        if (img.parentNode) img.parentNode.removeChild(img);
        poster.classList.add('no-img');
    };
    img.src = src;
    poster.insertBefore(img, poster.firstChild);    // the progress bar stays on top
}

/* Drop a poster's decoded image. Pointing the <img> at a 1×1 gif first lets
   the engine release the big bitmap now rather than whenever the detached
   element happens to be collected — on a TV that difference matters. */
function blankImg(img) {
    img.onerror = null;
    try { img.src = BLANK_GIF; } catch (e) {}
}
function dehydratePoster(poster) {
    var img = posterImg(poster);
    if (!img) return;
    blankImg(img);
    poster.removeChild(img);
    poster.classList.add('lazy');
    if (imgObserver) imgObserver.observe(poster);
}

function lazyPoster(poster, src) {
    poster.setAttribute('data-img', src);
    poster.classList.add('lazy');
    if (imgObserver) imgObserver.observe(poster);
    else scheduleLazyCheck();
}

/* Before a container's cards are thrown away: stop observing them and let
   go of their bitmaps. */
function releaseCards(root) {
    if (!root) return;
    var posters = root.querySelectorAll('.vod-card-poster[data-img]');
    for (var i = 0; i < posters.length; i++) {
        if (imgObserver) imgObserver.unobserve(posters[i]);
        var img = posterImg(posters[i]);
        if (img) blankImg(img);
    }
}

/* The fallback watcher (no IntersectionObserver). Loads posters within half
   a screen of the viewport and drops any more than two screens above or
   below it. Hidden overlays measure 0×0 and are skipped. */
var _lazyTimer = null;
function scheduleLazyCheck(delay) {
    if (imgObserver || _lazyTimer) return;
    _lazyTimer = setTimeout(function () { _lazyTimer = null; checkLazyPosters(); },
                            delay == null ? 50 : delay);
}
function checkLazyPosters() {
    var vw = window.innerWidth, vh = window.innerHeight;
    var posters = document.querySelectorAll('.vod-card-poster[data-img]');
    for (var i = 0; i < posters.length; i++) {
        var p = posters[i];
        var r = p.getBoundingClientRect();
        if (!r.width && !r.height) continue;
        var pending = p.classList.contains('lazy');
        if (pending) {
            if (r.bottom > -vh * 0.5 && r.top < vh * 1.5 && r.right > -vw * 0.5 && r.left < vw * 1.5) hydratePoster(p);
        } else if (r.bottom < -vh * 2 || r.top > vh * 3) {
            dehydratePoster(p);
        }
    }
}
if (!imgObserver) {
    /* Scroll does not bubble, but it does pass through a capturing listener
       on the document — one listener covers the rails, every rail track, the
       category grid and the search results. */
    document.addEventListener('scroll', function () { scheduleLazyCheck(120); }, true);
    window.addEventListener('resize', function () { scheduleLazyCheck(120); });
}

/* ── Card factory ────────────────────────────────────────────────── */
/* backdrop_path is an ARRAY of URLs on most panels' series entries; used as
   an image source directly it became "url1,url2" and never loaded. */
function posterOf(m) {
    var p = m.stream_icon || m.cover || m.cover_big || m.icon || m.backdrop_path || '';
    if (Array.isArray(p)) p = p[0] || '';
    return String(p);
}
function titleOf(m)  { return m.name || m.title || I18n.t('vod.untitled'); }
function yearOf(m)   { return String(m.year || m.releaseDate || m.releasedate || '').slice(0, 4); }
function ratingOf(m) { return parseFloat(m.rating || m.rating_5based || 0) || 0; }

function makeCard(item, kind) {
    var card = document.createElement('div');
    card.className = 'vod-card';
    card.tabIndex = -1;

    var poster = document.createElement('div');
    poster.className = 'vod-card-poster';
    /* The letter is only drawn under .no-img, so it is safe to set up front —
       a poster that fails to load later needs nothing else. */
    poster.setAttribute('data-letter', titleOf(item).charAt(0));
    var icon = posterOf(item);
    if (icon) lazyPoster(poster, sizedPoster(icon, 'w342'));
    else      poster.classList.add('no-img');

    // progress bar for continue-watching cards
    if (kind === 'progress' && item.dur) {
        var pb = document.createElement('div'); pb.className = 'vod-card-progress';
        var pf = document.createElement('div'); pf.className = 'vod-card-progress-fill';
        pf.style.width = Math.max(2, Math.min(100, (item.pos / item.dur) * 100)) + '%';
        pb.appendChild(pf); poster.appendChild(pb);
    }
    card.appendChild(poster);

    var label = document.createElement('div');
    label.className = 'vod-card-label';
    label.textContent = titleOf(item);
    card.appendChild(label);

    card.addEventListener('click', function () {
        if (kind === 'progress') resumePlay(item);
        else openDetail(item);
    });
    return card;
}

/* The tile that ends a truncated rail. Deliberately card-shaped and in the
   card flow rather than a link in the heading: the D-pad is already walking
   right along the row, so the way out of the row should be the next thing
   to the right — not something that needs a different key to reach. */
function makeMoreCard(title, type, catId, total) {
    var card = document.createElement('div');
    card.className = 'vod-card vod-card-more';
    card.tabIndex = -1;

    var poster = document.createElement('div');
    poster.className = 'vod-card-poster vod-more-poster';
    poster.appendChild(Dom.el('div.vod-more-dots', { text: '•••' }));
    poster.appendChild(Dom.el('div.vod-more-count', { text: I18n.t('vod.all_n', { n: total }) }));
    card.appendChild(poster);

    var label = document.createElement('div');
    label.className = 'vod-card-label';
    label.textContent = I18n.t('vod.see_all');
    card.appendChild(label);

    card.addEventListener('click', function () { openCategory(title, type, catId); });
    return card;
}

