# LG-IPTV — webOS 3 fix

A fast, lightweight IPTV player for LG webOS TVs, with fixes for **webOS 3.x**.

> ✅ **Working 100% on the LG 49UJ6565 (webOS 3.5) with Xtream Codes:** every
> feature (Live TV and EPG, catch-up, multiview, movies, series, search,
> favourites, subtitles, phone setup by QR code, in-app updates) confirmed by
> the maintainer on the real TV, as of v1.0.43. M3U playlists haven't been
> tested on this TV yet.

> 🇧🇷 Player IPTV para TVs LG webOS, com correções para **webOS 3.x**.
> **Funcionando 100% na LG 49UJ6565 (webOS 3.5) com Xtream Codes**: todas as
> funções testadas na TV real (v1.0.43). Também suporta M3U (ainda não testado
> nessa TV).

- [What this fork fixes](#what-this-fork-fixes)
- [Features](#features)
- [Installation](#installation)
- [Configuration](#configuration)
- [Development](#development)
- [Credits](#credits)
- [Support](#support)

---

## What this fork fixes

On webOS 3.x the official build is unusable: the Settings screen shows only
its tab strip, so no profile can be created. This fork fixes that and more.

| Problem on webOS 3.x | Fix |
| --- | --- |
| Settings showed only the tabs, no profile editor | The Settings panels no longer collapse to 0 px |
| Profile fields overlapped each other | Fields keep their height and the panel scrolls |
| Home hid the Catch-up and Settings tiles | The tile column no longer shrinks to 0 px |
| Icons rendered as empty boxes (no emoji font) | All icons are inline SVG |
| Catch-up showed an empty bar behind its message | Hidden elements now stay hidden |
| The TV restarted the app in VOD and in search (out of memory) | Posters load only near the screen; the search index is built one category at a time |
| Arrows, play icons and check marks showed as boxes | Drawn as SVG instead of font symbols |
| Phone setup by QR code failed ("Network request failed") | The relay is reached through a certificate the TV trusts |
| Series: keys seemed ignored, episodes couldn't be selected or played | Simpler remote navigation and one repaint per key press |
| Play took a few seconds to open the player | The player opens at once |
| Series stuttered while playing | The VOD player was rewritten as one small script that makes no extra requests while the video starts |

It is also much lighter:

| | Official | This fork |
| --- | --- | --- |
| `.ipk` download | ~10 MB | **~0.3 MB** |
| Installed on the TV | ~35 MB | **~1 MB** |

The official package shipped build tooling (`node_modules`) and the git
history to the TV. Only runtime files are packaged now, and the JS/CSS is
compacted.

In-app updates and the Homebrew repository point at this fork, so the TV is
never "updated" back to a build without these fixes. The app id is unchanged
(`com.sharktie.iptv`), so this build installs over the original.

---

## Features

- Xtream Codes API and M3U / M3U8 playlists
- Live TV with EPG timeline, favourites (channels or whole categories) and catch-up
- Multiview: up to four live channels at once, one audio (BLUE button)
- VOD and series browser with resume, search, Next episode, audio tracks and subtitles
- Remote-friendly UI, no ads, no bundled channels

No IPTV service is included. You need your own.

---

## Installation

### Option 1: Manual install (Dev Mode)

1. Download the latest `.ipk` from
   [Releases](https://github.com/michel3dz/lg-iptv/releases/latest).
2. [Enable Developer Mode](#enable-developer-mode) on the TV.
3. Install [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop)
   on your computer and connect it to the TV.
4. Click **Install App** and select the `.ipk`.

### Option 2: Homebrew Channel

Add this repository in Homebrew Channel, then install the app:

```
https://raw.githubusercontent.com/michel3dz/lg-iptv/main/webosbrew/index.json
```

### Enable Developer Mode

1. Install the **Developer Mode** app from the LG Content Store.
2. Sign in with an [LG Developer](https://webostv.developer.lge.com/) account.
3. Turn **Developer Mode** on. The TV reboots.
4. Reopen the app and note the TV's IP address.
5. Add the TV in Dev Manager using that IP.

---

## Configuration

1. Open the app and go to **Settings → Profiles → + New Profile**.
2. Choose **Xtream** (username, password, server URL) or **M3U** (playlist URL).
3. Optionally set an XMLTV EPG URL.
4. Press **Save & Connect**. Channels load automatically.

### From your phone

Typing long URLs with the TV remote is slow. In **Settings**, scan the QR code
with your phone, fill in the profile (and switch off categories you don't want),
then tap **Save to TV**. The TV applies it within a few seconds.

The QR page is a small relay this fork runs on Cloudflare's free plan
([`remote/`](remote/)). The relay forgets each session as soon as the TV
receives it, and always within 10 minutes. The TV reaches it through
`lg-iptv-remote.vercel.app` ([`remote/vercel/`](remote/vercel/)), a plain proxy:
older TVs don't trust the certificate of Cloudflare's `workers.dev` address,
but do trust Vercel's.

### Language

The interface is in English, Spanish, Brazilian Portuguese, Turkish, Russian
and Hindi. By default it follows the TV's language, and falls back to English
when the TV uses a language the app doesn't have. To pick one yourself, open
**Settings → Display → Language**.

Hindi needs a Devanagari font on the TV. Sets sold in India have one; others may
show boxes instead of text.

---

## Development

Sources live in `js/` and `assets/*.css`. The pages only load the build output
in `dist/`.

```bash
npm ci
npm run build            # js/ → dist/js (Babel, Chrome 38), assets/*.css → dist/css
node tools/stage-app.js  # copies only the runtime files into build/app
```

Pushing to `main` runs GitHub Actions, which bumps the version, builds,
packages `build/app` with `ares-package` and publishes a release with the
`.ipk` and `manifest.json`.

### Project layout

| Path | Contents |
| --- | --- |
| `assets/boot.js` | Runs first on every page: platform detection and UI scale, before first paint. Not built by Babel. |
| `assets/*.css` | Stylesheet sources, built into `dist/css/` by `tools/build-css.js`. |
| `js/polyfills.js` | Shims for webOS 3/4/5 (fetch, AbortController, `Array.from`, …). Loads first. |
| `js/core/` | `store` (localStorage), `net` (HTTP), `dom` (focus, key codes), `config` (profiles, Xtream URLs). |
| `js/data/` | Provider clients: `xtream`, `m3u`, `subtitles`, `favourites`. |
| `js/player/` | Live TV player: codecs, engine preferences, the tiered `IPTVPlayer`. |
| `js/player-vod.js` | The whole VOD / catch-up player, in one file. |
| `js/livetv/` | Live TV: state, EPG, channels, sidebar, PiP, multiview. |
| `js/*.js` | One entry script per page: `app` (Live TV), `vod`, `catchup`, `settings`, `home`. |
| `assets/i18n.js`, `assets/locales/` | Translations: one file per language, keyed like `livetv.now`. `en.js` is the reference. |
| `tools/check-i18n.js` | Run by `npm run build`: fails on missing keys or mismatched `{placeholders}`. |
| `tools/build-css.js` | Resolves `var()`, adds `-webkit-` prefixes and flex-`gap` fallbacks, minifies. |
| `tools/stage-app.js` | Allow-list of runtime files for the `.ipk`. |

Script order in each page is a dependency chain. The HTML comments say which.

### Adding a language

1. Copy `assets/locales/es.js` to `assets/locales/<code>.js` (for example
   `fr.js`), change `I18n.add('es', …)` to the new code and translate the values.
   Keep the keys and the `{placeholders}`.
2. In `assets/i18n.js`, add the code and its native name to `SUPPORTED`, and
   `fr: 'fr'` to `BASE_LANG`, so regional variants like `fr-CA` find it.
3. Run `npm run build`. `tools/check-i18n.js` lists anything missing.

### webOS notes

- **Chromium 38 (webOS 3)** has no CSS custom properties, no flex `gap` and no
  `min-height/min-width: auto` on flex items. `build-css.js` handles the first
  two. For the third, give scrolling containers a real height and set
  `flex-shrink: 0` on their children, or they collapse or overlap.
- **No emoji font on webOS 3.** Use the inline SVG `.ico` icons
  (`assets/base.css`) for anything visible.
- **Never use the native Fullscreen API.** It breaks video on webOS 5.40.
  Fullscreen is a CSS overlay.
- **On Chromium ≤ 68 video is a hardware overlay plane.** It cannot be rounded,
  clipped or composited, or it shows nothing while audio plays. See
  `html.plat-video-plane` in `assets/player.css`.
- **No console on a retail TV.** Use Settings → Diagnostics.

---

## Credits

This is a fork of **[sharktie/lg-iptv](https://github.com/sharktie/lg-iptv)**.
The app and all its features are the work of its original author, **sharktie**.
This fork only adds the webOS 3.x fixes and packaging changes listed above.

## Support

The original author does not support this fork. Please report problems with
this build in this repository's
[Issues](https://github.com/michel3dz/lg-iptv/issues), not upstream.
