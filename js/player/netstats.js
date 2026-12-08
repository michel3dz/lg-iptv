/* player/netstats.js — PlaybackStats: what the network and the decoder are
 * doing while a stream plays. Shown in the GREEN overlay and, one summary per
 * stream, in Settings → Diagnostics.
 *
 * The question it answers is the one a stutter report needs: is the download
 * slower than the video (network or server), or is it keeping up and the TV
 * falling behind (decoding)?
 *
 *   hls.js   reports every segment it downloads (bytes and time), so the
 *            download speed is measured exactly, in kbps.
 *   native   the TV's decoder downloads by itself and tells the page nothing
 *            about bytes. What the page can see is how fast the buffer grows:
 *            seconds of video downloaded per second of clock while the
 *            browser is downloading. Above 1× the network keeps up; below,
 *            stutters are unavoidable. Multiplied by the stream's bitrate
 *            (decoded bytes ÷ seconds played, from the webkit counters) that
 *            gives an estimate in kbps. A second connection to measure would
 *            be exact, but many Xtream accounts allow only one, and it would
 *            knock the video itself off.
 *
 * Plus: time to first picture, stalls (count and time spent waiting), dropped
 * frames, and the last media events with their times.
 *
 * Only the main player has one; Multiview tiles don't (four of them would
 * fill the log with tiles nobody is looking at).
 *
 * ES5 — Babel target is Chrome 38. Loaded before player/engine.js. */
var PLAYBACK_SESSIONS_KEY = "iptv_playback_sessions";
var PLAYBACK_SESSIONS_MAX = 10;

function PlaybackStats(video) {
    this.video = video;
    this._timer = null;
    this._on = false;
    this._listeners = [];
    var self = this;
    /* Leaving the page (BACK to the list) does not call stop() on the player,
       and that is the most common way a stream ends. */
    window.addEventListener("beforeunload", function () { self.end("left"); });
}

/* A new stream. `info` = { key, kind, engine, format, bitrate } — bitrate
   is what the Xtream panel declares for the file, in kbps (0 = unknown).
   Ends the previous one. */
PlaybackStats.prototype.begin = function (info) {
    this.end("next");
    var v = this.video, self = this;
    this.info = info;
    this._on = true;
    this._t0 = Date.now();
    this._ttff = 0;              // ms from begin to first picture
    this._playedMs = 0;          // clock time spent playing
    this._lastTick = 0;
    this._stalls = 0;
    this._stalledMs = 0;
    this._stallSince = 0;
    this._events = [];
    this._hls = null;
    this._isHls = false;                                 // figures come from hls.js segments
    this._frag = { bytes: 0, ms: 0, media: 0, lastKbps: 0, lastRate: 0 };   // hls.js segments
    this._fill = { media: 0, ms: 0 };                   // native: buffer growth while downloading
    this._samples = [];                                  // native: last ~6s for the current rate
    this._rate = { bytes: 0, secs: 0 };                  // native: decoded bytes per second played
    this._lastCt = 0; this._lastBytes = -1; this._lastFrames = -1; this._clockSeen = false;
    this._dropBase = 0; this._lastDropped = 0;           // dropped frames of earlier pipelines
    this._loading = false;                               // the new source has started loading
    this._nsSeen = false;                                // networkState ever said LOADING
    this._maxAhead = 0;                                  // most seconds ever buffered ahead
    this._end = "";

    var watch = ["loadstart", "loadedmetadata", "loadeddata", "canplay", "playing",
                 "waiting", "stalled", "seeking", "seeked", "pause", "ended", "error"];
    watch.forEach(function (type) {
        var fn = function () { self._onEvent(type); };
        v.addEventListener(type, fn);
        self._listeners.push([type, fn]);
    });
    this._timer = setInterval(function () { self._tick(); }, 1000);
};

