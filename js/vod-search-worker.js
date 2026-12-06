/* vod-search-worker.js — VOD search index, built off the main thread.
 *
 * Runs in a Web Worker. It builds a slim lower-cased index of every movie and
 * series once, then answers query messages, so filtering tens of thousands of
 * titles never blocks the UI thread.
 *
 * The index is built one category at a time. Fetching the whole catalogue in
 * one go (get_vod_streams + get_series without a category) meant tens of MB of
 * JSON parsed at once: on a large panel the page went from ~70 MB to ~340 MB,
 * and webOS 3 TVs restarted the app "to free memory" as soon as search opened.
 * Per category, each response is small and is dropped before the next one, and
 * search already answers from the part indexed so far.
 *
 * The same file is also loaded as a plain script by pages/vod.html, for TVs
 * where Workers are unusable: there it only defines window.VodSearchIndex.
 *
 * Plain ES5 (no fetch/Array.from/includes) so it runs in the worker scope on
 * every webOS version without the page's polyfills.                           */
(function (root) {
    'use strict';

    var PARALLEL = 2;    // category requests in flight

    /* responseType 'json' (Chrome 31+) has the browser parse the bytes
       directly. Through responseText, every answer first became one JS string
       of up to a few MB; strings that size live in V8's large-object space and
       are only freed by a full GC, so a few hundred of them piled up to over
       100 MB before the collector ran. */
    function xhrJSON(url, cb) {
        try {
            var x = new XMLHttpRequest();
            x.open('GET', url, true);
            try { x.responseType = 'json'; } catch (e) {}
            x.onload = function () {
                var data = null, err = null;
                if (x.status >= 200 && x.status < 300) {
                    try {
                        data = x.responseType === 'json' ? x.response : JSON.parse(x.responseText);
                        if (data === null) err = new Error('bad JSON');
                    } catch (e) { err = e; }
                } else { err = new Error('HTTP ' + x.status); }
                x = null;          // let the response go before indexing
                cb(err, data);
            };
            x.onerror = function () { cb(new Error('network')); };
            x.send();
        } catch (e) { cb(e); }
    }

    /* urls: { movieCats, seriesCats, movies, series } — the last two are the
       list actions without a category; "&category_id=N" is appended to them.
       emit(msg) receives { cmd: 'progress' | 'ready', ... }.                 */
    function createIndex(emit) {
        /* A title listed in several categories is indexed once per listing;
           search() drops the repeats. A "seen" map to skip them here held one
           key per title while the index was built: more memory, at the peak. */
        var index = [];      // [{ id, type, name, lc, icon, ext }]
        var ready = false, started = false;
        /* Paused while a title is open, so the TV's CPU goes to that screen
           and to starting playback rather than to indexing. */
        var paused = false, resumeWalk = null;

        function addAll(arr, type) {
            if (!arr || !arr.length) return;
            for (var i = 0; i < arr.length; i++) {
                var m = arr[i];
                var id = type === 'series' ? m.series_id : m.stream_id;
                if (id === undefined || id === null) continue;
                var nm = String(m.name || m.title || '');
                index.push({
                    id: id, type: type, name: nm, lc: nm.toLowerCase(),
                    icon: m.stream_icon || m.cover || m.cover_big || m.icon || '',
                    /* The file type is part of a movie's stream URL. A result
                       without it played as ".mp4" whatever the file really was. */
                    ext: m.container_extension || ''
                });
            }
        }

        /* Some panels ignore category_id and always send the whole list. Then
           the first answer already is the full catalogue for that type, and
           asking again per category would multiply the very load we avoid. */
        function ignoresFilter(arr, catId) {
            if (!arr || !arr.length) return false;
            var n = Math.min(arr.length, 20);
            for (var i = 0; i < n; i++) {
                var c = arr[i] && arr[i].category_id;
                if (c !== undefined && c !== null && String(c) !== String(catId)) return true;
            }
            return false;
        }

        function finish() {
            ready = true;
            emit({ cmd: 'ready', count: index.length });
        }

        /* Old behaviour, only when the category lists can't be read. */
        function loadWhole(urls) {
            var pending = 2;
            function done() { if (--pending === 0) finish(); }
            xhrJSON(urls.movies, function (err, data) { if (!err) addAll(data, 'movie');  data = null; done(); });
            xhrJSON(urls.series, function (err, data) { if (!err) addAll(data, 'series'); data = null; done(); });
        }

        function load(urls) {
            if (started) { if (ready) emit({ cmd: 'ready', count: index.length }); return; }
            started = true;
            var cats = { movie: null, series: null }, pending = 2;
            function got() {
                if (--pending) return;
                if (!(cats.movie && cats.movie.length) && !(cats.series && cats.series.length)) { loadWhole(urls); return; }
                walk(urls, cats);
            }
            xhrJSON(urls.movieCats,  function (err, d) { cats.movie  = !err && d && d.length ? d : null; got(); });
            xhrJSON(urls.seriesCats, function (err, d) { cats.series = !err && d && d.length ? d : null; got(); });
        }

        function walk(urls, cats) {
            /* Alternate movie and series categories, so early searches find both. */
            var queue = [], m = cats.movie || [], s = cats.series || [];
            for (var i = 0; i < Math.max(m.length, s.length); i++) {
                if (i < m.length) queue.push({ type: 'movie',  id: m[i].category_id });
                if (i < s.length) queue.push({ type: 'series', id: s[i].category_id });
            }
            var total = queue.length, done = 0, active = 0, whole = {};
            function next() {
                if (paused) { resumeWalk = next; return; }
                while (active < PARALLEL && queue.length) {
                    var job = queue.shift();
                    if (whole[job.type] || job.id === undefined || job.id === null) { done++; continue; }
                    active++;
                    run(job);
                }
                if (!active && !queue.length) finish();
            }
            function run(job) {
                var base = job.type === 'series' ? urls.series : urls.movies;
                xhrJSON(base + '&category_id=' + encodeURIComponent(job.id), function (err, data) {
                    if (!err && !whole[job.type]) {
                        if (ignoresFilter(data, job.id)) whole[job.type] = true;
                        addAll(data, job.type);
                    }
                    data = null;
                    active--; done++;
                    emit({ cmd: 'progress', done: done, total: total, count: index.length });
                    next();
                });
            }
            next();
        }

        /* Best matches first: titles that start with the query, then titles
           with a word that starts with it, then any other match. Within each
           group series and movies alternate: in plain index order a big movie
           category filled every slot and series never showed up. Each bucket
           stops at `lim`, so a short query doesn't collect the whole library. */
        function search(q, limit) {
            q = (q || '').toLowerCase();
            var lim = limit || 40, got = {};
            var b = [[[], []], [[], []], [[], []]];     // rank → [series, movies]
            for (var i = 0; i < index.length; i++) {
                var it = index[i], at = it.lc.indexOf(q);
                if (at === -1) continue;
                var rank = at === 0 ? 0 : (it.lc.indexOf(' ' + q) !== -1 ? 1 : 2);
                var bucket = b[rank][it.type === 'series' ? 0 : 1];
                if (bucket.length >= lim) continue;
                var key = it.type.charAt(0) + it.id;
                if (got[key]) continue;
                got[key] = true;
                bucket.push(it);
            }
            var out = [];
            for (var r = 0; r < 3 && out.length < lim; r++) {
                var se = b[r][0], mo = b[r][1], n = Math.max(se.length, mo.length);
                for (var j = 0; j < n && out.length < lim; j++) {
                    if (j < se.length) out.push(se[j]);
                    if (j < mo.length && out.length < lim) out.push(mo[j]);
                }
            }
            return out.map(function (it) {
                return it.type === 'series'
                    ? { series_id: it.id, name: it.name, cover: it.icon, __type: 'series' }
                    : { stream_id: it.id, name: it.name, stream_icon: it.icon, container_extension: it.ext, __type: 'movie' };
            });
        }

        function pause() { paused = true; }
        function resume() {
            paused = false;
            var r = resumeWalk; resumeWalk = null;
            if (r) r();
        }

        return {
            pause: pause,
            resume: resume,
            load: load,
            search: search,
            isReady: function () { return ready; }
        };
    }

    if (typeof document === 'undefined' && typeof self !== 'undefined' && typeof importScripts === 'function') {
        /* Worker scope. */
        var idx = createIndex(function (msg) { self.postMessage(msg); });
        self.onmessage = function (e) {
            var d = e.data || {};
            if (d.cmd === 'load') idx.load(d.urls);
            else if (d.cmd === 'pause') idx.pause();
            else if (d.cmd === 'resume') idx.resume();
            else if (d.cmd === 'search') {
                self.postMessage({ cmd: 'results', reqId: d.reqId, q: (d.q || '').toLowerCase(),
                                   items: idx.search(d.q, d.limit), ready: idx.isReady() });
            }
        };
    } else {
        root.VodSearchIndex = createIndex;
    }
}(typeof self !== 'undefined' ? self : window));
