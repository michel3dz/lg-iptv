/* player-vod.js — the VOD and catch-up player (pages/player.html).
 *
 * One file on purpose, and small on purpose: this page used to pull in the
 * Live TV engine, an ASS renderer, two online subtitle services, a sidecar
 * probe, intro learning and a dozen settings steppers, and on a webOS 3 TV
 * every one of them was work competing with the video. What is left is what a
 * film or an episode needs:
 *
 *   • play     native <video> first (the TV's hardware decoder: HEVC, HDR,
 *              Dolby), hls.js on the panel's .m3u8 copy if native fails.
 *              RED switches by hand. A stream that drops after it was
 *              playing is reconnected at the same position.
 *   • resume   start where Continue Watching left off; save progress.
 *   • next     Next episode button, and an 8s countdown when one ends.
 *   • tracks   audio and subtitle menus (panel SRT/VTT/ASS files plus the
 *              tracks inside the stream); the last choice is remembered.
 *   • GREEN    a short diagnostic, since a TV has no console.
 *
 * ES5 style; Babel targets Chrome 38. */
(function () {
    'use strict';

    var KEY = {
        LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 461, ESC: 27,
        PLAY: 415, PAUSE: 19, PLAYPAUSE: 463, STOP: 413, FF: 417, RW: 412,
        RED: 403, GREEN: 404
    };
    var START_TIMEOUT = 15000;    // no moving picture by then → next engine
    var AUTONEXT_SEC  = 8;
    var SAVE_EVERY    = 10000;
    var PROGRESS_MAX  = 80;       // Continue Watching keeps the newest of these
    var MAX_RECONNECTS = 3;

    function $(id) { return document.getElementById(id); }
    var video = $('player'), osd = $('osd'), msgEl = $('player-msg');
    var pill = $('skip-pill'), note = $('player-note');

    /* ── What to play ─────────────────────────────────────────────────────────
       The VOD page and catch-up write the details to localStorage and put a
       one-shot token in the address. The stored entry is only trusted when the
       token (or, for entries without one, the url) matches, so a leftover from
       the previous play can never be mistaken for this one. */
    function param(name) {
        var m = location.search.match(new RegExp('[?&]' + name + '=([^&]*)'));
        if (!m) return '';
        try { return decodeURIComponent(m[1].replace(/\+/g, ' ')); } catch (e) { return m[1]; }
    }
    var url   = param('url')   || Store.getRaw('iptv_play_url', '');
    var title = param('title') || Store.getRaw('iptv_play_title', '');
    var token = param('t');
    var meta  = Store.get('iptv_play_meta', null);
    if (meta && ((token && meta.token) ? meta.token !== token : meta.url !== url)) meta = null;
    meta = meta || {};

    $('player-title').textContent = title || meta.name || '';

    /* ══ Playback ══════════════════════════════════════════════════════════ */

    /* Each url is tried native first, then as HLS when the panel can serve it
       that way (Xtream answers the same item as .m3u8). Catch-up hands over
       several timeshift urls; they are tried in order. Settings → Player =
       HLS.js moves the HLS attempts to the front. */
    function buildAttempts(urls) {
        var list = [];
        urls.forEach(function (u) {
            if (!u) return;
            list.push({ kind: 'native', url: u });
            var hlsUrl = /\.m3u8(\?|$)/i.test(u) ? u
                : u.replace(/\.(mkv|mp4|m4v|avi|mov|mpe?g|wmv|flv|webm|ts)(\?[^#]*)?$/i, '.m3u8$2');
            if (hlsUrl !== u || /\.m3u8(\?|$)/i.test(u)) list.push({ kind: 'hls', url: hlsUrl });
        });
        if (Store.getRaw('iptv_default_player', '') === 'hls') {
            list = list.filter(function (a) { return a.kind === 'hls'; })
                .concat(list.filter(function (a) { return a.kind !== 'hls'; }));
        }
        return list;
    }

    var attempts = buildAttempts(meta.urls && meta.urls.length ? meta.urls : [url]);
    var cur = -1;              // index into attempts
    var gen = 0;               // bumped per attempt; stale callbacks compare it
    var hls = null;
    var startTimer = null;
    var playing = false;       // this attempt has shown a moving picture
    var resumeAt = meta.resume > 0 ? meta.resume : 0;
    var lastPos = 0;           // last position seen while playing
    var reconnects = 0, reconnectedAt = 0;
    var tried = [];            // what happened, for GREEN

    function engineName(i) {
        if (i === undefined) i = cur;
        var a = attempts[i];
        if (!a) return '-';
        var n = a.kind === 'hls' ? 'HLS.js' : 'Native';
        return attempts.length > 2 ? n + ' ' + (i + 1) : n;     // catch-up: several urls
    }

    function stopEngine() {
        gen++;
        clearTimeout(startTimer);
        if (hls) { try { hls.destroy(); } catch (e) {} hls = null; }
        try { video.pause(); } catch (e) {}
        video.removeAttribute('src');
        try { video.load(); } catch (e) {}
    }

    function start(i) {
        stopEngine();
        cur = i;
        playing = false;
        audioRestored = false;
        var a = attempts[cur];
        if (!a) { showError(); return; }
        var g = gen;
        showMsg(I18n.t('common.loading'));
        startTimer = setTimeout(function () {
            if (g === gen) fail('no picture after ' + (START_TIMEOUT / 1000) + 's', true);
        }, START_TIMEOUT);
        if (a.kind === 'hls') startHls(a.url, g);
        else { video.src = a.url; video.load(); playVideo(); }
    }

    /* `notStarted` failures (timeout, unplayable) move to the next engine. An
       error after the picture was moving is a dropped connection, not a bad
       engine: the same one is restarted where it stopped. */
    function fail(reason, notStarted) {
        clearTimeout(startTimer);
        if (!notStarted && playing && reconnects < MAX_RECONNECTS) {
            reconnects++;
            reconnectedAt = lastPos;
            tried.push(engineName() + ': ' + reason + ' at ' + Math.round(lastPos) + 's, reconnecting');
            resumeAt = lastPos;
            showMsg(I18n.t('player.reconnecting'));
            var g = gen;
            setTimeout(function () { if (g === gen) start(cur); }, 1000);
            return;
        }
        tried.push(engineName() + ': ' + reason);
        if (playing) resumeAt = lastPos;
        start(cur + 1);
    }

    /* play() returns nothing before Chromium 50 (webOS 3), and on newer TVs an
       autoplay refusal is fixed by starting muted and unmuting on the next
       key press. */
    function playVideo() {
        var p;
        try { p = video.play(); } catch (e) { return; }
        if (!p || typeof p.then !== 'function') return;
        p.then(null, function (err) {
            if (!err || err.name !== 'NotAllowedError' || video.muted) return;
            video.muted = true;
            playVideo();
            flash(I18n.t('player.press_ok_sound'));
            window.addEventListener('keydown', function unmute() {
                window.removeEventListener('keydown', unmute, true);
                video.muted = false;
            }, true);
        });
    }

    function onPlaying() {
        if (playing) return;
        playing = true;
        clearTimeout(startTimer);
        hideMsg();
    }

    function seekToResume() {
        if (!(resumeAt > 0) || !isFinite(video.duration) || video.duration <= 0) return;
        if (resumeAt < video.duration - 5) { try { video.currentTime = resumeAt; } catch (e) {} }
        resumeAt = 0;
    }

    /* hls.js is ~400 KB and only needed when native fails, so it loads then. */
    function loadHlsJs(done) {
        if (typeof Hls !== 'undefined') { done(); return; }
        var s = document.createElement('script');
        s.src = '../assets/hls.min.js';
        s.onload = s.onerror = function () { done(); };
        document.head.appendChild(s);
    }

    function startHls(src, g) {
        loadHlsJs(function () {
            if (g !== gen) return;
            if (typeof Hls === 'undefined' || !Hls.isSupported()) { fail('HLS.js not supported', true); return; }
            /* The buffer: 30s ahead normally, up to 60s when the network is
               ahead of playback, capped at 60 MB so a TV with little memory
               isn't pushed over. */
            var h = hls = new Hls({
                enableWorker: false,
                maxBufferLength: 30, maxMaxBufferLength: 60, maxBufferSize: 60 * 1000 * 1000,
                manifestLoadingTimeOut: 10000, manifestLoadingMaxRetry: 1,
                levelLoadingMaxRetry: 2, fragLoadingMaxRetry: 4
            });
            h.on(Hls.Events.MANIFEST_PARSED, function () { if (h === hls) playVideo(); });
            h.on(Hls.Events.AUDIO_TRACKS_UPDATED, function () { if (h === hls) restoreTracks(); });
            h.on(Hls.Events.ERROR, function (e, d) {
                if (h === hls && d && d.fatal) fail('HLS ' + (d.details || d.type), !playing);
            });
            h.loadSource(src);
            h.attachMedia(video);
        });
    }

    function cycleEngine() {
        if (attempts.length < 2) return;
        resumeAt = video.currentTime > 0 ? video.currentTime : lastPos;
        tried.push('RED: ' + engineName() + ' → ' + engineName((cur + 1) % attempts.length));
        reconnects = 0;
        start((cur + 1) % attempts.length);
        flash(I18n.t('player.engine', { name: engineName() }));
    }

    video.addEventListener('playing', onPlaying);
    video.addEventListener('loadedmetadata', seekToResume);
    video.addEventListener('durationchange', seekToResume);
    video.addEventListener('loadeddata', function () { if (video.paused && !userPaused) playVideo(); });
    video.addEventListener('error', function () {
        if (!video.error || !video.getAttribute('src')) return;   // our own reset, not a failure
        if (hls) return;                                          // hls.js reports its own errors
        var codes = { 1: 'aborted', 2: 'network error', 3: 'decode error', 4: 'format not supported' };
        fail(codes[video.error.code] || 'error ' + video.error.code, !playing);
    });
    video.addEventListener('timeupdate', function () {
        var t = video.currentTime;
        if (!playing && !video.paused && t > 0.3) onPlaying();
        if (playing && t > 0) lastPos = t;
        /* A minute of clean playback since the last reconnect earns the
           allowance back: three drops in a row is a dead stream, three in an
           evening is a flaky connection. */
        if (reconnects && t > reconnectedAt + 60) reconnects = 0;
        if (osdVisible()) updateBar();
        maybeSave();
    });

    /* ══ Messages ══════════════════════════════════════════════════════════ */

    function showMsg(text) { msgEl.textContent = text; msgEl.style.display = 'flex'; }
    function hideMsg() { msgEl.style.display = 'none'; }
    function showError() {
        msgEl.innerHTML = '<div class="pm-title"></div><div class="pm-detail"></div>';
        msgEl.firstChild.textContent = I18n.t('player.vod_cant_play');
        msgEl.lastChild.textContent = attempts.length > 1 ? I18n.t('player.err_try_red') : '';
        msgEl.style.display = 'flex';
    }
    var flashTimer = null;
    function flash(text) {
        note.textContent = text;
        note.className = 'note-visible';
        clearTimeout(flashTimer);
        flashTimer = setTimeout(function () { note.className = ''; }, 3000);
    }

    /* ══ Progress (Continue Watching) ══════════════════════════════════════ */

    var lastSave = 0;
    function maybeSave() {
        var now = Date.now();
        if (now - lastSave > SAVE_EVERY) { lastSave = now; saveProgress(false); }
    }
    function saveProgress(finished) {
        if (!meta.key) return;
        var dur = video.duration, pos = video.currentTime;
        if (!isFinite(dur) || dur <= 0) return;
        var all = Store.get('vod_progress', {}) || {};
        if (finished || pos / dur > 0.95) {
            delete all[meta.key];
        } else if (pos > 30) {
            all[meta.key] = {
                key: meta.key, type: meta.type, id: meta.id, ext: meta.ext,
                name: meta.name, icon: meta.icon,
                series_id: meta.series_id, season: meta.season, episode: meta.episode,
                pos: pos, dur: dur, ts: Date.now()
            };
            var keys = Object.keys(all);
            if (keys.length > PROGRESS_MAX) {
                keys.sort(function (a, b) { return ((all[a] && all[a].ts) || 0) - ((all[b] && all[b].ts) || 0); });
                for (var i = 0; i < keys.length - PROGRESS_MAX; i++) delete all[keys[i]];
            }
        } else {
            return;
        }
        Store.set('vod_progress', all);
    }
    window.addEventListener('pagehide', function () { saveProgress(false); });

    /* ══ Next episode ══════════════════════════════════════════════════════ */

    var playlist = (meta.playlist && meta.playlist.length) ? meta.playlist : null;
    var plIndex  = playlist && typeof meta.playlist_index === 'number' ? meta.playlist_index : -1;
    var navigating = false;
    var autoNextAt = 0, autoNextTimer = null;

    function nextEpisode() { return (playlist && plIndex >= 0 && playlist[plIndex + 1]) || null; }

    function syncNextButton() {
        $('ctrl-next').style.display = nextEpisode() ? '' : 'none';
    }

    /* Opened without the season (Continue Watching, or a handover that had to
       drop it for space): fetch it, so Next episode still works. */
    function fetchSeason() {
        var cfg = Config.resolve();
        if (!cfg || cfg.type === 'm3u' || !cfg.server_url) return;
        Net.json(Config.apiUrl(cfg, 'action=get_series_info&series_id=' + encodeURIComponent(meta.series_id)),
                 { timeout: 12000 }).then(function (data) {
            var seasons = (data && data.episodes) || {};
            for (var k in seasons) {
                var list = seasons[k];
                if (!Object.prototype.hasOwnProperty.call(seasons, k) || !list || !list.length) continue;
                for (var i = 0; i < list.length; i++) {
                    if (String(list[i].id) !== String(meta.id)) continue;
                    playlist = list.map(function (ep) {
                        var num = ep.episode_num != null ? ep.episode_num : '';
                        return {
                            id: ep.id, num: num,
                            ext: ep.container_extension || (ep.info && ep.info.container_extension) || 'mp4',
                            title: ep.title || I18n.t('vod.episode_n', { n: num }),
                            subs: Subs.fromEpisode(ep, cfg)
                        };
                    });
                    plIndex = i;
                    syncNextButton();
                    return;
                }
            }
        })['catch'](function () {});
    }

    /* The next episode is a fresh page load with its own handover, so it
       starts exactly like the first one did. replace(), so BACK leaves the
       player instead of walking back through every episode watched. */
    function playNext() {
        var e = nextEpisode();
        var cfg = Config.resolve();
        if (!e || !cfg || navigating) return;
        navigating = true;
        var nextUrl = Config.episodeUrl(cfg, e.id, e.ext);
        var name = (meta.series_name ? meta.series_name + ' · ' : '') + e.title;
        var t = Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
        var next = {
            url: nextUrl, token: t, key: 'e:' + e.id, type: 'episode', id: e.id, ext: e.ext,
            name: name, icon: meta.icon || '',
            series_id: meta.series_id || '', season: meta.season || '', episode: e.num,
            resume: 0, subs: (e.subs && e.subs.files) || [],
            series_name: meta.series_name || '',
            playlist: playlist, playlist_index: plIndex + 1
        };
        Store.setRaw('iptv_play_url', nextUrl);
        Store.setRaw('iptv_play_title', name);
        if (!Store.set('iptv_play_meta', next)) {          // the playlist is the expendable part
            next.playlist = null; next.playlist_index = -1;
            Store.set('iptv_play_meta', next);
        }
        location.replace('player.html?t=' + encodeURIComponent(t) +
                         '&url=' + encodeURIComponent(nextUrl) + '&title=' + encodeURIComponent(name));
    }

    function tickAutoNext() {
        var left = Math.max(0, Math.ceil((autoNextAt - Date.now()) / 1000));
        pill.textContent = I18n.t('player.next_in', { n: left });
        if (left <= 0) { cancelAutoNext(); playNext(); }
    }
    function cancelAutoNext() {
        autoNextAt = 0;
        clearInterval(autoNextTimer);
        pill.className = '';
    }
    video.addEventListener('ended', function () {
        saveProgress(true);
        showOsd();
        if (!nextEpisode()) return;
        autoNextAt = Date.now() + AUTONEXT_SEC * 1000;
        pill.className = 'pill-visible';
        tickAutoNext();
        clearInterval(autoNextTimer);
        autoNextTimer = setInterval(tickAutoNext, 1000);
    });

    /* ══ Audio and subtitles ═══════════════════════════════════════════════ */

    var SUB_PREF = 'vod_subs_pref', AUDIO_PREF = 'vod_audio_pref';
    var audioRestored = false;

    function langName(code) { return (code && Subs.langName(code)) || ''; }
    function trackLabel(label, lang, i) {
        return label || langName(lang) || I18n.t('audio.track_n', { n: i + 1 });
    }

    /* Bytes → text. Subtitle files are UTF-8 or, very often for Portuguese and
       Spanish, Latin-1; reading the second as the first turns every accent
       into garbage. Decode as UTF-8 and fall back to Latin-1 if it isn't. */
    function decodeText(buf) {
        var bytes = new Uint8Array(buf), s = '';
        for (var i = 0; i < bytes.length; i += 8192) {
            s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
        }
        try { s = decodeURIComponent(escape(s)); } catch (e) {}
        return s.replace(/^﻿/, '');
    }

    /* ASS/SSA keeps its text in "Dialogue:" lines; styling and positioning are
       dropped and the words shown as plain subtitles, which is what matters. */
    function assToVtt(text) {
        var fields = null, inEvents = false, out = ['WEBVTT', ''];
        function time(t) {
            var m = /(\d+):(\d{2}):(\d{2})[.,](\d{1,3})/.exec(t);
            if (!m) return null;
            var ms = m[4].length === 2 ? m[4] + '0' : (m[4] + '00').slice(0, 3);
            return (m[1].length < 2 ? '0' : '') + m[1] + ':' + m[2] + ':' + m[3] + '.' + ms;
        }
        text.split(/\r?\n/).forEach(function (line) {
            if (/^\s*\[/.test(line)) { inEvents = /^\s*\[events\]/i.test(line); return; }
            if (!inEvents) return;
            var f = /^Format:\s*(.*)$/i.exec(line);
            if (f) { fields = f[1].split(',').map(function (x) { return x.trim().toLowerCase(); }); return; }
            var d = /^Dialogue:\s*(.*)$/i.exec(line);
            if (!d || !fields) return;
            var parts = d[1].split(','), n = fields.length;
            var row = parts.slice(0, n - 1).concat(parts.slice(n - 1).join(','));
            var raw = row[fields.indexOf('text')] || '';
            if (/\{[^}]*\\p[1-9]/.test(raw)) return;                 // vector drawing, not text
            var body = raw.replace(/\{[^}]*\}/g, '').replace(/\\N/gi, '\n').replace(/\\h/g, ' ')
                          .replace(/&/g, '&amp;').replace(/</g, '&lt;').trim();
            var s = time(row[fields.indexOf('start')] || ''), e = time(row[fields.indexOf('end')] || '');
            if (body && s && e) out.push(s + ' --> ' + e, body, '');
        });
        return out.length > 2 ? out.join('\n') : '';
    }

    function toVtt(text) {
        return /\[Script Info\]|^Dialogue:/im.test(text) ? assToVtt(text) : Subs.toVtt(text);
    }

    /* Files the panel listed become <track>s. They are children of the
       <video>, so they survive switching engines. */
    function addSubFiles(files) {
        (files || []).forEach(function (f) {
            if (!f || !f.url) return;
            Net.request(f.url, { timeout: 15000, responseType: 'arraybuffer' })
                .then(function (r) { return r.arrayBuffer(); })
                .then(function (buf) {
                    var vtt = toVtt(decodeText(buf));
                    if (!vtt) return;
                    var el = document.createElement('track');
                    el.kind = 'subtitles';
                    el.label = f.label || langName(f.lang) || I18n.t('player.menu_subs');
                    if (f.lang) el.srclang = f.lang;
                    el.src = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
                    video.appendChild(el);
                })['catch'](function () {});
        });
    }

    function audioTracks() {
        var out = [], i;
        if (hls && hls.audioTracks && hls.audioTracks.length > 1) {
            for (i = 0; i < hls.audioTracks.length; i++) {
                var h = hls.audioTracks[i];
                out.push({ lang: h.lang || '', label: trackLabel(h.name, h.lang, i), on: hls.audioTrack === i, i: i, hls: true });
            }
        } else if (video.audioTracks && video.audioTracks.length > 1) {
            for (i = 0; i < video.audioTracks.length; i++) {
                var a = video.audioTracks[i];
                out.push({ lang: a.language || '', label: trackLabel(a.label, a.language, i), on: !!a.enabled, i: i });
            }
        }
        return out;
    }
    function setAudio(t) {
        if (t.hls) { try { hls.audioTrack = t.i; } catch (e) {} return; }
        for (var i = 0; i < video.audioTracks.length; i++) video.audioTracks[i].enabled = (i === t.i);
    }

    function subTracks() {
        var out = [], tt = video.textTracks || [];
        for (var i = 0; i < tt.length; i++) {
            if (tt[i].kind === 'metadata' || tt[i].kind === 'chapters') continue;
            out.push({ track: tt[i], label: trackLabel(tt[i].label, tt[i].language, out.length), on: tt[i].mode === 'showing' });
        }
        return out;
    }
    function setSub(t) {
        var tt = video.textTracks || [];
        for (var i = 0; i < tt.length; i++) if (tt[i] !== (t && t.track)) tt[i].mode = 'disabled';
        if (t) t.track.mode = 'showing';
    }

    /* The last language picked is applied to every title that has it, and
       nothing is guessed when it isn't there. */
    function restoreTracks() {
        var wantSub = Store.getRaw(SUB_PREF, '').toLowerCase();
        if (wantSub && wantSub !== 'off') {
            var subs = subTracks();
            if (!subs.some(function (s) { return s.on; })) {
                for (var i = 0; i < subs.length; i++) {
                    if (subs[i].label.toLowerCase() === wantSub ||
                        (subs[i].track.language || '').toLowerCase() === wantSub) { setSub(subs[i]); break; }
                }
            }
        }
        var wantAudio = Store.getRaw(AUDIO_PREF, '').toLowerCase();
        if (wantAudio && !audioRestored) {
            var auds = audioTracks();
            if (auds.length) audioRestored = true;
            for (var j = 0; j < auds.length; j++) {
                if (auds[j].lang.toLowerCase() === wantAudio || auds[j].label.toLowerCase() === wantAudio) {
                    if (!auds[j].on) setAudio(auds[j]);
                    break;
                }
            }
        }
    }
    if (video.textTracks && video.textTracks.addEventListener) {
        video.textTracks.addEventListener('addtrack', function () { setTimeout(restoreTracks, 0); });
    }
    video.addEventListener('loadedmetadata', function () { setTimeout(restoreTracks, 300); });

    /* Size, style and colour come from Settings → Subtitles. */
    video.className = 'subs-' + (Store.getRaw('vod_subs_size', '') || 'md') +
                      ' cue-' + (Store.getRaw('vod_sub_style', '') || 'shadow') +
                      ' cue-' + (Store.getRaw('vod_sub_colour', '') || 'white');

    /* ══ Track menu ════════════════════════════════════════════════════════ */

    var menu = $('subs-menu'), menuList = $('subs-menu-list'), menuTitle = $('subs-menu-title');
    var menuItems = [], menuIdx = 0;

    function menuOpen() { return !menu.hidden; }

    function openMenu(titleText, items, emptyText) {
        menuItems = items;
        menuTitle.textContent = titleText;
        menuList.innerHTML = '';
        if (!items.length) {
            var n = document.createElement('div');
            n.className = 'subs-note';
            n.textContent = emptyText;
            menuList.appendChild(n);
        }
        menuIdx = 0;
        items.forEach(function (it, i) {
            var b = document.createElement('button');
            b.className = 'subs-opt' + (it.on ? ' current' : '');
            b.textContent = it.label;
            b.addEventListener('click', function () { menuIdx = i; pickMenu(); });
            menuList.appendChild(b);
            if (it.on) menuIdx = i;
        });
        menu.hidden = false;
        paintMenu();
        showOsd();
    }
    function paintMenu() {
        var nodes = menuList.querySelectorAll('.subs-opt');
        for (var i = 0; i < nodes.length; i++) nodes[i].classList.toggle('tv-focus-visible', i === menuIdx);
        var el = nodes[menuIdx];
        if (el) {                                                // keep the focused row in view
            if (el.offsetTop < menuList.scrollTop) menuList.scrollTop = el.offsetTop;
            else if (el.offsetTop + el.offsetHeight > menuList.scrollTop + menuList.clientHeight) {
                menuList.scrollTop = el.offsetTop + el.offsetHeight - menuList.clientHeight;
            }
        }
    }
    function pickMenu() {
        var it = menuItems[menuIdx];
        if (it) it.pick();
        closeMenu();
    }
    function closeMenu() { menu.hidden = true; showOsd(); }

    function openAudioMenu() {
        openMenu(I18n.t('player.menu_audio'), audioTracks().map(function (t) {
            return { label: t.label, on: t.on, pick: function () {
                setAudio(t);
                Store.setRaw(AUDIO_PREF, t.lang || t.label);
            } };
        }), I18n.t('player.no_alt_audio'));
    }
    function openSubsMenu() {
        var subs = subTracks();
        var items = [{ label: I18n.t('subs.off'), on: !subs.some(function (s) { return s.on; }), pick: function () {
            setSub(null);
            Store.setRaw(SUB_PREF, 'off');
        } }];
        subs.forEach(function (s) {
            items.push({ label: s.label, on: s.on, pick: function () {
                setSub(s);
                Store.setRaw(SUB_PREF, s.label);
            } });
        });
        openMenu(I18n.t('player.menu_subs'), items, '');
    }

    /* ══ OSD ═══════════════════════════════════════════════════════════════ */

    var osdTimer = null, userPaused = false;
    var fill = $('osd-seek-fill'), buf = $('osd-seek-buf'), curEl = $('osd-time-cur'), durEl = $('osd-time-dur');

    function osdVisible() { return !osd.classList.contains('osd-hidden'); }
    function showOsd() {
        osd.classList.remove('osd-hidden');
        updateBar();
        updatePlayIcon();
        clearTimeout(osdTimer);
        osdTimer = setTimeout(function () {
            if (!video.paused && !menuOpen()) osd.classList.add('osd-hidden');
        }, 4000);
    }

    function fmt(t) {
        if (!isFinite(t) || t < 0) t = 0;
        var s = Math.floor(t % 60), m = Math.floor(t / 60) % 60, h = Math.floor(t / 3600);
        return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
    }
    /* Only runs while the bar is on screen: redrawing a hidden OSD four times
       a second was paint work on the TV for nothing. */
    function updateBar() {
        var d = video.duration;
        if (!isFinite(d) || d <= 0) return;
        fill.style.width = (video.currentTime / d * 100) + '%';
        curEl.textContent = fmt(video.currentTime);
        durEl.textContent = fmt(d);
        var b = video.buffered;
        if (b && b.length) buf.style.width = (b.end(b.length - 1) / d * 100) + '%';
    }
    function updatePlayIcon() {
        $('icon-play').style.display  = video.paused ? '' : 'none';
        $('icon-pause').style.display = video.paused ? 'none' : '';
    }
    video.addEventListener('play',  updatePlayIcon);
    video.addEventListener('pause', updatePlayIcon);

    function togglePlay() {
        if (video.paused) { userPaused = false; playVideo(); }
        else { userPaused = true; video.pause(); }
    }
    function seek(delta) {
        if (!isFinite(video.duration)) return;
        video.currentTime = Math.max(0, Math.min(video.duration - 1, video.currentTime + delta));
        updateBar();
    }
    function goBack() {
        saveProgress(false);
        stopEngine();
        if (history.length > 1) history.back();
        else location.href = 'vod.html';
    }

    /* The control row, left to right; hidden buttons (Next on a film) are
       skipped. The back button sits above it. */
    var controls = [
        ['ctrl-rewind',  function () { seek(-10); }],
        ['ctrl-play',    togglePlay],
        ['ctrl-forward', function () { seek(30); }],
        ['ctrl-next',    function () { cancelAutoNext(); playNext(); }],
        ['ctrl-audio',   openAudioMenu],
        ['ctrl-subs',    openSubsMenu]
    ].map(function (c) { return { el: $(c[0]), run: c[1] }; });
    var backCtl = { el: $('player-back-btn'), run: goBack };
    var focused = controls[1];

    function paintFocus() {
        backCtl.el.classList.toggle('tv-focus-visible', focused === backCtl);
        controls.forEach(function (c) { c.el.classList.toggle('tv-focus-visible', c === focused); });
    }
    function moveFocus(dir) {
        var i = controls.indexOf(focused);
        if (i < 0) return;
        do { i += dir; } while (controls[i] && controls[i].el.style.display === 'none');
        if (controls[i]) { focused = controls[i]; paintFocus(); }
    }
    controls.concat(backCtl).forEach(function (c) {
        c.el.addEventListener('click', function () { focused = c; paintFocus(); c.run(); showOsd(); });
    });

    /* ══ Diagnostics (GREEN) ═══════════════════════════════════════════════ */

    var diagEl = null, diagTimer = null;
    function toggleDiag() {
        if (diagEl) {
            clearInterval(diagTimer);
            diagEl.parentNode.removeChild(diagEl);
            diagEl = null;
            return;
        }
        diagEl = document.createElement('div');
        diagEl.id = 'player-diag';
        document.body.appendChild(diagEl);
        diagTimer = setInterval(drawDiag, 1000);
        drawDiag();
    }
    function drawDiag() {
        var b = video.buffered, ahead = 0;
        for (var i = 0; b && i < b.length; i++) {
            if (b.start(i) <= video.currentTime && b.end(i) >= video.currentTime) ahead = b.end(i) - video.currentTime;
        }
        var a = attempts[cur];
        diagEl.textContent = [
            'engine : ' + engineName() + '  (' + (cur + 1) + '/' + attempts.length + ')',
            'source : ' + (a ? a.url.replace(/^.*\//, '').replace(/\?.*$/, '') : '-'),
            'res    : ' + (video.videoWidth || 0) + 'x' + (video.videoHeight || 0),
            'time   : ' + fmt(video.currentTime) + ' / ' + fmt(video.duration) + '   buffer ahead ' + ahead.toFixed(1) + 's',
            'state  : ready ' + video.readyState + '  network ' + video.networkState + '  paused ' + video.paused,
            'tracks : audio ' + audioTracks().length + '  subs ' + subTracks().length,
            'next   : ' + (nextEpisode() ? nextEpisode().title : '-'),
            'tried  : ' + (tried.length ? tried.join(' | ') : '-'),
            '',
            'RED switch player · GREEN close'
        ].join('\n');
    }

    /* ══ Remote ════════════════════════════════════════════════════════════ */

    window.addEventListener('keydown', function (e) {
        var kc = (typeof Dom !== 'undefined') ? Dom.keyCode(e) : (e.keyCode || e.which);

        if (kc === KEY.RED)   { e.preventDefault(); cycleEngine(); return; }
        if (kc === KEY.GREEN) { e.preventDefault(); toggleDiag(); return; }

        if (menuOpen()) {
            e.preventDefault();
            if (kc === KEY.UP && menuIdx > 0) { menuIdx--; paintMenu(); }
            else if (kc === KEY.DOWN && menuIdx < menuItems.length - 1) { menuIdx++; paintMenu(); }
            else if (kc === KEY.ENTER) pickMenu();
            else if (kc === KEY.BACK || kc === KEY.ESC || kc === KEY.LEFT) closeMenu();
            return;
        }

        /* During the countdown OK starts the next episode now; anything else
           cancels it. */
        if (autoNextAt) {
            if (kc === KEY.ENTER) { e.preventDefault(); cancelAutoNext(); playNext(); return; }
            cancelAutoNext();
        }

        switch (kc) {
            case KEY.BACK: case KEY.ESC: case KEY.STOP:
                e.preventDefault(); goBack(); return;
            case KEY.PLAY: case KEY.PAUSE: case KEY.PLAYPAUSE:
                e.preventDefault(); togglePlay(); showOsd(); return;
            case KEY.FF: e.preventDefault(); seek(30);  showOsd(); return;
            case KEY.RW: e.preventDefault(); seek(-10); showOsd(); return;
        }

        if ([KEY.LEFT, KEY.RIGHT, KEY.UP, KEY.DOWN, KEY.ENTER].indexOf(kc) < 0) return;
        e.preventDefault();
        if (!osdVisible()) { showOsd(); paintFocus(); return; }   // first press only wakes the OSD
        showOsd();
        if (kc === KEY.LEFT) moveFocus(-1);
        else if (kc === KEY.RIGHT) moveFocus(1);
        else if (kc === KEY.UP) { focused = backCtl; paintFocus(); }
        else if (kc === KEY.DOWN) { focused = controls[1]; paintFocus(); }
        else focused.run();
    }, true);

    /* ══ Start ═════════════════════════════════════════════════════════════ */

    syncNextButton();
    paintFocus();
    showOsd();
    if (!attempts.length) { showMsg(I18n.t('player.nothing')); return; }
    start(0);
    addSubFiles(meta.subs);
    if (!playlist && meta.type === 'episode' && meta.series_id) fetchSeason();
}());
