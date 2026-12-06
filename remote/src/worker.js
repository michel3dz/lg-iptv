/* LG IPTV remote setup relay.
 *
 * The TV (js/settings.js) and the phone page (index.html, served at /) swap
 * one config through /api/session, keyed by the 8-character code in the QR:
 *
 *   POST   /api/session?s=CODE&t=ctx   TV → its profiles and categories
 *   GET    /api/session?s=CODE&t=ctx   phone reads them (404 = none sent)
 *   POST   /api/session?s=CODE&t=cfg   phone → the edited profile
 *   GET    /api/session?s=CODE&t=cfg   TV polls for it (404 until saved)
 *   DELETE /api/session?s=CODE         TV wipes both once applied
 *
 * Each code is its own Durable Object, so a write is visible to the next read
 * from anywhere. Whatever happens, an alarm erases a session TTL_MS after its
 * first write: credentials never sit here longer than a setup takes.
 */
import { DurableObject } from 'cloudflare:workers';
import PAGE from './index.html';

const CODE_RE  = /^[A-Z0-9]{6,12}$/;
const MAX_BODY = 1024 * 1024;         // thousands of categories are ~200 KB
const TTL_MS   = 10 * 60 * 1000;      // the TV itself gives up after 4 minutes

const CORS = {
    'Access-Control-Allow-Origin':  '*',   // the TV app runs from file://
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age':       '86400',
};

function json(status, body) {
    return new Response(JSON.stringify(body), {
        status,
        headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
    });
}

function page() {
    return new Response(PAGE, {
        headers: {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            // The code in the URL is the only key to the session: never leak it.
            'Referrer-Policy': 'no-referrer',
            'X-Robots-Tag': 'noindex, nofollow',
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY',
            'Content-Security-Policy':
                "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
                "connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        },
    });
}

async function api(request, env, url) {
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const code = url.searchParams.get('s') || '';
    const kind = url.searchParams.get('t');
    if (!CODE_RE.test(code)) return json(400, { error: 'Invalid session code.' });

    const session = env.SESSIONS.get(env.SESSIONS.idFromName(code));

    if (request.method === 'DELETE') {
        await session.clear();
        return json(200, { ok: true });
    }
    if (kind !== 'ctx' && kind !== 'cfg') return json(400, { error: 'Invalid type.' });

    if (request.method === 'GET') {
        const stored = await session.read(kind);
        if (stored === null) return json(404, { error: 'Not found.' });
        return new Response(stored, {
            headers: { ...CORS, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        });
    }

    if (request.method === 'POST') {
        if (Number(request.headers.get('Content-Length') || 0) > MAX_BODY) return json(413, { error: 'Too large.' });
        const bytes = await request.arrayBuffer();
        if (bytes.byteLength > MAX_BODY) return json(413, { error: 'Too large.' });
        const text = new TextDecoder().decode(bytes);
        let value;
        try { value = JSON.parse(text); } catch (e) { value = null; }
        if (!value || typeof value !== 'object' || Array.isArray(value)) return json(400, { error: 'Invalid JSON.' });
        await session.write(kind, text);
        return json(200, { ok: true });
    }

    return json(405, { error: 'Method not allowed.' });
}

export default {
    async fetch(request, env) {
        const url = new URL(request.url);
        if (url.pathname === '/api/session') return api(request, env, url);
        if (url.pathname === '/' && (request.method === 'GET' || request.method === 'HEAD')) return page();
        return new Response('Not found', { status: 404, headers: { 'Content-Type': 'text/plain' } });
    },
};

export class Session extends DurableObject {
    async read(kind) {
        const value = await this.ctx.storage.get(kind);
        return value === undefined ? null : value;
    }

    async write(kind, text) {
        await this.ctx.storage.put(kind, text);
        // Expiry counts from the first write; later writes don't extend it.
        if ((await this.ctx.storage.getAlarm()) === null) {
            await this.ctx.storage.setAlarm(Date.now() + TTL_MS);
        }
    }

    async clear() {
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
    }

    async alarm() {
        await this.ctx.storage.deleteAll();
    }
}