/* hls.js is playing this stream: take its segment timings. */
PlaybackStats.prototype.attachHls = function (hls) {
    if (!this._on || !hls || typeof Hls === "undefined") return;
    this._hls = hls;
    this._isHls = true;
    var self = this;
    /* bytes × 8 ÷ ms = kbps. The same bytes over the segment's own duration
       are the stream's real bitrate — the playlist's BANDWIDTH is a declared
       peak, and dividing by it would call a stream that plays fine too slow.
       Init segments carry no media time and are skipped. */
    hls.on(Hls.Events.FRAG_LOADED, function (ev, data) {
        if (self._hls !== hls || !self._on) return;
        try {
            var f = data.frag, st = f.stats, ms = st.loading.end - st.loading.start;
            if (f.sn !== "initSegment" && st.loaded > 0 && ms > 0 && f.duration > 0) {
                self._frag.bytes += st.loaded;
                self._frag.ms += ms;
                self._frag.media += f.duration;
                self._frag.lastKbps = Math.round(st.loaded * 8 / ms);
                self._frag.lastRate = Math.round(st.loaded * 8 / f.duration / 1000);
            }
        } catch (_) {}
    });
};

PlaybackStats.prototype.playing = function () {
    if (!this._on) return;
    if (!this._ttff) this._ttff = Date.now() - this._t0;
};

/* The stream is over: save its summary. `reason` = "error", "stop", "next",
   "left". Safe to call twice; only the first call counts. */
PlaybackStats.prototype.end = function (reason) {
    if (!this._on) return;
    this._on = false;
    this._closeStall();
    var v = this.video;
    clearInterval(this._timer); this._timer = null;
    this._listeners.forEach(function (l) { v.removeEventListener(l[0], l[1]); });
    this._listeners = [];
    this._end = reason || "";
    /* Never started and didn't fail: nothing to say. Called from the
       player's stop and error paths, so nothing here may throw into them. */
    if (this._ttff || reason === "error") { try { this._save(); } catch (_) {} }
    this._hls = null;
};

/* ── Sampling ──────────────────────────────────────────────────────────────── */

PlaybackStats.prototype._onEvent = function (type) {
    var v = this.video;
    /* The previous stream's own 'pause' (from resetting the <video>) arrives
       after begin(); this stream's events start with its loadstart. */
    if (type === "loadstart") this._loading = true;
    if (!this._loading) return;
    if (type === "seeking") this._samples = [];          // the buffer it grew is not this one
    this._events.push(((Date.now() - this._t0) / 1000).toFixed(1) + " " + type);
    if (this._events.length > 12) this._events.shift();
    /* A stall: the picture was playing and now waits for data. Waiting after a
       seek is the user's doing, not the network's, and isn't counted; nor is
       time spent paused while it waited. */
    if (type === "waiting" && this._ttff && !v.seeking && !this._stallSince) {
        this._stalls++;
        this._stallSince = Date.now();
    } else if (type === "playing" || type === "seeking" || type === "pause") {
        this._closeStall();
    }
};

PlaybackStats.prototype._closeStall = function () {
    if (this._stallSince) { this._stalledMs += Date.now() - this._stallSince; this._stallSince = 0; }
};

