/* player/engine.js — IPTVPlayer: plays one stream, the way Settings says.
 *
 * Deliberately ONE class in ONE file. Its methods share a great deal of private
 * state -- the generation/token pair that invalidates superseded starts, the
 * live hls.js instance, the retry count -- and splitting them across files
 * would hide that coupling behind prototype patching rather than reduce it.
 * What genuinely separates out already has: codec naming (player/codecs.js),
 * the playback settings (core/playback.js, core/config.js), subtitle parsing
 * and language names (data/subtitles.js), HTTP (core/net.js).
 *
 * Which engine plays a stream is decided BEFORE it starts and never changes:
 *   • movies and series: the original file, on the TV's decoder (native);
 *   • live channels and catch-up: the player chosen in Settings → Player —
 *     the TV's decoder, or hls.js when the stream is HLS (hls.js plays nothing
 *     else, so a non-HLS stream is always the TV's).
 * There is no "try the next engine": a stream that does not start within its
 * deadline, or fails before it has played, shows an error that says where to
 * change the player. A stream that HAS played and then drops (a network
 * hiccup, a frozen live picture) is reconnected — same engine, same URL — up
 * to RETRY_DELAYS_MS.length times, waiting longer each time, and VOD carries
 * on from where it was. Nothing here ever writes a setting.
 *
 * Remote: GREEN = diagnostics, YELLOW = lowest quality.
 */

/* ── Timing ───────────────────────────────────────────────────────────────────
   START_TIMEOUT_MS  how long a stream may take from play() to a moving picture
                     before it is reported as not playing. A movie or episode
                     gets longer: an Xtream server can take a while to open a
                     big MKV, while a live channel that has not started in 15s
                     is not going to.
   RETRY_DELAYS_MS   the waits before each reconnect after a stream that was
                     playing drops; once used up, the error is shown.
   RETRY_RESET_MS    playing cleanly for this long gives the retries back, so a
                     film that drops once an hour is not out of retries by its
                     fourth drop.
   LIVE_STALL_MS     how long a live picture may stand still before it counts
                     as frozen rather than rebuffering. A live HLS playlist
                     only lists the last ~30s of the channel; when its refresh
                     stops working the stream plays out what it had and stops,
                     with no error event — this is what notices. */
var START_TIMEOUT_MS = { live: 15000, catchup: 15000, vod: 30000 };
var RETRY_DELAYS_MS  = [1000, 3000, 8000];
var RETRY_RESET_MS   = 60000;
var LIVE_STALL_MS    = 8000;
var PLAYBACK_LOG_KEY = "iptv_playback_log";

/* An HLS stream, judged by the path (a query string may carry anything). */
function _isHlsUrl(url) {
    return /\.m3u8$/i.test(String(url || "").split("#")[0].split("?")[0]);
}

/* Freezes and recoveries, newest first, for Settings → Diagnostics. The GREEN
   overlay shows the current stream's history, but only while it is open — this
   is what lets a "it froze earlier" report be checked after the fact. */
function _logPlaybackEvent(text) {
    if (typeof Store === "undefined") return;
    var log = Store.get(PLAYBACK_LOG_KEY, []);
    if (!Array.isArray(log)) log = [];
    log.unshift({ ts: Date.now(), text: text });
    Store.set(PLAYBACK_LOG_KEY, log.slice(0, 10));
}

/* Where the loaded subtitles came from, or why there are none — the companion
   to the episode line, and the answer to "why are there no subtitles" that used
   to require guessing. */
function _subsDiag() {
    if (typeof PlayerSubs === "undefined") return "module not loaded";
    var line = PlayerSubs.describe();
    /* ASS files are drawn outside the text-track machinery, so none of their
       failure modes — fetch refused, file parsed to zero dialogue lines, overlay
       never sized — show up in the counts above. Appended only when there is
       actually an ASS file, so the common case keeps its short line. */
    if (typeof AssSubs !== "undefined" && AssSubs.count()) {
        line += "\n          ass: " + AssSubs.describe();
    }
    return line;
}

/* One line for the GREEN diagnostics overlay explaining the Next-episode
   button's state. There is no console on a TV, so "the button isn't there" is
   otherwise unanswerable: this says whether a season was found, where in it we
   are, and therefore whether a next episode exists at all. */
function _episodeDiag() {
    if (typeof Episodes === "undefined") return "module not loaded";
    return Episodes.describe ? Episodes.describe()
         : (Episodes.hasNext() ? "next = " + Episodes.nextLabel() : "no next episode");
}

class IPTVPlayer {
    /* `opts` exists for Multiview, which needs several independent players on
       one page. Everything it changes is about being a SECONDARY player:
         video     the element to drive (defaults to the page's #player)
         wrap      where overlays are appended (defaults to #pip-wrap)
         msgEl     where status/error text goes (defaults to #player-msg)
         keys      false to skip the global GREEN/YELLOW bindings, so four
                   tiles don't all react to one button press
         lightBuffer  smaller HLS buffers — four streams at the default 24s of
                   buffered video is far more memory than a TV will give us
       Called with no arguments it behaves exactly as it always has.          */
    constructor(opts) {
        opts = opts || {};
        this.video    = opts.video || document.getElementById("player");
        this._pipWrap = opts.wrap  || document.getElementById("pip-wrap");
        this._msgEl   = opts.msgEl || null;   // resolved lazily; see _msg()
        this._lightBuffer = !!opts.lightBuffer;
        this.hls      = null;
        this._watchdog = null;
        this._gen      = 0;   // bumped per play()    — neutralises a previous channel
        this._tok      = 0;   // bumped per start     — neutralises a previous start or retry
        this._retryTimer = null;
        this._retries  = 0;
        this._kind     = "vod";   // "live" | "catchup" | "vod"
        this._url      = "";
        this._lowQuality = false;
        this._playingSince = 0;   // Date.now() once the current attempt reaches 'playing'
        this._diag     = [];
        this._codecs   = null;
        this._res      = "";
        this._activeEngine = "";
        this.video.tabIndex = -1;   // input handled by dpad.js
        try { this.video.classList.add("subs-" + (localStorage.getItem("vod_subs_size") || "md")); }
        catch (_) { this.video.classList.add("subs-md"); }
        this.applySubStyle(this.getSubStyle());
        this.applySubColour(this.getSubColour());
        this._watchTextTracks();
        this._primary = opts.keys !== false;
        if (this._primary) this._setupKeys();
        /* Download and stall figures for GREEN and Settings → Diagnostics
           (player/netstats.js). Main player only. */
        this._stats = (this._primary && typeof PlaybackStats !== "undefined") ? new PlaybackStats(this.video) : null;
    }

    /* Releases the decoder but keeps the instance usable — play() afterwards
       starts cleanly. Live TV calls this before opening Multiview: leaving the
       preview stream running would hold one of the TV's limited decode
       pipelines for a video that is no longer on screen, and the last tile of
       the grid would fail for no visible reason. */
    stop() {
        if (this._stats) this._stats.end("stop");
        this._gen++;
        this._tok++;
        this._clearWatchdog();
        this._clearRetry();
        this._resetVideo();
        this._activeEngine = "";
        this._playingSince = 0;
    }

