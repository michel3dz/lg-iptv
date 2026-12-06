# LG-IPTV
A fast, lightweight IPTV player built for webOS TVs by LG.

> **This is a fork of [sharktie/lg-iptv](https://github.com/sharktie/lg-iptv)**
> with fixes for **webOS 3.x** TVs (Chromium 38), tested against the
> **LG 49UJ6565** (webOS 3.5). All credit for the app goes to the original
> author. Releases here are built from this fork's `main`.
>
> **What this fork changes**
> - **Settings rendered as a bare tab strip on webOS 3** — the profile editor
>   and every panel collapsed to 0 px, so no profile could be created. Old
>   flexbox has no `min-height/min-width: auto`; the modal now has an explicit
>   height and column children no longer shrink or overlap.
> - **Home screen hid Catch-up and Settings** — the small-tile column shrank
>   to 0 px wide on Chromium 38.
> - **Emoji icons showed as empty boxes** — webOS 3 has no emoji font; all UI
>   icons are now inline SVG.
> - **`[hidden]` elements stayed visible** where an id rule set `display`
>   (Catch-up showed an empty day-tab bar behind its placeholder).
> - **~35x smaller install** — the official `.ipk` shipped `node_modules`
>   (Babel) and the `.git` history to the TV (~35 MB installed). Only runtime
>   files are packaged now (~1 MB), and the shipped JS/CSS is compacted.
> - In-app updates and the Homebrew repo point at this fork, so the TV is not
>   "updated" back to a build without the fixes.
>
> 🇧🇷 *Fork com correções para TVs LG webOS 3.x (testado na 49UJ6565): a tela
> de Settings/perfis não aparecia, a Home escondia Catch-up/Settings e os
> ícones viravam quadrados. O `.ipk` também ficou ~35x menor.*

## Features
- Fast and lightweight IPTV client for webOS
- Supports M3U playlists and Xtream Codes API
- Live TV with EPG timeline, favourites, favourite whole categories, and catch-up
- Multiview — up to four live channels at once, one audio (BLUE button)
- VOD and series browser with resume, search and OpenSubtitles lookup
- Clean and remote-friendly UI
- No ads, no bundled channels
- Auto-update support via Homebrew
- Manual Dev Mode sideloading supported

## Installation

### Option 1 — Install via Homebrew (Recommended)

Add the repository:
```
https://raw.githubusercontent.com/michel3dz/lg-iptv/main/webosbrew/index.json
```
Install the app


---

### Option 2 — Manual Installation (Dev Mode)

1. Download the latest `.ipk` file:  
   https://github.com/michel3dz/lg-iptv/releases/latest
2. Enable Developer Mode on your LG TV.
3. Install webOS Dev Manager on your computer:  
   https://github.com/webosbrew/dev-manager-desktop
4. Connect to your TV via Dev Manager.
5. Click “Install App” and select the `.ipk` file.

---

## How to Enable Developer Mode on Your LG TV

1. Open LG Content Store → install **Developer Mode** app.  
2. Sign in with your LG Developer account:  
   https://webostv.developer.lge.com/
3. Open the app → enable **Developer Mode** → TV reboots.
4. Reopen Developer Mode → note your TV’s IP.
5. Open Dev Manager → add your TV using that IP.
6. You can now sideload apps.

---

## Configuration
1. Launch LG-IPTV.
2. Enter your M3U URL or Xtream login.
3. Channels load automatically.

(No IPTV service included — you must provide your own.)

---

## Supported IPTV Formats
- M3U / M3U8
- Xtream Codes API

---

## Development

Source lives in `js/` and `assets/*.css`; the build writes `dist/js/` (Babel,
target Chrome 38 — webOS 3.0) and `dist/css/` (`tools/build-css.js`). The pages
load `dist/`, never the sources directly.

```bash
npm ci
npm run build      # Babel js/ → dist/js, then assets/*.css → dist/css
node tools/stage-app.js   # copies only the runtime files into build/app
```

The `.ipk` is packaged from `build/app` (`ares-package --no-minify build/app`),
never from the repo root: `ares-package` does not read any ignore file, so the
root would ship `node_modules` and `.git` to the TV.

`tools/build-css.js` is what makes the stylesheets work on old TVs: every
declaration that uses `var(--…)` gets a resolved copy in front of it (webOS 3
has no custom properties — without this the whole UI renders black on black),
flexbox/animation properties get `-webkit-` copies for the WebKit-based webOS
1/2, and every flex `gap` gets a margin fallback under `html.no-flex-gap`
(gap on flex containers needs Chromium 84; `assets/boot.js` sets the class).
Edit `assets/*.css`, then rebuild.

### Layout

| Path | What lives there |
| --- | --- |
| `assets/boot.js` | Blocking, in every page's `<head>`. Detects the TV's video pipeline and flex-gap support and applies the interface scale *before first paint* — all wrong if they happen a frame late. Not part of the Babel build. |
| `assets/*.css` | Stylesheet sources. Built into `dist/css/` by `tools/build-css.js`; the pages load the built copies. |
| `js/polyfills.js` | Feature-detected shims for webOS 3/4/5 (fetch, AbortController, `Array.from`, `Element.closest`, …). Loads first on every page. |
| `js/core/` | `store` (all localStorage), `net` (all HTTP), `dom` (elements, focus ring, key codes), `config` (profiles + every Xtream URL). |
| `js/data/` | Provider clients and data shaping: `xtream`, `m3u`, `subtitles`, `favourites`. |
| `js/player/` | `codecs` (naming + error text), `preferences` (which engine to try first), `engine` (the tiered `IPTVPlayer`). |
| `js/livetv/` | `state`, `epg`, `channels`, `sidebar`, `pip`, `multiview`. |
| `js/app.js` | Live TV startup and boot. Other pages have one file each: `vod`, `catchup`, `settings`, `home`. |

Script order in each page is a dependency chain, not a preference — the
comments in the HTML say which.

### Notes for webOS

- **Never use the native Fullscreen API.** webOS 5.40 mis-renders it, and
  Chromium's `:fullscreen` UA style forces `transform: none`, which rebuilds the
  video's compositing layer mid-play and resets the TV's decoder. Fullscreen is
  a CSS overlay that changes position and size only.
- **On Chromium ≤ 68 the video is a hardware overlay plane**, not composited
  content. It cannot be rounded, clipped, or pulled into an ancestor's layer —
  do any of those and it silently shows nothing while the audio plays.
  `assets/boot.js` stamps `html.plat-video-plane` for this; see the video-plane
  block in `assets/player.css`.
- **There is no console on a retail TV.** Anything worth debugging is reported
  in Settings → Diagnostics instead.
- **Chromium 38 flexbox has no `min-height/min-width: auto`.** Flex items shrink
  below their content instead of overflowing, and a `flex: 1` item in a column
  with no definite height collapses to 0 px. Give scrolling containers a real
  height and pin `flex-shrink: 0` on their children.
- **No emoji font on webOS 3.** Use the inline SVG `.ico` icons (see
  `assets/base.css`), never emoji, for anything visible.

## Repository
https://github.com/michel3dz/lg-iptv (fork of https://github.com/sharktie/lg-iptv)

## Community / Support
Discord: https://discord.gg/2UmPGtWcMX