PlaybackStats.prototype._tick = function () {
    var v = this.video, now = Date.now(), ct = v.currentTime || 0;
    var wall = this._lastTick ? (now - this._lastTick) / 1000 : 0;
    if (wall && this._ttff && !v.paused && !this._stallSince) this._playedMs += now - this._lastTick;
    this._lastTick = now;
    /* The playhead jumped (a seek, a reconnect that rejoined elsewhere):
       nothing measured before it continues across it. */
    var moved = ct - this._lastCt, jump = v.seeking || moved < -0.5 || moved > wall + 2;
    this._lastCt = ct;
    /* Chromium 38 (webOS 3) fires no 'waiting' when the buffer runs dry — the
       picture just stops. Playing, not paused, seeking or ended, and neither
       the clock nor the decoder moved for a whole second: a stall too. It
       began at the last tick that saw movement, and ends when it moves. Only
       judged once the clock has been seen to move: a pipeline that never
       updates currentTime would otherwise be one long stall. */
    var frames = this._framesNow();
    var still = wall > 0 && moved < 0.05 && !(frames >= 0 && this._lastFrames >= 0 && frames > this._lastFrames);
    this._lastFrames = frames;
    if (moved > 0.05 && !jump) this._clockSeen = true;
    if (this._ttff && this._clockSeen && !v.paused && !v.seeking && !v.ended) {
        if (still && !this._stallSince) { this._stalls++; this._stallSince = now - wall * 1000; }
        else if (!still && this._stallSince && this._stallSince < now - wall * 1000) this._closeStall();
    }
    var dropped = this._droppedNow();
    if (dropped >= 0) {
        if (dropped < this._lastDropped) this._dropBase += this._lastDropped;   // a new pipeline counts from 0
        this._lastDropped = dropped;
    }
    if (this._isHls) return;
    /* Native bitrate: decoded bytes over the seconds of video they covered,
       counted only over plain playing — the counters restart with a
       reconnect, and a seek moves the clock without decoding the gap. */
    var b = this._decodedBytes();
    if (b >= 0) {
        if (this._ttff && this._lastBytes >= 0 && !jump && b >= this._lastBytes && moved > 0) {
            this._rate.bytes += b - this._lastBytes;
            this._rate.secs += moved;
        }
        this._lastBytes = b;
    }
    /* Native: how far ahead the download reached, sampled each second. An
       interval counts only while the browser is downloading — a full buffer,
       where it stops on purpose, says nothing about the network — and a seek
       starts the count again.

       "Downloading" is networkState LOADING where the pipeline reports it,
       and an interval counts when it was LOADING at both ends. webOS's own
       media pipeline never says LOADING, so there each interval is judged
       from the buffer: growing faster than the video plays means
       downloading; playing with little buffered (under half the most ever
       seen, or 5 s) means the download can't keep up, which counts too;
       not growing with plenty buffered is a full buffer, which doesn't, and
       neither does a buffer that already reaches the end of the file. A
       live stream arrives as it is broadcast, so every second of it playing
       counts. */
    var end = this._bufferedEnd();
    if (v.networkState === 2) this._nsSeen = true;
    if (end < 0) { this._samples = []; return; }        // nothing buffered here: no starting point
    var ahead = Math.max(0, end - ct);
    if (ahead > this._maxAhead) this._maxAhead = ahead;
    var prev = this._samples[this._samples.length - 1], loading, counts;
    if (this._nsSeen) {
        loading = v.networkState === 2;
        counts = !!prev && prev.loading && loading;
    } else {
        var dur = v.duration, grew = prev ? end - prev.end : 0;
        if (isFinite(dur) && dur > 0 && end >= dur - 0.5) loading = false;    // nothing left to download
        else if (this.info && this.info.kind === "live" && !v.paused) loading = true;
        else loading = grew > Math.max(0, moved) + 0.5 || (!v.paused && ahead < Math.max(5, this._maxAhead * 0.5));
        counts = !!prev && loading;
    }
    var s = { t: now, end: end, loading: loading, counts: counts };
    if (jump || (prev && end < prev.end)) { this._samples = []; s.counts = false; }
    else if (counts) {
        this._fill.media += end - prev.end;
        this._fill.ms += now - prev.t;
    }
    this._samples.push(s);
    if (this._samples.length > 7) this._samples.shift();
};

/* End of the buffered range the playhead is in, or -1. */
PlaybackStats.prototype._bufferedEnd = function () {
    var v = this.video, t = v.currentTime || 0;
    try {
        for (var i = 0; i < v.buffered.length; i++) {
            if (v.buffered.start(i) <= t + 0.5 && v.buffered.end(i) >= t) return v.buffered.end(i);
        }
    } catch (_) {}
    return -1;
};

PlaybackStats.prototype._framesNow = function () {
    var v = this.video;
    try {
        if (v.getVideoPlaybackQuality) {
            var q = v.getVideoPlaybackQuality();
            if (q && typeof q.totalVideoFrames === "number") return q.totalVideoFrames;
        }
    } catch (_) {}
    return typeof v.webkitDecodedFrameCount === "number" ? v.webkitDecodedFrameCount : -1;
};

PlaybackStats.prototype._decodedBytes = function () {
    var v = this.video;
    if (typeof v.webkitVideoDecodedByteCount !== "number") return -1;
    return v.webkitVideoDecodedByteCount + (v.webkitAudioDecodedByteCount || 0);
};

/* Dropped frames over the whole stream, reconnects included, or -1. */
PlaybackStats.prototype._droppedFrames = function () {
    var d = this._droppedNow();
    if (d < 0) return this._dropBase ? this._dropBase : -1;
    return this._dropBase + (d < this._lastDropped ? this._lastDropped + d : d);
};

/* The current pipeline's own count. */
PlaybackStats.prototype._droppedNow = function () {
    var v = this.video;
    try {
        if (v.getVideoPlaybackQuality) {
            var q = v.getVideoPlaybackQuality();
            if (q && typeof q.droppedVideoFrames === "number") return q.droppedVideoFrames;
        }
    } catch (_) {}
    return typeof v.webkitDroppedFrameCount === "number" ? v.webkitDroppedFrameCount : -1;
};