    /* Frees the decoder and every listener. Multiview tears down up to four of
       these when it closes; leaving one attached keeps a hardware decode
       pipeline reserved, and the main player then can't start. */
    destroy() {
        if (this._stats) this._stats.end("stop");
        this._gen++;                 // neutralise any in-flight start
        this._tok++;
        this._clearWatchdog();
        this._clearRetry();
        if (this._cueWatch) { clearInterval(this._cueWatch); this._cueWatch = null; }
        if (this._diagTimer) { clearInterval(this._diagTimer); this._diagTimer = null; }
        this._resetVideo();
        (this._extSubs || []).forEach(function (t) {
            try { URL.revokeObjectURL(t.blobUrl); } catch (_) {}
        });
        this._extSubs = [];
    }

    // ── Remote color-button shortcuts ───────────────────────────────────────────
    // Bound in the CAPTURE phase on window, and player/engine.js loads before
    // dpad.js — so this listener sees every press first and nothing downstream
    // can take these keys away. That is what the Multiview guard is for: while
    // the grid is open this player is stopped and off screen, and GREEN/YELLOW
    // would otherwise act on a stream nobody is watching.
    _setupKeys() {
        const self = this;
        window.addEventListener("keydown", function (e) {
            if (typeof Multiview !== "undefined" && Multiview.isOpen()) return;
            const kc = e.keyCode || e.which;
            if (kc === 404 /* GREEN */ || kc === 68 /* 'd' */)     { e.preventDefault(); self._toggleDiag(); }
            else if (kc === 405 /* YELLOW */ || kc === 76 /* 'l' */)    { e.preventDefault(); self.tryLowestQuality(); }
        }, true);
    }

    // ── UI messages ─────────────────────────────────────────────────────────────
    // Resolved once and cached: a Multiview tile passes its own element, and the
    // main player falls back to the page's single #player-msg.
    _msgTarget() {
        if (this._msgEl === null) this._msgEl = document.getElementById("player-msg");
        return this._msgEl;
    }
    _msg(text) {
        const el = this._msgTarget();
        if (el) { el.textContent = text; el.style.display = "flex"; }
    }
    _hideMsg() {
        const el = this._msgTarget();
        if (el) el.style.display = "none";
    }
    _showError() {
        this._lastError = this._diag.slice();   // technical detail → GREEN overlay only
        const diagStr = this._diag.join(" ");
        let hint = I18n.t('player.err_generic');
        if ((this._codecs && _isHevc(this._codecs.v)) || _isHevc(diagStr)) {
            hint = I18n.t('player.err_hevc');
        } else if (this._codecs && _isDolby(this._codecs.a)) {
            hint = I18n.t('player.err_dolby');
        }
        /* Live channels and catch-up have a player and a format to choose in
           Settings, so the message says what was used and where to change it.
           Movies and series have nothing to choose. */
        let how = "";
        if (this._kind !== "vod") {
            how = I18n.t('player.err_how', { player: this._activeEngine, format: this._formatLabel() });
        }
        const el = this._msgTarget();
        if (el) {
            el.innerHTML = '<div class="pm-title">' + _esc(I18n.t('player.cant_play')) + '</div><div class="pm-detail">' + _esc(hint) + "</div>" +
                (how ? '<div class="pm-detail">' + _esc(how) + "</div>" : "");
            el.style.display = "flex";
        }
        if (typeof this.onError === "function") this.onError(hint);
    }
    /* "HLS" / "MPEG-TS" / the file's own extension, from the URL. */
    _formatLabel() {
        const path = String(this._url || "").split("#")[0].split("?")[0];
        const m = /\.([a-z0-9]{2,4})$/i.exec(path);
        const ext = m ? m[1].toLowerCase() : "";
        return ext === "m3u8" ? "HLS" : ext === "ts" ? "MPEG-TS" : (ext ? "." + ext : "?");
    }
    // Brief centred toast.
    _flash(text, ms) {
        let el = this._flashEl;
        if (!el) {
            el = document.createElement("div");
            el.style.cssText = "position:absolute;top:16px;left:50%;z-index:99999;" +
                "-webkit-transform:translateX(-50%);transform:translateX(-50%);" +
                "background:rgba(0,0,0,0.78);color:#fff;font:600 16px/1 'Outfit',-apple-system,sans-serif;" +
                "padding:12px 22px;border-radius:999px;pointer-events:none;";
            (this._pipWrap || document.body).appendChild(el);
            this._flashEl = el;
        }
        el.textContent = text;
        el.style.display = "block";
        clearTimeout(this._flashTimer);
        const self = this;
        this._flashTimer = setTimeout(function () { if (self._flashEl) self._flashEl.style.display = "none"; }, ms || 1500);
    }

    // ── Diagnostics overlay (GREEN) ─────────────────────────────────────────────
    _decodedFrames() {                       // diagnostics and the live freeze check only
        const v = this.video;
        try {
            if (v.getVideoPlaybackQuality) {
                const q = v.getVideoPlaybackQuality();
                if (q && typeof q.totalVideoFrames === "number") return q.totalVideoFrames;
            }
        } catch (_) {}
        if (typeof v.webkitDecodedFrameCount === "number") return v.webkitDecodedFrameCount;
        return -1;
    }
    _toggleDiag() {
        if (this._diagEl) {
            clearInterval(this._diagTimer); this._diagTimer = null;
            if (this._diagEl.parentNode) this._diagEl.parentNode.removeChild(this._diagEl);
            this._diagEl = null;
            return;
        }
        const el = document.createElement("div");
        el.style.cssText = "position:absolute;top:14px;left:14px;z-index:99999;background:rgba(0,0,0,0.82);" +
            "color:#43e57a;font:14px/1.65 monospace;padding:14px 18px;border-radius:12px;" +
            "pointer-events:none;white-space:pre-wrap;letter-spacing:0.3px;" +
            // Wrap rather than run off the edge — some of these lines are
            // full sentences now, and a diagnostic you can't read is useless.
            // pre-wrap alone only breaks at spaces, so a long comma-separated
            // key list still overflowed; anywhere/break-word lets it break
            // mid-run, which is what keeps the last keys on screen.
            "max-width:calc(100% - 28px);overflow-wrap:anywhere;word-break:break-word;";
        (this._pipWrap || document.body).appendChild(el);
        this._diagEl = el;
        const self = this;
        this._diagTimer = setInterval(function () { self._updateDiag(); }, 500);
        this._updateDiag();
    }
    // Compact summary of a track list. Deliberately reports BOTH the filtered
    // count and the raw count the platform reported: "0 shown / 0 raw" means the
    // platform exposed nothing at all (a hardware-pipeline limitation we can't
    // work around), whereas "0 shown / 2 raw" would mean the tracks are there
    // and this app is discarding them (our bug). Collapsing those two into one
    // "none exposed" made an unfixable case look identical to a fixable one.
    _trackSummary(list, rawList, apiPresent) {
        if (!apiPresent) return "API not available";
        const raw = rawList ? rawList.length : 0;
        if (!list || !list.length) {
            if (!raw) return "0 shown / 0 raw — platform exposed none";
            const kinds = [];
            for (let i = 0; i < raw && i < 6; i++) kinds.push(rawList[i].kind || "?");
            return "0 shown / " + raw + " raw [" + kinds.join(", ") + "]";
        }
        const names = [];
        for (let i = 0; i < list.length && i < 6; i++) {
            names.push(list[i].lang || list[i].label || ("#" + (i + 1)));
        }
        return list.length + " of " + raw + ": " + names.join(", ") + (list.length > 6 ? ", …" : "");
    }

