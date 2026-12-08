# LG-IPTV for webOS 3

IPTV player for LG webOS TVs (Xtream Codes and M3U), fixed for older sets on **webOS 3.x**.
Tested on an LG 49UJ6565 (webOS 3.5) with Xtream Codes. M3U is untested on that TV.

> 🇧🇷 Player IPTV para TVs LG webOS antigas (webOS 3.x). Testado na LG 49UJ6565 com Xtream Codes.

No IPTV service is included. You need your own.

## Install

Download the `.ipk` from [Releases](https://github.com/michel3dz/lg-iptv/releases/latest), then either:

- **Dev Mode:** turn on Developer Mode on the TV (Developer Mode app from the LG Content Store), connect
  [webOS Dev Manager](https://github.com/webosbrew/dev-manager-desktop) and click **Install App**.
- **Homebrew Channel:** add this repository and install from there:
  `https://raw.githubusercontent.com/michel3dz/lg-iptv/main/webosbrew/index.json`

Updates are offered inside the app. It installs over the original app (same id, `com.sharktie.iptv`).

## Set up

1. **Settings → Profiles → + New Profile**, choose Xtream (server, username, password) or M3U (playlist URL).
2. **Save & Connect.**

Typing on the TV is slow: scan the QR code in **Settings** with your phone, fill in the profile there and tap **Save to TV**.

## Playback

- **Movies and series** always play the original file on the TV's own player.
- **Live TV** (and catch-up): pick the player and format in **Settings → Player**. If a channel doesn't open, try another option there.
- **GREEN** button in the player: diagnostics, including download speed against the video's bitrate.
  Below ×1.0 the network or server is too slow; at ×1.0 or above the network keeps up, so stutter comes from the TV.

## Development

```bash
npm ci
npm run build            # js/ and assets/*.css → dist/ (Chrome 38 target)
node tools/stage-app.js  # runtime files only, into build/app
```

Pushing to `main` builds and publishes a release (GitHub Actions).

## Credits

Fork of [sharktie/lg-iptv](https://github.com/sharktie/lg-iptv): the app is the work of **sharktie**. This fork adds the webOS 3 fixes.
Report problems with this build in this repository's [Issues](https://github.com/michel3dz/lg-iptv/issues), not upstream.