/* ── Figures ───────────────────────────────────────────────────────────────── */

/* The stream's own bitrate in kbps, or 0 when unknown: segment bytes over
   segment seconds (hls.js; the level's declared bitrate until a segment has
   come), or decoded bytes over seconds played on the TV's decoder. */
PlaybackStats.prototype._bitrateKbps = function (recent) {
    if (this._isHls) {
        if (this._frag.media > 0) {
            return recent ? this._frag.lastRate : Math.round(this._frag.bytes * 8 / this._frag.media / 1000);
        }
        return this._levelKbps();
    }
    if (this._rate.secs >= 5) return Math.round(this._rate.bytes * 8 / this._rate.secs / 1000);
    return this._panelKbps();
};

/* The bitrate the Xtream panel declares for this file, or 0. The fallback
   on pipelines that don't count decoded bytes (webOS's own). */
PlaybackStats.prototype._panelKbps = function () {
    var b = this.info && Number(this.info.bitrate);
    return b > 0 ? Math.round(b) : 0;
};

/* Where each figure comes from on this TV, for GREEN: what the pipeline
   reports decides what can be measured, and a photo of this line says why a
   figure is missing. */
PlaybackStats.prototype._sources = function () {
    var v = this.video;
    if (this._isHls) return "hls.js segments";
    var buffered = false;
    try { buffered = v.buffered.length > 0; } catch (_) {}
    var bytes = this._decodedBytes() >= 0 && this._rate.secs > 0;
    var panel = this._panelKbps();
    return "buffered " + (buffered ? "yes" : "no") +
           "   networkState " + (this._nsSeen ? "yes" : "no (buffer judged)") +
           "   decoded bytes " + (bytes ? "yes" : "no") +
           "   panel bitrate " + (panel ? panel + " kbps" : "none");
};

/* The bitrate the playlist declares for the level playing (auto: the one
   loading), or 0. */
PlaybackStats.prototype._levelKbps = function () {
    try {
        var h = this._hls, i = h.currentLevel;
        if (!(i >= 0)) i = h.loadLevel;
        var lv = h.levels && h.levels[i];
        if (lv && lv.bitrate) return Math.round(lv.bitrate / 1000);
    } catch (_) {}
    return 0;
};

/* Seconds of video downloaded per second while downloading: over the last
   few seconds (`recent`) or the whole stream. 0 when not measurable. */
PlaybackStats.prototype._fillRate = function (recent) {
    if (!recent) return this._fill.ms >= 3000 ? this._fill.media / (this._fill.ms / 1000) : 0;
    var s = this._samples, media = 0, ms = 0;
    for (var i = 1; i < s.length; i++) {
        if (s[i].counts) { media += s[i].end - s[i - 1].end; ms += s[i].t - s[i - 1].t; }
    }
    return ms >= 2000 ? media / (ms / 1000) : 0;
};

/* Download speed in kbps: measured (hls.js) or estimated (native), with the
   ratio to the stream's bitrate — the number that decides it. */
PlaybackStats.prototype._speed = function (recent) {
    var rate = this._bitrateKbps(recent);
    if (this._isHls) {
        var kbps = recent ? this._frag.lastKbps : (this._frag.ms ? Math.round(this._frag.bytes * 8 / this._frag.ms) : 0);
        return { kbps: kbps, ratio: (kbps && rate) ? kbps / rate : 0, measured: true, bitrate: rate };
    }
    var fill = this._fillRate(recent);
    return { kbps: (fill && rate) ? Math.round(fill * rate) : 0, ratio: fill, measured: false, bitrate: rate };
};

function _kbps(n) { return n ? n + " kbps" : "?"; }
function _x(r) { return r ? "×" + r.toFixed(1) : "?"; }