    // Container + engine actually in use. The container is the deciding factor
    // for embedded tracks: Blink demuxes MP4/HLS itself and can surface in-band
    // tracks, but an MKV is handed straight to the platform decoder, which is
    // opaque to JavaScript — so its subtitle streams can never appear here.
    _sourceDesc() {
        return this._formatLabel() + "  (" + this._kind + ")";
    }

    _updateDiag() {
        if (!this._diagEl) return;
        const v = this.video, frames = this._decodedFrames();
        const audio = this.listAudioTracks();
        const subs  = this.listSubtitles();
        /* Network first: download speed is what a stutter report needs, and
           the overlay can run long enough to leave the bottom off screen. */
        this._diagEl.textContent = [
            "engine  : " + (this._activeEngine || "—") + "   " + this._engineWhy()
        ].concat(this._stats ? this._stats.lines() : []).concat([
            "",
            "res     : " + (v.videoWidth || 0) + "×" + (v.videoHeight || 0),
            "codec   : " + (this._codecs ? ((this._codecs.v || "?") + " / " + (this._codecs.a || "?")) : "n/a (native)"),
            "time    : " + (v.currentTime || 0).toFixed(1) + (isFinite(v.duration) ? " / " + v.duration.toFixed(1) : " (live)") + "   paused:" + v.paused + "   muted:" + v.muted + (this._autoMuted ? " (autoplay)" : ""),
            "ready   : " + v.readyState + "   network:" + v.networkState,
            "frames  : " + (frames < 0 ? "n/a" : frames),
            "audio   : " + this._trackSummary(audio, v.audioTracks, typeof v.audioTracks !== "undefined"),
            "subs    : " + this._trackSummary(subs, v.textTracks, typeof v.textTracks !== "undefined"),
            "source  : " + this._sourceDesc(),
            "sub adj : delay " + this.getSubDelay().toFixed(2) + "s   pos " + this.getSubPosition(),
            "episode : " + _episodeDiag(),
            "sub src : " + _subsDiag(),
            "error   : " + (v.error ? _mediaErrText(v.error) : "—"),
            "lowQ    : " + (this._lowQuality ? "on" : "off"),
            "retries : " + (this._retries || 0) + "/" + RETRY_DELAYS_MS.length + "   freezes: " + (this._stalls || 0),
            "log     : " + ((this._diag && this._diag.length) ? this._diag.join(" | ") : "—"),
            "",
            "(GREEN close · YELLOW lowest)"
        ]).join("\n");
    }

    // ── Engine plumbing ─────────────────────────────────────────────────────────
    destroyHls() {
        if (this.hls) { try { this.hls.destroy(); } catch (_) {} this.hls = null; }
    }
    _clearWatchdog() {
        if (this._watchdog) { clearTimeout(this._watchdog); this._watchdog = null; }
    }
    _resetVideo() {
        this._stopStallWatch();
        this._dropAttemptListeners();
        try { this.video.pause(); } catch (_) {}
        this.destroyHls();
        this.video.removeAttribute("src");
        this.video.innerHTML = "";
        try { this.video.load(); } catch (_) {}
    }
    _alive(gen, tok) { return gen === this._gen && tok === this._tok; }

    /* A one-shot listener for the current attempt. `{ once: true }` is only
       understood from Chromium 55; before that (webOS 3 and 4) the options
       object reads as `capture: true` and the listener is never removed — so
       every channel change left four more listeners on the <video> for the
       life of the page, and the old 'playing' handlers kept firing on every
       later stall-and-resume. Tracked so a new attempt can drop the previous
       attempt's leftovers too. */
    _once(type, fn) {
        const v = this.video;
        const wrapped = function (e) { v.removeEventListener(type, wrapped); fn(e); };
        v.addEventListener(type, wrapped);
        (this._attemptListeners || (this._attemptListeners = [])).push([type, wrapped]);
        return wrapped;
    }
    _dropAttemptListeners() {
        const v = this.video;
        (this._attemptListeners || []).forEach(function (p) { v.removeEventListener(p[0], p[1]); });
        this._attemptListeners = [];
    }

    /* video.play(), on every engine.
         • Before Chromium 50 (webOS 3) play() returns nothing, so the usual
           `.play().catch(…)` threw "cannot read property 'catch' of undefined"
           in the middle of starting a stream.
         • A refusal used to be swallowed without a trace. The one that matters
           is NotAllowedError — the browser's autoplay policy, which newer
           webOS builds can enforce on a page with no user gesture yet (the VOD
           player opens straight into playback). Muted playback is always
           allowed, so start muted and give the sound back on the next button
           press, rather than sitting on "Loading…" over a stream that would
           play fine. */
    _play(gen, tok) {
        const self = this;
        let p;
        try { p = this.video.play(); } catch (_) { return; }
        if (!p || typeof p.then !== "function") return;
        p.then(null, function (err) {
            if (!self._alive(gen, tok)) return;
            const name = (err && err.name) || "";
            if (name === "NotAllowedError" && !self.video.muted) {
                self._diag.push("autoplay refused → playing muted");
                self.video.muted = true;
                self._autoMuted = true;
                self._play(gen, tok);
                self._armUnmute();
                self._flash(I18n.t('player.press_ok_sound'), 5000);
            } else if (name && name !== "AbortError") {
                self._diag.push("play() refused: " + name);
            }
        });
    }

    /* The first button press after an autoplay refusal counts as the user
       gesture the browser wanted, so the sound goes back on inside it. */
    _armUnmute() {
        if (this._unmuteArmed) return;
        this._unmuteArmed = true;
        const self = this;
        const restore = function () {
            window.removeEventListener("keydown", restore, true);
            window.removeEventListener("click", restore, true);
            self._unmuteArmed = false;
            if (!self._autoMuted) return;
            self._autoMuted = false;
            /* A secondary player (a Multiview tile) doesn't own its mute
               state — the grid decides which single tile is audible. */
            if (typeof self.onAutoplayUnblocked === "function") self.onAutoplayUnblocked();
            else self.video.muted = false;
        };
        window.addEventListener("keydown", restore, true);
        window.addEventListener("click", restore, true);
    }

