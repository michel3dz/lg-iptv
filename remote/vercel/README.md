# Vercel front for the relay

webOS 3/4 TVs don't trust the relay's `workers.dev` certificate (Let's Encrypt,
which chains to ISRG Root X1, a root newer than their trust store). `*.vercel.app`
certificates chain to GlobalSign Root CA, which those TVs do trust.

This project holds no code and no data. It is a reverse proxy: every request is
passed to the Cloudflare Worker in `../`, which still stores the sessions.

```bash
cd remote/vercel
npx vercel deploy --prod
```

The TV's address is `REMOTE_BASE_URL` in `js/settings.js`.
