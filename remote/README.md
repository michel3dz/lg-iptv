# remote/: phone setup relay

The page the TV's QR code opens, plus the small API the TV and the phone use to
swap one config. It is one Cloudflare Worker with a Durable Object per session
code. It runs on the **Workers Free** plan: no card, 100k requests a day,
and one setup takes about 80.

- `src/worker.js`: the API (`/api/session`) and the expiry (10 minutes after
  the first write, or as soon as the TV has applied it)
- `src/index.html`: the phone page (English, Portuguese, Spanish)

The TV side is `js/settings.js` (`REMOTE_BASE_URL`).

## Deploy your own

```sh
cd remote
npm install
npx wrangler login      # free Cloudflare account
npx wrangler deploy     # prints https://lg-iptv-remote.<you>.workers.dev
```

Then set `REMOTE_BASE_URL` in `js/settings.js` to that address.

## Run locally

```sh
npx wrangler dev
```

On Windows, local Durable Objects fail to start when the project path contains
a space. If that happens, add `--persist-to C:/wrangler-state` (any folder
whose path has no spaces).