    /* Plays `url`. `opts.key` identifies the content (ch:… / m:… / e:…) for the
       diagnostics and the playback log; `opts.kind` is "live", "catchup" or
       "vod" — without it a ch: key means live and anything else a movie or
       episode. `opts.bitrate` is the panel's declared bitrate in kbps, for the
       download figures in GREEN (player/netstats.js). */
    play(url, opts) {
        if (!url) return;
        url = String(url);
        const key  = (opts && opts.key) || "";
        const kind = (opts && opts.kind) || (key.indexOf("ch:") === 0 ? "live" : "vod");
        if (url !== this._url) {
            this._lowQuality = false;                          // new content → normal ABR
            /* Subtitles belong to the title, not to the player. They survive
               _resetVideo() so that a reconnect keeps them (see
               _reattachExternalSubs), but that same persistence would carry
               one film's subtitles into the next when the page is reused rather
               than reloaded — Multiview and Live TV both drive play()
               repeatedly on one instance. Different content, so they go. */
            this._extSubs = null;
            this._extSubsRequested = 0;
            this._extSubsFailed = 0;
            if (typeof AssSubs !== "undefined") AssSubs.destroy();
        }
        this._url        = url;
        this._contentKey = key;
        this._kind       = kind;
        this._engine     = this._engineFor(url, kind);
        this._activeEngine = this._engine === "hls" ? "HLS.js" : "Native";
        this._panelKbps  = (opts && opts.bitrate) || 0;
        if (this._stats) this._stats.begin({ key: key, kind: kind, engine: this._activeEngine, format: this._formatLabel(),
                                             bitrate: this._panelKbps });
        this._carryPos   = 0;      // see _keepPosition
        this._retries    = 0;
        this._everPlayed = false;
        const gen = ++this._gen;
        this._tok++;
        this._clearWatchdog();
        this._clearRetry();
        this._resetVideo();
        this.video.style.display = "block";
        this._msg(I18n.t('common.loading'));

        this._diag   = [];
        this._codecs = null;
        this._res    = "";
        this._stalls = 0;
        this._start(gen);
    }

    /* The engine for this stream, decided once, before it starts. */
    _engineFor(url, kind) {
        if (kind === "vod") return "native";
        const want = (typeof Playback !== "undefined") ? Playback.livePlayer() : "native";
        return (want === "hls" && _isHlsUrl(url)) ? "hls" : "native";
    }

    /* Why that engine, for the GREEN overlay: what Settings says, and the one
       case where it cannot apply (hls.js only plays HLS). */
    _engineWhy() {
        if (this._kind === "vod") return "(movies and series always play on the TV)";
        const want = (typeof Playback !== "undefined") ? Playback.livePlayer() : "native";
        const label = (typeof Playback !== "undefined" && Playback.LABELS[want]) || want;
        if (want === "hls" && this._engine !== "hls") return "(Settings: " + label + " — not an HLS stream)";
        return "(Settings: " + label + ")";
    }

    /* One start of the stream: the first, or a reconnect. */
    _start(gen) {
        if (gen !== this._gen) return;
        const tok = this._tok;
        this._stopStallWatch();
        this._dropAttemptListeners();
        this._playingSince = 0;   // set on 'playing'
        this._reattachExternalSubs();
        this._armStart(gen, tok);   // first: an engine that fails at once clears it in _fail
        if (this._engine === "hls") this._playHls(gen, tok, this._url);
        else                        this._playNative(gen, tok, this._url);
    }

    /* Something went wrong with the current start. Before the stream has ever
       played this is the end: the error is shown and nothing else is tried. A
       stream that HAS played is reconnected — same engine, same URL — after
       the next wait in RETRY_DELAYS_MS, until they run out. */
    _fail(gen, reason) {
        if (gen !== this._gen) return;
        this._keepPosition();
        this._clearWatchdog();
        this._stopStallWatch();
        if (reason) this._diag.push(reason);
        this._tok++;
        this.destroyHls();
        if (this._playingSince && Date.now() - this._playingSince > RETRY_RESET_MS) this._retries = 0;
        if (this._everPlayed && this._retries < RETRY_DELAYS_MS.length) {
            const delay = RETRY_DELAYS_MS[this._retries++];
            const note = "reconnect " + this._retries + "/" + RETRY_DELAYS_MS.length + " in " + (delay / 1000) + "s";
            this._diag.push(note);
            /* Most reasons already start with the engine ("Native: …"). */
            const what = reason && reason.indexOf(this._activeEngine + ":") === 0 ? reason
                       : this._activeEngine + ": " + (reason || "dropped");
            _logPlaybackEvent(what + " — " + note +
                              (this._contentKey ? "  [" + this._contentKey + "]" : ""));
            this._msg(I18n.t('player.reconnecting'));
            const self = this, tok = this._tok;
            this._retryTimer = setTimeout(function () {
                self._retryTimer = null;
                if (self._alive(gen, tok)) self._start(gen);
            }, delay);
            return;
        }
        if (this._everPlayed) {
            _logPlaybackEvent(this._activeEngine + ": gave up after " + RETRY_DELAYS_MS.length + " reconnects" +
                              (this._contentKey ? "  [" + this._contentKey + "]" : ""));
        }
        /* Stop the stream behind the error. A server that answers after the
           deadline would otherwise start the picture and sound under "Can't
           play", and a Multiview tile would keep the decoder it failed on. */
        if (this._stats) this._stats.end("error");   // before the reset zeroes the decoder's counters
        this._resetVideo();
        this._showError();
    }

    _clearRetry() {
        if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
    }

    /* Movies, episodes and catch-up: remember where the picture was, so the
       reconnect continues from there instead of from 0. Only taken from a
       start that was actually playing; one that never started keeps the
       position it inherited. Live channels rejoin at the live edge. Must run
       before anything resets the <video>. */
    _keepPosition() {
        if (this._kind === "live") return;
        const v = this.video, pos = v.currentTime || 0;
        if (this._playingSince && pos > 1 && isFinite(v.duration)) this._carryPos = pos;
    }

    /* The start deadline: from now until the picture moves. One deadline, not
       one for "data" and another for "playing" — whichever part is slow, the
       user waits the same time before being told. */
    _armStart(gen, tok) {
        this._clearWatchdog();
        const self = this, ms = START_TIMEOUT_MS[this._kind] || START_TIMEOUT_MS.vod;
        this._watchdog = setTimeout(function () {
            if (self._alive(gen, tok)) self._fail(gen, self._activeEngine + ": not playing after " + (ms / 1000) + "s");
        }, ms);
    }

    /* Success signals for one start: the 'playing' event, or the clock
       visibly moving. Some platform pipelines are sparing with 'playing' (it
       can fire before the first frame, or not at all after a quick start), and
       a stream that is plainly running must not be left under the "Loading…"
       veil waiting for an event that already passed. */
    _watchStart(gen, tok) {
        const self = this, v = this.video;
        let done = false, lastT = -1;
        const succeed = function () {
            if (done || !self._alive(gen, tok)) return;
            done = true;
            self._onPlaying();
        };
        this._once("playing", succeed);
        const onTime = function () {
            if (done || !self._alive(gen, tok)) { v.removeEventListener("timeupdate", onTime); return; }
            if (v.paused || v.seeking || v.readyState < 2) { lastT = -1; return; }
            if (lastT >= 0 && v.currentTime > lastT + 0.1) {
                v.removeEventListener("timeupdate", onTime);
                succeed();
                return;
            }
            lastT = v.currentTime;
        };
        v.addEventListener("timeupdate", onTime);
        this._attemptListeners.push(["timeupdate", onTime]);
        this._once("loadeddata", function () {
            if (!self._alive(gen, tok) || done) return;
            if (v.paused) self._play(gen, tok);   // the first play() may have run before there was anything to play
        });
    }

    _onPlaying() {
        this._clearWatchdog();
        this._hideMsg();
        this._playingSince = Date.now();
        this._carryPos = 0;
        this._everPlayed = true;
        if (this._stats) this._stats.playing();
        this._startStallWatch(this._gen, this._tok);
        if (typeof this.onPlaying === "function") this.onPlaying();
    }

