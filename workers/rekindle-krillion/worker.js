// Krillion daily-dive relay, hosted on the ReKindle Social Cloudflare account.
//
// Why a Worker on the social account instead of a Pages Function on the main
// account: krillion.html makes one request to open a dive and one per guess
// (Krillion grades each answer server-side), so a popular launch could add
// ~10k Pages Function invocations/day to an account whose 100k/day allowance is
// shared with every other /api/* feature. The social account has its own
// 100k/day budget; if this relay ever exhausts it, only Krillion breaks.
//
// krillion.io's daily game is a Next.js app backed by an undocumented JSON API:
//
//   GET  https://krillion.io/api/today      -> { date, dayNumber, resetsAt, prompts[7] }
//   POST https://krillion.io/api/submit     -> { accepted, tier, score, answer, ... }
//        body: { date, promptId, answer, playerId, previewCorrection? }
//
// Their API sends no Access-Control-Allow-Origin (verified 2026-12-08), so the
// Kindle browser cannot call it directly; this Worker is the only transport.
//
// Design notes
//  * The upstream paths are fixed here; no caller-supplied URL is ever fetched.
//  * GET /api/today is cached on `caches.default` for 60s (upstream's own
//    max-age), so one fetch serves every reader in a colo.
//  * POST /api/submit is never cached. A per-isolate token bucket is a cheap
//    abuse guard (Workers have no shared storage here, and a Firebase round trip
//    per guess would cost more than it saves).
//  * We identify ourselves with an honest User-Agent. Do not switch to a spoofed
//    browser UA to dodge a future block; if Krillion blocks us, the integration
//    should fail visibly rather than lie.
//  * robots.txt on krillion.io disallows /api/. This relay only touches the two
//    endpoints a real play session needs (one prompt fetch, one submit per
//    guess) and never crawls the archive or the answer-popularity dump.
//    See docs/agent/integrations.md before changing any of that.

const UPSTREAM = 'https://krillion.io';
const USER_AGENT = 'ReKindle/1.0 (+https://rekindle.ink; krillion daily relay)';
const TIMEOUT_MS = 6000;

const ALLOWED_ORIGINS = [
    'https://rekindle.ink',
    'https://lite.rekindle.ink',
    'https://legacy.rekindle.ink',
    'https://beta.rekindle.ink',
    'https://rekindle.pages.dev',
    'https://rekindle-lite.pages.dev',
    'https://rekindle-legacy.pages.dev'
];

const SUBMIT_BUCKET = new Map(); // ip -> { tokens, lastRefill }
const SUBMIT_BURST = 40;
const SUBMIT_REFILL_MS = 1500; // one extra guess every 1.5s, sustained

function allowedOrigin(origin) {
    if (!origin) return null;
    if (ALLOWED_ORIGINS.indexOf(origin) !== -1) return origin;
    // Local visual/API testing (scripts/serve-local.py or a dev server).
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
    return null;
}

function cors(origin) {
    const headers = new Headers();
    headers.set('Access-Control-Allow-Origin', origin || 'null');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'Content-Type');
    headers.set('Access-Control-Max-Age', '86400');
    // Never remove: without Vary: Origin a shared cache could serve one site's
    // ACAO to another origin. Same rule as the social workers.
    headers.set('Vary', 'Origin');
    return headers;
}

function json(body, status, origin, extraHeaders) {
    const headers = cors(origin);
    headers.set('Content-Type', 'application/json; charset=utf-8');
    headers.set('Cache-Control', 'no-store');
    if (extraHeaders) {
        Object.keys(extraHeaders).forEach(function (k) { headers.set(k, extraHeaders[k]); });
    }
    return new Response(JSON.stringify(body), { status: status || 200, headers: headers });
}

function takeSubmitToken(ip) {
    const now = Date.now();
    let bucket = SUBMIT_BUCKET.get(ip);
    if (!bucket) {
        bucket = { tokens: SUBMIT_BURST, lastRefill: now };
        SUBMIT_BUCKET.set(ip, bucket);
    }
    const gained = Math.floor((now - bucket.lastRefill) / SUBMIT_REFILL_MS);
    if (gained > 0) {
        bucket.tokens = Math.min(SUBMIT_BURST, bucket.tokens + gained);
        bucket.lastRefill += gained * SUBMIT_REFILL_MS;
    }
    if (bucket.tokens <= 0) return false;
    bucket.tokens -= 1;
    if (SUBMIT_BUCKET.size > 5000) SUBMIT_BUCKET.clear();
    return true;
}

async function upstream(path, init, retriesLeft) {
    const controller = new AbortController();
    const timer = setTimeout(function () { controller.abort(); }, TIMEOUT_MS);
    try {
        const res = await fetch(UPSTREAM + path, {
            method: init.method || 'GET',
            headers: init.headers,
            body: init.body,
            signal: controller.signal,
            redirect: 'follow'
        });
        if ((res.status === 429 || res.status >= 500) && retriesLeft > 0) {
            await new Promise(function (resolve) { setTimeout(resolve, 250); });
            return upstream(path, init, retriesLeft - 1);
        }
        return res;
    } finally {
        clearTimeout(timer);
    }
}

async function fetchToday() {
    const res = await upstream('/api/today', {
        method: 'GET',
        headers: {
            'User-Agent': USER_AGENT,
            'Accept': 'application/json'
        }
    }, 1);
    if (!res.ok) return { error: 'upstream_' + res.status };
    const data = await res.json();
    if (!data || !Array.isArray(data.prompts) || !data.date) return { error: 'upstream_shape' };
    return {
        date: String(data.date),
        dayNumber: Number(data.dayNumber) || 0,
        resetsAt: data.resetsAt ? String(data.resetsAt) : null,
        prompts: data.prompts.slice(0, 7).map(function (p) {
            return { id: String(p.id), text: String(p.text) };
        })
    };
}

