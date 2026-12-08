/* player/preferences.js — which playback engine to try first.
 *
 * The player has three tiers (native / hls.js / native-on-TS) and normally
 * walks them in order. Two things reorder that walk, and both are ordering
 * HINTS only — every other tier is still tried if the preferred one fails, so a
 * stale preference can never dead-end playback on the error banner:
 *
 *   the global default   Settings -> Player. A blunt instrument for a TV where
 *                        one engine is reliably better.
 *   per-content memory   whatever actually reached 'playing' for THIS channel
 *                        or title last time. Beats the global default, because
 *                        a 4K/HEVC channel that only works on one tier
 *                        shouldn't cost two failed attempts every single time
 *                        it's opened.
 *
 * Kept as module-level values rather than static class fields, which are ES2022
 * and would need another Babel plugin on top of the Chrome 38 target.
 */

/* ── Engine preference (Settings → Player) ───────────────────────────────────
   One setting for live channels and one for everything else (movies, series,
   catch-up): a TV can be fine on native for live TS and need HLS.js for a
   panel's MKV episodes, and one shouldn't overwrite the other.

   The player also WRITES these: when the engine that was tried first fails and
   another one plays, the one that played becomes the setting (see _learnEngine),
   so the next stream starts there instead of sitting through the same error
   and watchdog delay every time. Picking an engine in Settings overrides it.

   Kept as plain module-level values rather than static class fields, which are
   ES2022 and would need an extra Babel plugin on top of the Chrome 38 target. */
var PLAYER_PREF_KEY  = "iptv_default_player";   // pre-1.0.50 single setting; read once as the starting value
var PLAYER_LAST_KEY  = "iptv_last_player";      // pre-1.0.50 'last used' (RED); same
var PLAYER_TYPE_KEYS = { live: "iptv_player_live", vod: "iptv_player_vod" };   // 'auto'|'native'|'hls'|'ts'
var PLAYER_LEARNED_KEY = "iptv_player_learned"; // { live|vod: { from, to, ts } } — why Settings shows what it shows
var PLAYER_MEM_KEY   = "iptv_engine_memory";    // { contentKey: kind }
var PLAYER_ENGINES   = ["native", "hls", "ts"];
var PLAYER_LABELS    = { native: "Native", hls: "HLS.js", ts: "Native TS" };
var PLAYER_MEM_MAX   = 200;                     // entries before pruning oldest

/* "live" for channels (content key ch:…), "vod" for everything else. */
function _playerType(key) {
    return String(key || "").indexOf("ch:") === 0 ? "live" : "vod";
}

/* ── Per-content engine memory ───────────────────────────────────────────────
   A channel that only plays on HLS shouldn't cost two failed tiers every single
   time it's opened. Whenever playback actually reaches 'playing', the engine
   that worked is recorded against the content key, and the next play of that
   same content starts there. Purely an ordering hint — every other tier is
   still tried if the remembered one stops working. */
function _engineMemory() {
    try { return JSON.parse(localStorage.getItem(PLAYER_MEM_KEY) || "{}") || {}; }
    catch (_) { return {}; }
}

function _rememberEngine(key, kind) {
    if (!key || PLAYER_ENGINES.indexOf(kind) === -1) return;
    try {
        var mem = _engineMemory();
        if (mem[key] === kind) return;                  // no write, no churn
        delete mem[key];                                // re-insert so it's newest
        mem[key] = kind;
        var keys = Object.keys(mem);
        // String keys enumerate in insertion order, so the front is the oldest.
        for (var i = 0; keys.length - i > PLAYER_MEM_MAX; i++) delete mem[keys[i]];
        localStorage.setItem(PLAYER_MEM_KEY, JSON.stringify(mem));
    } catch (_) {}
}

function _recalledEngine(key) {
    if (!key) return "";
    var kind = _engineMemory()[key];
    return PLAYER_ENGINES.indexOf(kind) !== -1 ? kind : "";
}