    /* ── Live freeze detection ───────────────────────────────────────────────
       Once a live channel is playing, check every second that it is still
       moving: the clock advancing, or frames still being decoded. Paused,
       seeking, ended and a hidden page don't count. Only judged once the clock
       has been SEEN to move — a pipeline whose currentTime never updates would
       otherwise read as frozen from the first second. A freeze is a drop like
       any other: _fail reconnects the same engine at the live edge. VOD and
       catch-up are left alone: a pause in buffering there is the network, and
       the player rides it out. */
    _startStallWatch(gen, tok) {
        this._stopStallWatch();
        if (this._kind !== "live") return;
        const self = this, v = this.video;
        let lastT = v.currentTime, lastF = this._decodedFrames(), lastMove = Date.now(), clockSeen = false;
        this._stallTimer = setInterval(function () {
            if (!self._alive(gen, tok)) { self._stopStallWatch(); return; }
            const now = Date.now();
            if (v.paused || v.ended || v.seeking || document.hidden) {
                lastMove = now; lastT = v.currentTime;
                return;
            }
            const t = v.currentTime, f = self._decodedFrames();
            const clockMoved  = Math.abs(t - lastT) > 0.05;
            const framesMoved = f >= 0 && lastF >= 0 && f > lastF;
            lastT = t; lastF = f;
            if (clockMoved) clockSeen = true;
            if (clockMoved || framesMoved) { lastMove = now; return; }
            if (clockSeen && now - lastMove >= LIVE_STALL_MS) {
                self._stalls = (self._stalls || 0) + 1;
                self._fail(gen, "picture froze for " + Math.round((now - lastMove) / 1000) + "s");
            }
        }, 1000);
    }

    _stopStallWatch() {
        if (this._stallTimer) { clearInterval(this._stallTimer); this._stallTimer = null; }
    }

    _playNative(gen, tok, url) {
        if (!this._alive(gen, tok)) return;
        const self = this;
        const onMeta    = function () { if (self._alive(gen, tok) && self.video.videoWidth) self._res = self.video.videoWidth + "×" + self.video.videoHeight; };
        const onError   = function () { if (self._alive(gen, tok)) self._fail(gen, "Native: " + _mediaErrText(self.video.error)); };
        const onCarry   = function () {
            const p = self._carryPos, d = self.video.duration;
            if (!self._alive(gen, tok) || !(p > 0) || !isFinite(d) || p >= d - 5) return;
            try { self.video.currentTime = p; } catch (_) {}
        };
        this._watchStart(gen, tok);
        this._once("loadedmetadata", onMeta);
        this._once("loadedmetadata", onCarry);
        this._once("error",          onError);
        this.video.src = url;
        this.video.load();
        this._play(gen, tok);
    }

    _playHls(gen, tok, url) {
        if (!this._alive(gen, tok)) return;
        const self = this;
        this._loadHls(function () {
            if (!self._alive(gen, tok)) return;
            if (typeof Hls !== "undefined" && Hls.isSupported()) self._attachHls(gen, tok, url);
            else self._fail(gen, "HLS.js is not supported on this TV");
        });
    }

    _attachHls(gen, tok, url) {
        this.destroyHls();
        const self = this;
        /* Buffer sizes by what is playing:
             live      24s ahead is plenty at the live edge, and what has been
                       played is let go after 30s (hls.js otherwise keeps it all
                       for as long as the channel is on).
             catch-up  a recording: a deeper buffer rides out a slow server,
                       and pausing actually builds one.
             light     Multiview runs up to four of these at once, where the
                       normal buffers are more memory than the TV will hand
                       out — the fourth tile then fails for a reason that looks
                       like a network problem. */
        const buf = this._lightBuffer
            ? { maxBufferLength: 6,  maxMaxBufferLength: 12,  backBufferLength: 6,  maxBufferSize: 20e6 }
            : this._kind === "live"
            ? { maxBufferLength: 24, maxMaxBufferLength: 60,  backBufferLength: 30, maxBufferSize: 60e6 }
            : { maxBufferLength: 60, maxMaxBufferLength: 120, backBufferLength: 20, maxBufferSize: 120e6 };
        this.hls = new Hls({
            enableWorker: false, debug: false,
            startPosition: this._carryPos > 0 ? this._carryPos : -1,
            maxBufferLength: buf.maxBufferLength, maxMaxBufferLength: buf.maxMaxBufferLength,
            backBufferLength: buf.backBufferLength, maxBufferSize: buf.maxBufferSize,
            manifestLoadingTimeOut: 8000, manifestLoadingMaxRetry: 1,
            levelLoadingMaxRetry: 2, fragLoadingMaxRetry: 3
        });
        if (this._stats) this._stats.attachHls(this.hls);
        this.hls.attachMedia(this.video);
        this.hls.on(Hls.Events.MEDIA_ATTACHED,  function () { if (self._alive(gen, tok)) self.hls.loadSource(url); });
        this.hls.on(Hls.Events.MANIFEST_PARSED, function (ev, data) {
            if (!self._alive(gen, tok)) return;
            try {
                const lv = (self.hls.levels && self.hls.levels[0]) || (data && data.levels && data.levels[0]);
                if (lv) {
                    self._codecs = { v: lv.videoCodec || "", a: lv.audioCodec || "" };
                    if (lv.width && lv.height) self._res = lv.width + "×" + lv.height;
                }
                const tracks = self.hls.audioTracks;
                if (tracks && tracks.length > 1) {           // prefer a non-Dolby audio track
                    for (let i = 0; i < tracks.length; i++) {
                        const ac = (tracks[i].audioCodec || tracks[i].codec || "").toLowerCase();
                        if (ac && !_isDolby(ac)) { try { self.hls.audioTrack = i; } catch (_) {} break; }
                    }
                }
                if (self._codecs && !self._codecs.a && tracks && tracks[0]) {
                    self._codecs.a = tracks[0].audioCodec || tracks[0].codec || "";
                }
                if (self._lowQuality && self.hls.levels && self.hls.levels.length) {
                    self.hls.autoLevelCapping = 0; self.hls.currentLevel = 0;
                }
            } catch (_) {}
            self._play(gen, tok);
        });
        this.hls.on(Hls.Events.ERROR, function (e, data) {
            if (!self._alive(gen, tok) || !data || !data.fatal) return;
            let d = data.details || data.type || "fatal error";
            if (data.reason) d += " (" + data.reason + ")";
            self._fail(gen, "HLS.js: " + d);
        });
        this._watchStart(gen, tok);
    }