/* Lines for the GREEN overlay. */
PlaybackStats.prototype.lines = function () {
    if (!this._on && !this.info) return [];
    var v = this.video, sp = this._speed(true), all = this._speed(false);
    var ahead = this._bufferedEnd();
    ahead = ahead >= 0 ? Math.max(0, ahead - (v.currentTime || 0)) : -1;
    var net;
    if (sp.measured) {
        var level = this._levelKbps(), est = 0;
        try { est = Math.round(this._hls.bandwidthEstimate / 1000) || 0; } catch (_) {}   // a destroyed hls.js (reconnecting) can throw
        net = "now " + _kbps(sp.kbps) + "   avg " + _kbps(all.kbps) + "   stream " + _kbps(all.bitrate) +
              (level ? " (level " + level + ")" : "") + (est ? "   est " + est + " kbps" : "");
    } else {
        /* No "now" while the buffer is full and nothing downloads — most of
           the time on a fast line — so the average is shown too. */
        var src = sp.bitrate ? (this._rate.secs >= 5 ? "" : " (panel)") : "";
        net = "now " + (sp.kbps ? "≈ " + sp.kbps + " kbps" : (ahead >= 5 ? "idle (buffered)" : "?")) +
              "   avg " + (all.kbps ? "≈ " + all.kbps + " kbps" : "?") + "   stream " + _kbps(sp.bitrate) + src;
    }
    var dropped = this._droppedFrames();
    var stalled = this._stalledMs + (this._stallSince ? Date.now() - this._stallSince : 0);
    return [
        "net     : " + net,
        "speed   : now " + _x(sp.ratio) + "   avg " + _x(all.ratio) + " of the video's speed   " + this._verdict(all.ratio || sp.ratio, dropped),
        "buffer  : " + (ahead < 0 ? "—" : ahead.toFixed(1) + "s ahead"),
        "stalls  : " + this._stalls + " (" + (stalled / 1000).toFixed(1) + "s waiting)   first picture " +
            (this._ttff ? (this._ttff / 1000).toFixed(1) + "s" : "—") + "   dropped " + (dropped < 0 ? "n/a" : dropped),
        "events  : " + (this._events.length ? this._events.slice(-8).join(" · ") : "—"),
        "sources : " + this._sources()
    ];
};

PlaybackStats.prototype._verdict = function (ratio, dropped) {
    if (!ratio) return "";
    /* A live stream on the TV's player arrives only as fast as it is
       broadcast, so ×1.0 is the most it can show — and means it keeps up. */
    var live = !this._isHls && this.info && this.info.kind === "live";
    if (ratio < (live ? 0.9 : 1)) return "→ download slower than the video (network/server)";
    if (ratio < 1.3 && !live) return "→ download barely keeps up";
    if (this._stalls && dropped > 50) return "→ network keeps up; stalls look like decoding";
    return "→ network keeps up";
};

/* One line per stream for Settings → Diagnostics, newest first. */
PlaybackStats.prototype._save = function () {
    if (typeof Store === "undefined" || !this.info) return;
    var all = this._speed(false), dropped = this._droppedFrames();
    var rec = {
        ts: this._t0, key: this.info.key || "", kind: this.info.kind || "",
        engine: this.info.engine || "", format: this.info.format || "",
        ttff: this._ttff, played: Math.round(this._playedMs / 1000),
        stalls: this._stalls, stalled: Math.round(this._stalledMs / 100) / 10,
        kbps: all.kbps, measured: all.measured, bitrate: all.bitrate,
        ratio: all.ratio ? Math.round(all.ratio * 10) / 10 : 0,
        dropped: dropped, end: this._end
    };
    var list = Store.get(PLAYBACK_SESSIONS_KEY, []);
    if (!Array.isArray(list)) list = [];
    list.unshift(rec);
    Store.set(PLAYBACK_SESSIONS_KEY, list.slice(0, PLAYBACK_SESSIONS_MAX));
};

/* A saved summary as one line of text (Settings uses this too). */
PlaybackStats.describe = function (r) {
    var mins = Math.floor((r.played || 0) / 60), secs = (r.played || 0) % 60;
    return [
        (r.key || "?") + " " + (r.kind || "") + " · " + (r.engine || "?") + " " + (r.format || ""),
        "first picture " + (r.ttff ? (r.ttff / 1000).toFixed(1) + "s" : "—"),
        "played " + mins + "m" + (secs < 10 ? "0" : "") + secs + "s",
        "stalls " + (r.stalls || 0) + " (" + (r.stalled || 0) + "s)",
        (r.measured ? "" : "≈") + (r.kbps ? r.kbps + " kbps" : "? kbps") + (r.ratio ? " ×" + r.ratio : "") +
            (r.bitrate ? " of " + r.bitrate + " kbps" : ""),
        "dropped " + (r.dropped < 0 ? "n/a" : r.dropped),
        "end: " + (r.end || "?")
    ].join(" · ");
};