/* ── Per-title audio & subtitle memory ───────────────────────────────────────
   Track choices used to be remembered once, globally: one "preferred subtitle"
   and one "preferred audio language" for the whole app. That is the wrong shape
   for a library. A dubbed film and a subtitled one want opposite settings, and
   an anime episode with a Japanese track and English signs has nothing in
   common with the English-language film watched before it — so every title
   silently inherited the last one's choice, and turning subtitles off for one
   film turned them off for everything.

   So the choice is now keyed by TITLE (`m:<id>` / `e:<id>` — the same key
   Continue Watching uses), which is what makes "this series always in Japanese
   with subs" stick per series while leaving everything else alone.

   The old global keys are kept as a FALLBACK rather than dropped, and are still
   written on every pick. That is deliberate and not just migration cover: a
   title played for the first time has no memory of its own, and starting it
   from what the user reaches for everywhere else is a much better guess than
   starting it from the stream default. Per-title memory wins whenever it
   exists; the global is only consulted when it doesn't.

   ES5, and read defensively — a corrupt or full localStorage must degrade to
   "no memory", never to a player that won't start. */
var TRACK_MEM_KEY   = "vod_track_prefs";        // { contentKey: { sub, audio } }
var TRACK_SUB_KEY   = "vod_subs_pref";          // global fallback — subtitle label
var TRACK_AUDIO_KEY = "vod_audio_pref";         // global fallback — audio language
var TRACK_MEM_MAX   = 200;

function _trackMemory() {
    try { return JSON.parse(localStorage.getItem(TRACK_MEM_KEY) || "{}") || {}; }
    catch (_) { return {}; }
}

/* `what` is "sub" or "audio". Returns "" when nothing is remembered, which
   callers must treat as "leave the stream's own default alone" — never as a
   reason to guess. */
function _recalledTrack(key, what) {
    if (key) {
        var rec = _trackMemory()[key];
        if (rec && rec[what]) return String(rec[what]);
    }
    try {
        return localStorage.getItem(what === "sub" ? TRACK_SUB_KEY : TRACK_AUDIO_KEY) || "";
    } catch (_) { return ""; }
}

function _rememberTrack(key, what, value) {
    value = String(value === undefined || value === null ? "" : value);
    try {
        localStorage.setItem(what === "sub" ? TRACK_SUB_KEY : TRACK_AUDIO_KEY, value);
    } catch (_) {}
    if (!key) return;
    try {
        var mem = _trackMemory();
        var rec = mem[key] || {};
        if (rec[what] === value) return;                // no write, no churn
        rec[what] = value;
        delete mem[key];                                // re-insert so it's newest
        mem[key] = rec;
        var keys = Object.keys(mem);
        // String keys enumerate in insertion order, so the front is the oldest.
        for (var i = 0; keys.length - i > TRACK_MEM_MAX; i++) delete mem[keys[i]];
        localStorage.setItem(TRACK_MEM_KEY, JSON.stringify(mem));
    } catch (_) {}
}

/* ── Learned engine for live channels ────────────────────────────────────────
   Set by the engine when the native player froze on a live channel and HLS.js
   then carried that channel cleanly for a couple of minutes (see
   LIVE_HINT_AFTER_MS in player/engine.js). Without it, every channel the user
   had never opened would start native and freeze once before being rescued.
   Only consulted for live channels with no memory of their own and no engine
   chosen in Settings; choosing one there clears it. */
var PLAYER_LIVE_HINT_KEY = "iptv_live_engine_hint";

function _liveEngineHint() {
    var v;
    try { v = localStorage.getItem(PLAYER_LIVE_HINT_KEY) || ""; } catch (_) { return ""; }
    return PLAYER_ENGINES.indexOf(v) !== -1 ? v : "";
}

function _rememberLiveEngine(kind) {
    if (PLAYER_ENGINES.indexOf(kind) === -1) return;
    try { localStorage.setItem(PLAYER_LIVE_HINT_KEY, kind); } catch (_) {}
}