    // ── Audio tracks ────────────────────────────────────────────────────────────
    // Two sources, because which one has the tracks depends on how the stream is
    // being played:
    //   • hls.js  — alternate renditions declared in the HLS manifest. Reliable.
    //   • native  — video.audioTracks. Part of the HTML5 spec but NOT implemented
    //     by upstream Blink, so on most webOS builds a multi-audio MP4/MKV played
    //     on the TV's decoder exposes nothing here and the list comes back empty.
    //     Feature-detected rather than assumed; see _hasNativeAudioTracks().
    listAudioTracks() {
        const out = [];
        if (this.hls && this.hls.audioTracks && this.hls.audioTracks.length > 1) {
            const tracks = this.hls.audioTracks;
            for (let i = 0; i < tracks.length; i++) {
                const t = tracks[i];
                out.push({
                    src: "hls", id: i,
                    lang: t.lang || t.language || "",
                    label: _trackLabel(t.name, t.lang || t.language, i, t.audioCodec || t.codec)
                });
            }
            return out;
        }
        const at = this.video.audioTracks;
        if (at && at.length > 1) {
            for (let i = 0; i < at.length; i++) {
                out.push({
                    src: "native", id: i,
                    lang: at[i].language || "",
                    label: _trackLabel(at[i].label, at[i].language, i, "")
                });
            }
        }
        return out;
    }

    // Index of the currently selected audio track in listAudioTracks() order,
    // or -1 when there's nothing to choose between.
    activeAudioTrack() {
        if (this.hls && this.hls.audioTracks && this.hls.audioTracks.length > 1) {
            return typeof this.hls.audioTrack === "number" ? this.hls.audioTrack : -1;
        }
        const at = this.video.audioTracks;
        if (at && at.length > 1) {
            for (let i = 0; i < at.length; i++) if (at[i].enabled) return i;
        }
        return -1;
    }

    /* LG state that `audioTracks` is supported from webOS TV 3.0, and enabling
       one track while disabling the rest is their documented method. In practice
       it silently does nothing on some streams — a long-standing complaint on
       their own forum that has no official fix. So: apply it, then CHECK, and
       report the truth to the caller instead of assuming success.

       `done(ok, note)` is called once the result is known (asynchronously for
       the native path, since the pipeline needs a moment to react). */
    setAudioTrack(track, done) {
        done = done || function () {};
        if (!track) { done(false, I18n.t('audio.no_track')); return false; }

        if (track.src === "hls" && this.hls) {
            try {
                this.hls.audioTrack = track.id;
                done(true, "");
                return true;
            } catch (_) { done(false, I18n.t('audio.switch_failed')); return false; }
        }

        const at = this.video.audioTracks;
        if (track.src !== "native" || !at || !at.length) { done(false, I18n.t('audio.none')); return false; }

        // Exactly one track may be enabled; disable the rest so engines that
        // allow multiple don't end up mixing two languages together.
        try {
            for (let i = 0; i < at.length; i++) at[i].enabled = (i === track.id);
        } catch (_) { done(false, I18n.t('audio.refused')); return false; }

        const self = this;
        setTimeout(function () {
            let applied = false;
            try { applied = !!(at[track.id] && at[track.id].enabled); } catch (_) {}
            if (applied) { done(true, ""); return; }

            // Not taken. A tiny seek makes the platform decoder re-evaluate its
            // track selection; only safe on seekable content, never on live.
            if (isFinite(self.video.duration) && self.video.duration > 0) {
                try {
                    const t = self.video.currentTime;
                    self.video.currentTime = Math.max(0, t - 0.25);
                    setTimeout(function () {
                        let ok = false;
                        try { ok = !!(at[track.id] && at[track.id].enabled); } catch (_) {}
                        done(ok, ok ? "" : self._audioSwitchHint());
                    }, 500);
                } catch (_) { done(false, self._audioSwitchHint()); }
            } else {
                done(false, self._audioSwitchHint());
            }
        }, 400);
        return true;
    }

    _audioSwitchHint() {
        // hls.js does the switch in software, so it works where the platform
        // decoder won't — worth pointing at when choosing it would help.
        return this._hlsWouldHelp()
            ? I18n.t('audio.ignored_hls')
            : I18n.t('audio.ignored');
    }

    _hasNativeAudioTracks() {
        const at = this.video.audioTracks;
        return !!(at && typeof at.length === "number");
    }

    /* True when choosing HLS.js in Settings → Player would read this stream's
       tracks in software: a live or catch-up HLS stream now playing on the
       TV's decoder. Movies and series have no player to choose. */
    _hlsWouldHelp() {
        return this._kind !== "vod" && !this.hls && _isHlsUrl(this._url);
    }

    // Why the audio list may be empty — surfaced in the menu so the user isn't
    // left wondering whether the app is broken or the file is single-track.
    audioUnavailableReason() {
        if (this.hls) return I18n.t('audio.one_stream');
        if (!this._hasNativeAudioTracks()) {
            return this._hlsWouldHelp()
                ? I18n.t('audio.cant_list_hls')
                : I18n.t('audio.cant_list');
        }
        return I18n.t('audio.one_file');
    }

    // ── Subtitles ───────────────────────────────────────────────────────────────
    listSubtitles() {
        const out = [];
        if (this.hls && this.hls.subtitleTracks) {
            for (let i = 0; i < this.hls.subtitleTracks.length; i++) {
                const t = this.hls.subtitleTracks[i];
                out.push({
                    src: "hls", id: i,
                    lang: t.lang || t.language || "",
                    label: _trackLabel(t.name, t.lang || t.language, i, "")
                });
            }
        }
        const tt = this.video.textTracks;
        if (tt) {
            for (let i = 0; i < tt.length; i++) {
                const k = tt[i].kind;
                // Exclude only what's definitely not a subtitle. Whitelisting
                // "subtitles"/"captions" dropped tracks that some engines label
                // oddly, which looked identical to having no tracks at all.
                if (k !== "metadata" && k !== "chapters") {
                    out.push({
                        src: "native", id: i,
                        lang: tt[i].language || "",
                        label: _trackLabel(tt[i].label, tt[i].language, i, "")
                    });
                }
            }
        }
        /* ASS/SSA sidecars can't be text tracks, so they join the same list as
           their own kind. Listing them here rather than in a separate menu is
           the point: to the user "the Japanese subtitles" is one choice, and
           which of two renderers draws them is not their problem. */
        if (typeof AssSubs !== "undefined") {
            AssSubs.list().forEach(function (t) {
                out.push({ src: "ass", id: t.id, lang: t.lang, label: t.label });
            });
        }
        return out;
    }
    setSubtitle(track) {
        const tt = this.video.textTracks;
        if (tt) for (let i = 0; i < tt.length; i++) tt[i].mode = "disabled";
        if (this.hls) { try { this.hls.subtitleDisplay = false; this.hls.subtitleTrack = -1; } catch (_) {} }
        /* Exactly one renderer draws at a time. Leaving the ASS overlay up while
           a <track> is showing would stack two sets of subtitles on top of each
           other, which is the failure mode people report as "double subtitles". */
        if (typeof AssSubs !== "undefined" && (!track || track.src !== "ass")) AssSubs.hide();
        if (!track || track === "off") { this._activeSub = "off"; return; }
        if (track.src === "ass") {
            if (typeof AssSubs !== "undefined") {
                AssSubs.show(track.id);
                AssSubs.setOffset(this.getSubDelay());
            }
        } else if (track.src === "hls" && this.hls) {
            try { this.hls.subtitleDisplay = true; this.hls.subtitleTrack = track.id; } catch (_) {}
        } else if (track.src === "native" && tt && tt[track.id]) {
            tt[track.id].mode = "showing";
        }
        this._activeSub = track;
    }
    /* ── Subtitle timing & placement ─────────────────────────────────────────
       Delay works by rewriting cue times rather than anything clever, because
       that's the only lever the HTML5 text-track API gives us. Each cue's
       ORIGINAL times are stashed on first touch (_baseStart/_baseEnd) and every
       adjustment is computed from those, so repeated nudges can't accumulate
       rounding drift the way successive relative shifts would.

       hls.js feeds cues in as segments load, so newly-arrived cues would be
       unshifted. A light 1s watcher re-applies the offset to anything it hasn't
       stamped yet; it's idempotent precisely because of the base times above. */
    getSubDelay() {
        if (typeof this._subDelay === "number") return this._subDelay;
        var v;
        try { v = parseFloat(localStorage.getItem("vod_sub_delay")); } catch (_) { v = 0; }
        this._subDelay = isFinite(v) ? v : 0;
        return this._subDelay;
    }