export default {
    async fetch(request, env, ctx) {
        const method = request.method.toUpperCase();
        const origin = request.headers.get('Origin');
        const allowed = allowedOrigin(origin);

        if (method === 'OPTIONS') {
            if (!allowed) return new Response(null, { status: 403, headers: cors(null) });
            return new Response(null, { status: 204, headers: cors(allowed) });
        }

        // Browser calls from any other site are refused; server-to-server calls
        // (no Origin header, e.g. curl or the test suite) are allowed but still
        // rate limited on submit.
        if (origin && !allowed) return json({ error: 'origin_not_allowed' }, 403, null);

        let action = '';
        try {
            action = new URL(request.url).searchParams.get('action') || '';
        } catch (e) {
            return json({ error: 'bad_request' }, 400, allowed);
        }

        if (action === 'today') {
            if (method !== 'GET') return json({ error: 'method_not_allowed' }, 405, allowed);

            const cache = (typeof caches !== 'undefined' && caches.default) ? caches.default : null;
            const cacheKey = cache ? new Request('https://krillion-relay.internal/today', { method: 'GET' }) : null;
            if (cache && cacheKey) {
                try {
                    const hit = await cache.match(cacheKey);
                    if (hit) {
                        return new Response(await hit.text(), {
                            status: 200,
                            headers: Object.assign(
                                Object.fromEntries(cors(allowed).entries()),
                                {
                                    'Content-Type': 'application/json; charset=utf-8',
                                    'Cache-Control': 'public, max-age=60'
                                }
                            )
                        });
                    }
                } catch (e) {
                    console.error('krillion cache read failed', e);
                }
            }

            try {
                const data = await fetchToday();
                if (data.error) return json({ error: data.error }, 502, allowed);
                const body = JSON.stringify(data);
                if (cache && cacheKey && ctx && ctx.waitUntil) {
                    try {
                        const stored = new Response(body, {
                            headers: {
                                'Content-Type': 'application/json; charset=utf-8',
                                'Cache-Control': 'public, max-age=60'
                            }
                        });
                        ctx.waitUntil(cache.put(cacheKey, stored));
                    } catch (e) {
                        console.error('krillion cache write failed', e);
                    }
                }
                return new Response(body, {
                    status: 200,
                    headers: Object.assign(
                        Object.fromEntries(cors(allowed).entries()),
                        {
                            'Content-Type': 'application/json; charset=utf-8',
                            'Cache-Control': 'public, max-age=60'
                        }
                    )
                });
            } catch (e) {
                return json({ error: e && e.name === 'AbortError' ? 'upstream_timeout' : 'upstream_unreachable' }, 504, allowed);
            }
        }

        if (action === 'submit') {
            if (method !== 'POST') return json({ error: 'method_not_allowed' }, 405, allowed);

            const ip = (request.headers.get('CF-Connecting-IP') || 'unknown').trim();
            if (!takeSubmitToken(ip)) {
                return json({ error: 'rate_limited' }, 429, allowed, { 'Retry-After': '5' });
            }

            let payload;
            try {
                payload = await request.json();
            } catch (e) {
                return json({ error: 'bad_json' }, 400, allowed);
            }
            if (!payload || typeof payload !== 'object') return json({ error: 'bad_request' }, 400, allowed);

            const date = String(payload.date || '');
            const promptId = String(payload.promptId || '');
            const answer = typeof payload.answer === 'string' ? payload.answer.trim() : '';
            const playerId = String(payload.playerId || '');

            if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return json({ error: 'bad_date' }, 400, allowed);
            if (!/^p[1-7]$/.test(promptId)) return json({ error: 'bad_prompt' }, 400, allowed);
            if (answer.length > 256) return json({ error: 'answer_too_long' }, 400, allowed);
            if (!/^[A-Za-z0-9_-]{4,40}$/.test(playerId)) return json({ error: 'bad_player' }, 400, allowed);

            try {
                const res = await upstream('/api/submit', {
                    method: 'POST',
                    headers: {
                        'User-Agent': USER_AGENT,
                        'Content-Type': 'application/json',
                        'Accept': 'application/json',
                        'Origin': UPSTREAM,
                        'Referer': UPSTREAM + '/'
                    },
                    body: JSON.stringify({
                        date: date,
                        promptId: promptId,
                        answer: answer,
                        playerId: playerId,
                        previewCorrection: true
                    })
                }, 1);

                if (!res.ok) return json({ error: 'upstream_' + res.status }, 502, allowed);

                const data = await res.json();
                // Pass through only the fields the page renders. `receipt` is
                // deliberately dropped: it is Krillion's proof for their own
                // /api/today/complete scoreboard, which this page does not write.
                const out = { accepted: !!data.accepted };
                if (data.tier) out.tier = String(data.tier);
                if (typeof data.score === 'number') out.score = data.score;
                if (data.answer) out.answer = String(data.answer);
                if (data.displayAnswer) out.displayAnswer = String(data.displayAnswer);
                if (data.correction) out.correction = String(data.correction);
                if (data.checkSpelling) out.checkSpelling = true;
                if (data.rejectionReason) out.rejectionReason = String(data.rejectionReason);
                return json(out, 200, allowed);
            } catch (e) {
                return json({ error: e && e.name === 'AbortError' ? 'upstream_timeout' : 'upstream_unreachable' }, 504, allowed);
            }
        }

        return json({ error: 'unknown_action' }, 400, allowed);
    }
};