/* The old single setting, as a starting value for TVs upgrading from it. */
function _legacyPreferred() {
    var pref, last;
    try {
        pref = localStorage.getItem(PLAYER_PREF_KEY) || "auto";
        last = localStorage.getItem(PLAYER_LAST_KEY) || "";
    } catch (_) { return "auto"; }
    if (pref === "last") return PLAYER_ENGINES.indexOf(last) !== -1 ? last : "auto";
    return PLAYER_ENGINES.indexOf(pref) !== -1 ? pref : "auto";
}

/* The stored choice for `type` ('live' | 'vod'): 'auto' | 'native' | 'hls' | 'ts'.
   Settings reads it through the same function so the two never disagree. */
function _engineSetting(type) {
    var v = null;
    try { v = localStorage.getItem(PLAYER_TYPE_KEYS[type] || PLAYER_TYPE_KEYS.vod); } catch (_) {}
    if (v === null) v = _legacyPreferred();
    return PLAYER_ENGINES.indexOf(v) !== -1 ? v : "auto";
}

function _setEngineSetting(type, value) {
    try { localStorage.setItem(PLAYER_TYPE_KEYS[type] || PLAYER_TYPE_KEYS.vod, value); } catch (_) {}
}

/* Resolves to a `kind` to try first, or "" for the automatic order
   (native → hls → ts). */
function _preferredEngine(type) {
    var v = _engineSetting(type || "vod");
    return v === "auto" ? "" : v;
}

/* The engine tried first failed and `to` played: make `to` the setting, and
   note why, so Settings can say it was chosen automatically. */
function _learnEngine(type, from, to) {
    if (PLAYER_ENGINES.indexOf(to) === -1) return;
    _setEngineSetting(type, to);
    try {
        var rec = JSON.parse(localStorage.getItem(PLAYER_LEARNED_KEY) || "{}") || {};
        rec[type] = { from: from, to: to, ts: Date.now() };
        localStorage.setItem(PLAYER_LEARNED_KEY, JSON.stringify(rec));
    } catch (_) {}
}

/* ── One-time repair (1.0.51) ────────────────────────────────────────────────
   Up to 1.0.50 a movie or episode whose native start merely took longer than
   12s fell through to HLS.js, and HLS.js was then saved as the VOD player —
   for that title and for everything after it. On an Xtream panel that means
   the panel's on-the-fly HLS conversion with a 24s buffer: series that keep
   stopping however fast the connection is. Undo exactly that, once: the VOD
   setting goes back to automatic when HLS.js got there by being LEARNED (a
   choice made by hand in Settings has no learned record and is kept), and the
   per-title memories that point at HLS.js are dropped. Live channels are not
   touched. */
(function _repairLearnedVodHls() {
    var FLAG = "iptv_fix_vod_hls_1051";
    try {
        if (localStorage.getItem(FLAG)) return;
        localStorage.setItem(FLAG, "1");

        var rec = JSON.parse(localStorage.getItem(PLAYER_LEARNED_KEY) || "{}") || {};
        var vodSet = localStorage.getItem(PLAYER_TYPE_KEYS.vod);
        if (rec.vod && rec.vod.to === "hls" && vodSet === "hls") {
            localStorage.setItem(PLAYER_TYPE_KEYS.vod, "auto");
            delete rec.vod;
            localStorage.setItem(PLAYER_LEARNED_KEY, JSON.stringify(rec));
        } else if (vodSet === null && localStorage.getItem(PLAYER_PREF_KEY) === "last" &&
                   localStorage.getItem(PLAYER_LAST_KEY) === "hls") {
            /* Pre-1.0.50 "use the last engine", where the last one was HLS.js
               because RED was pressed once — not a choice for every title. */
            localStorage.setItem(PLAYER_TYPE_KEYS.vod, "auto");
        }

        var mem = _engineMemory(), changed = false;
        for (var k in mem) {
            if (Object.prototype.hasOwnProperty.call(mem, k) &&
                _playerType(k) === "vod" && mem[k] === "hls") { delete mem[k]; changed = true; }
        }
        if (changed) localStorage.setItem(PLAYER_MEM_KEY, JSON.stringify(mem));
    } catch (_) {}
}());