    setSubDelay(seconds) {
        if (!isFinite(seconds)) seconds = 0;
        seconds = Math.max(-30, Math.min(30, Math.round(seconds * 100) / 100));
        this._subDelay = seconds;
        try { localStorage.setItem("vod_sub_delay", String(seconds)); } catch (_) {}
        this._applyCueAdjustments();
        /* The ASS overlay owns its own clock, so the same delay has to be handed
           to it separately — the cue rewriting above only reaches text tracks,
           and an ASS track would otherwise ignore the sync control entirely. */
        if (typeof AssSubs !== "undefined") AssSubs.setOffset(seconds);
        this._startCueWatch();
        return seconds;
    }

    getSubPosition() {
        if (typeof this._subPos === "number") return this._subPos;
        var v;
        try { v = parseInt(localStorage.getItem("vod_sub_pos"), 10); } catch (_) { v = 0; }
        this._subPos = isFinite(v) ? v : 0;
        return this._subPos;
    }

    // 0 = the engine's default placement; higher lifts subtitles off the bottom
    // edge (useful when a stream is letterboxed or the OSD overlaps them).
    setSubPosition(step) {
        this._subPos = Math.max(0, Math.min(4, step | 0));
        try { localStorage.setItem("vod_sub_pos", String(this._subPos)); } catch (_) {}
        this._applyCueAdjustments();
        this._startCueWatch();
        return this._subPos;
    }

    /* In-band (embedded) subtitle tracks are reported by the media engine as the
       container is parsed, which can be long after loadedmetadata — so a menu
       built at the wrong moment sees nothing. Watch for late arrivals, and poke
       each new track into 'hidden' briefly: a disabled track has null cues, and
       'hidden' makes the engine parse them without displaying anything. Then
       hand it back to whatever mode it was in.

       Note this can only surface tracks the platform actually exposes. webOS's
       in-band handling is limited (frequently only the first embedded track of
       an MKV is readable at all), so an empty list here is often the platform,
       not the app — which is what the external-subtitle path is for. */
    _watchTextTracks() {
        const tt = this.video.textTracks;
        if (!tt || !tt.addEventListener) return;
        const self = this;
        tt.addEventListener("addtrack", function (e) {
            const track = e && e.track;
            if (track && track.mode === "disabled") {
                try {
                    track.mode = "hidden";
                    setTimeout(function () {
                        // Leave it alone if the user selected it meanwhile.
                        if (track.mode === "hidden") track.mode = "disabled";
                    }, 0);
                } catch (_) {}
            }
            if (typeof self.onTracksChanged === "function") self.onTracksChanged();
        });
    }

    _activeTextTrack() {
        const tt = this.video.textTracks;
        if (!tt) return null;
        for (let i = 0; i < tt.length; i++) if (tt[i].mode === "showing") return tt[i];
        return null;
    }

    _applyCueAdjustments() {
        const track = this._activeTextTrack();
        if (!track || !track.cues) return;
        const delay = this.getSubDelay();
        const pos   = this.getSubPosition();
        const cues  = track.cues;
        for (let i = 0; i < cues.length; i++) {
            const c = cues[i];
            if (c._baseStart === undefined) { c._baseStart = c.startTime; c._baseEnd = c.endTime; }
            const s = Math.max(0, c._baseStart + delay);
            const e = Math.max(s + 0.1, c._baseEnd + delay);
            try {
                // Assign in whichever order keeps start <= end at every instant,
                // otherwise the setter throws and the cue is left half-updated.
                if (s <= c.endTime) { c.startTime = s; c.endTime = e; }
                else                { c.endTime = e; c.startTime = s; }
            } catch (_) {}
            if (pos > 0) {
                try { c.snapToLines = false; c.line = 90 - (pos * 9); } catch (_) {}
            } else if (c._lineTouched) {
                try { c.snapToLines = true; c.line = "auto"; } catch (_) {}
            }
            if (pos > 0) c._lineTouched = true;
        }
    }

    _startCueWatch() {
        if (this._cueWatch) return;
        const self = this;
        this._cueWatch = setInterval(function () { self._applyCueAdjustments(); }, 1000);
    }

    /* ── Playback speed ──────────────────────────────────────────────────────
       Some webOS builds pin the platform pipeline to 1x and silently ignore
       playbackRate, so the applied value is read back and returned rather than
       assumed — the menu shows what actually took effect. */
    getSpeed() {
        var v;
        try { v = parseFloat(localStorage.getItem("vod_speed")); } catch (_) { v = 1; }
        return isFinite(v) && v > 0 ? v : 1;
    }

    setSpeed(rate) {
        if (!isFinite(rate) || rate <= 0) rate = 1;
        try { this.video.playbackRate = rate; } catch (_) {}
        const applied = this.video.playbackRate || 1;
        try { localStorage.setItem("vod_speed", String(applied)); } catch (_) {}
        return applied;
    }

    speedSupported() {
        try {
            const before = this.video.playbackRate;
            this.video.playbackRate = 1.25;
            const ok = Math.abs(this.video.playbackRate - 1.25) < 0.01;
            this.video.playbackRate = before;
            return ok;
        } catch (_) { return false; }
    }

    /* ── Subtitle appearance ─────────────────────────────────────────────── */
    getSubStyle() {
        var s;
        try { s = localStorage.getItem("vod_sub_style") || "shadow"; } catch (_) { s = "shadow"; }
        return s;
    }

    applySubStyle(style) {          // 'shadow' | 'box' | 'plain'
        style = style || "shadow";
        var v = this.video;
        v.classList.remove("cue-shadow", "cue-box", "cue-plain");
        v.classList.add("cue-" + style);
        try { localStorage.setItem("vod_sub_style", style); } catch (_) {}
        return style;
    }

    getSubColour() {
        var c;
        try { c = localStorage.getItem("vod_sub_colour") || "white"; } catch (_) { c = "white"; }
        return c;
    }

    applySubColour(colour) {        // 'white' | 'yellow' | 'cyan'
        colour = colour || "white";
        var v = this.video;
        v.classList.remove("cue-white", "cue-yellow", "cue-cyan");
        v.classList.add("cue-" + colour);
        try { localStorage.setItem("vod_sub_colour", colour); } catch (_) {}
        return colour;
    }

