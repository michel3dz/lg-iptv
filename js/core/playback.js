/* core/playback.js — how streams are played, as the user set it in Settings →
 * Player. Exposes window.Playback.
 *
 * Two choices, both for live channels and catch-up (a catch-up programme is a
 * recording of a live channel):
 *   format   what the server sends: HLS (.m3u8) or MPEG-TS (.ts). Owned by
 *            core/config.js, because it is part of the stream URL.
 *   player   what plays it: the TV's own decoder ("native") or hls.js.
 *            hls.js only plays HLS; any other stream is played by the TV.
 * Movies and series always play the original file with the TV's decoder: there
 * is nothing to choose.
 *
 * Nothing here is ever changed by the app on its own. There is no "try the
 * next player" and no remembering what worked: a stream plays the way it is
 * set, or it shows an error that says where to change it.
 *
 * Settings are versioned (KEY_VERSION). migrate() runs the steps a TV has not
 * run yet, in order, once each, on whatever page loads first after an update.
 *
 * ES5 — Babel target is Chrome 38. Loaded after core/config.js on every page. */
window.Playback = (function () {
    'use strict';

    var KEY_PLAYER  = 'iptv_player_live';      // 'native' | 'hls' (unset = native)
    var KEY_VERSION = 'iptv_settings_v';
    var VERSION     = 2;

    var PLAYERS = ['native', 'hls'];
    var LABELS  = { native: 'Native', hls: 'HLS.js' };
    var DEFAULT_PLAYER = 'native';

    function livePlayer() {
        var v = Store.getRaw(KEY_PLAYER, '');
        return PLAYERS.indexOf(v) !== -1 ? v : DEFAULT_PLAYER;
    }
    function setLivePlayer(v) {
        if (PLAYERS.indexOf(v) !== -1) Store.setRaw(KEY_PLAYER, v);
    }

    /* ── Migration ────────────────────────────────────────────────────────── */

    /* Version 2 (1.0.51): no fallback between players.

       Up to 1.0.50 a stream was tried with each player in turn, and the one
       that played was saved as the setting, per content type, plus a memory
       per title and a hint for live channels. Only what the USER chose is
       kept now:
         • live player: a value picked by hand stays. "Native TS" was really a
           format, so it becomes format = MPEG-TS with the TV's player. A value
           the app saved itself (it matches the learned record), "auto", and the
           old "use the last one" all go back to the default.
         • movies/series player: removed — they always play natively.
         • everything the app learned on its own is deleted.
       Before 1.0.50 the choice was one key for both kinds (iptv_default_player);
       it is read as the live choice when the newer key was never written. */
    function toV2() {
        var learned = Store.get('iptv_player_learned', null);
        var learnedLive = learned && learned.live && learned.live.to;

        var v = Store.getRaw(KEY_PLAYER, '');
        var fromLegacy = false;
        if (!v) { v = Store.getRaw('iptv_default_player', ''); fromLegacy = true; }
        if (!fromLegacy && learnedLive && learnedLive === v) v = '';   // saved by the app, not the user

        Store.remove(KEY_PLAYER);
        if (v === 'native' || v === 'hls') {
            setLivePlayer(v);
        } else if (v === 'ts') {
            Config.setLiveFormat('ts');
            setLivePlayer('native');
        }

        Store.removeAll([
            'iptv_player_vod', 'iptv_player_learned', 'iptv_engine_memory',
            'iptv_live_engine_hint', 'iptv_default_player', 'iptv_last_player'
        ]);
    }

    var STEPS = { 2: toV2 };

    function migrate() {
        var from = parseInt(Store.getRaw(KEY_VERSION, '1'), 10) || 1;
        if (from >= VERSION) return;
        for (var n = from + 1; n <= VERSION; n++) {
            try { if (STEPS[n]) STEPS[n](); } catch (e) {}
            Store.setRaw(KEY_VERSION, String(n));
        }
    }

    migrate();

    return {
        PLAYERS: PLAYERS, LABELS: LABELS, DEFAULT_PLAYER: DEFAULT_PLAYER,
        livePlayer: livePlayer, setLivePlayer: setLivePlayer,
        VERSION: VERSION, migrate: migrate
    };
}());