    getSubSize() {
        if (this._subSize) return this._subSize;
        try { return localStorage.getItem("vod_subs_size") || "md"; } catch (_) { return "md"; }
    }
    applySubSize(size) {                 // 'md' | 'lg' | 'xl'
        size = size || "md";
        var v = this.video;
        v.classList.remove("subs-md", "subs-lg", "subs-xl");
        v.classList.add("subs-" + size);
        this._subSize = size;
        try { localStorage.setItem("vod_subs_size", size); } catch (_) {}
    }
    // External subtitle files (from the Xtream panel, later OpenSubtitles).
    // Each is fetched once, converted to VTT and kept as a blob so it survives
    // _resetVideo() wiping the <track> elements — otherwise a reconnect
    // silently destroyed every external subtitle for good.
    addExternalSubs(list) {
        if (!list || !list.length) return;
        const self = this;

        /* ASS/SSA are split off BEFORE anything else touches them. They used to
           go through this same path: fetched, run through Subs.toVtt() and
           attached as a <track>. That could never work — ASS is a styled,
           positioned format with a style table and inline override tags, not
           SRT with different punctuation — so the converter emitted either an
           empty track or one whose cues were raw "Dialogue:" markup. Either way
           the menu offered a subtitle that did nothing. They are drawn by
           player/ass.js instead; see the note there on why not assjs. */
        if (typeof AssSubs !== "undefined") {
            const ass = [], rest = [];
            list.forEach(function (s) {
                const u = s && (s.url || s.src || (typeof s === "string" ? s : ""));
                /* Sorted by declared format first, then by URL extension. An
                   online result carries its format but often no meaningful
                   filename, so extension-sniffing alone would push a downloaded
                   .ass through the VTT converter — the exact failure this split
                   exists to prevent. */
                const fmt = (s && s.format) ? String(s.format).toLowerCase() : "";
                const isAss = fmt ? (fmt === "ass" || fmt === "ssa") : !!(u && AssSubs.isAss(u));
                if (isAss) ass.push(s); else rest.push(s);
            });
            if (ass.length) {
                AssSubs.attach(this.video, this._pipWrap || this.video.parentNode);
                if (AssSubs.add(ass) && typeof this.onTracksChanged === "function") {
                    this.onTracksChanged();
                }
            }
            list = rest;
            if (!list.length) return;
        }

        this._extSubsRequested = (this._extSubsRequested || 0) + list.length;
        list.forEach(function (s) {
            const url = s && (s.url || s.src || s);
            /* An entry may carry the subtitle TEXT instead of a URL: a provider
               that decodes the body itself (Assrt has to — its files are often
               GB18030, and reading those as UTF-8 silently yields garbage) has
               nothing to hand over but the finished string. Resolving it here
               keeps one attach path for both, rather than a second one that
               would drift. */
            const inline = s && typeof s.text === "string" && s.text ? s.text : "";
            if (!inline && (!url || typeof url !== "string")) return;
            const lang  = (s && (s.lang || s.language)) || "";
            const label = (s && s.label) || _langName(lang) || I18n.t('player.menu_subs');
            const body  = inline
                ? Promise.resolve(inline)
                : Net.text(url, { timeout: 15000 });
            body.then(function (text) {
                if (!text) throw new Error("empty");
                const vtt = (typeof Subs !== "undefined") ? Subs.toVtt(text) : text;
                const entry = {
                    label: label, lang: lang,
                    blobUrl: URL.createObjectURL(new Blob([vtt], { type: "text/vtt" }))
                };
                self._extSubs = self._extSubs || [];
                self._extSubs.push(entry);
                self._appendTrack(entry);
                self._reportSubCounts();
            }).catch(function () {
                self._extSubsFailed = (self._extSubsFailed || 0) + 1;
                self._reportSubCounts();
            });
        });
    }

    /* Mirror the outcome into Settings → Diagnostics. Without this the panel
       can report two subtitle files, both can 404, and the menu's "couldn't be
       downloaded" is the only trace — gone the moment playback ends. */
    _reportSubCounts() {
        if (typeof Subs === "undefined") return;
        Subs.updateDiag({
            loaded: (this._extSubs || []).length,
            failed: this._extSubsFailed || 0
        });
    }

    /* Set by player-vod.js from the panel's `subtitles` payload: the tracks the
       provider says are muxed into this video. Kept so subsUnavailableReason()
       can name them instead of claiming there are none. */
    setEmbeddedSubInfo(embedded, unknown) {
        this._embeddedSubs  = embedded || [];
        this._unknownSubs   = unknown || 0;
    }

    _appendTrack(t) {
        const el = document.createElement("track");
        el.kind = "subtitles";
        el.label = t.label;
        if (t.lang) el.srclang = t.lang;
        el.src = t.blobUrl;
        this.video.appendChild(el);
    }

    // Called on every attempt: re-adds external subs the video reset removed.
    _reattachExternalSubs() {
        if (!this._extSubs || !this._extSubs.length) return;
        if (this.video.querySelector("track")) return;   // still attached
        const self = this;
        this._extSubs.forEach(function (t) { self._appendTrack(t); });
    }

    /* Why the subtitle list may be empty. This is the message that used to read
       "No subtitles found for this title" for a file the provider had just told
       us contains two subtitle tracks — the reason data/subtitles.js now keeps
       the embedded descriptors instead of discarding them. */
    subsUnavailableReason() {
        if (typeof Subs !== "undefined") {
            return Subs.describe({
                files:     [],
                embedded:  this._embeddedSubs || [],
                unknown:   this._unknownSubs || 0,
                requested: this._extSubsRequested || 0,
                failed:    this._extSubsFailed || 0
            }, {
                hlsWouldHelp: this._hlsWouldHelp(),
                hasOpenSubtitles: typeof OpenSubtitles !== "undefined" && OpenSubtitles.configured()
            });
        }
        if (this._extSubsRequested && this._extSubsFailed >= this._extSubsRequested) {
            return I18n.t('subs.listed_failed');
        }
        return I18n.t('subs.none_for_title');
    }

    tryLowestQuality() {
        if (!this._url) return;
        /* Same stream again, with hls.js held at its lowest level (the flag
           survives play() because the URL is the same). The key, kind and panel
           bitrate go back in so the diagnostics and buffers stay right. */
        this.play(this._url, { key: this._contentKey, kind: this._kind, bitrate: this._panelKbps });
        this._lowQuality = true;
        this._flash(I18n.t('player.lowest_quality'));
    }

    /* hls.js is ~400 KB and only needed when a stream is played with it, so
       it loads on first use. One load for the whole page: the in-flight state
       used to live on each player, so Multiview's four tiles could each append
       their own copy of the script at the same moment. */
    _loadHls(callback) {
        if (typeof Hls !== "undefined") { callback(); return; }
        const q = IPTVPlayer._hlsQueue || (IPTVPlayer._hlsQueue = []);
        q.push(callback);
        if (q.length > 1) return;
        const s = document.createElement("script");
        s.src = "../assets/hls.min.js";
        const flush = function () {
            const fns = IPTVPlayer._hlsQueue || [];
            IPTVPlayer._hlsQueue = null;
            fns.forEach(function (fn) { fn(); });
        };
        s.onload = flush;
        s.onerror = flush;
        document.head.appendChild(s);
    }
}

const player = new IPTVPlayer();
