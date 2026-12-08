/*
 * Guards for the rekindle-krillion Worker (the Krillion daily relay).
 *
 * Run: node scripts/test-krillion.js
 *
 * The relay is the only thing that can reach krillion.io on behalf of the
 * Kindle browser. This test pins the two upstream paths (a caller must never be
 * able to point it at another host), the CORS allowlist, the input validation
 * that runs before any outbound fetch, the reduced response shape, and the
 * per-IP token bucket. All network calls are stubbed, so it is hermetic in CI.
 */
const assert = require('assert');

(async () => {
    const { default: worker } = await import('../workers/rekindle-krillion/worker.js');
    const realFetch = global.fetch;
    let calls = [];

    function stub(handler) {
        calls = [];
        global.fetch = async function (url, init) {
            calls.push({ url: String(url), init: init || {} });
            return handler(String(url), init || {});
        };
    }
    function jsonResponse(body, status) {
        return new Response(JSON.stringify(body), {
            status: status || 200,
            headers: { 'Content-Type': 'application/json' }
        });
    }
    function call(request) {
        return worker.fetch(request, {}, { waitUntil: function () { } });
    }
    const base = 'https://rekindle-krillion.rekindle-social.workers.dev/?action=';
    const ORIGIN = 'https://rekindle.ink';

    try {
        // ---- today -------------------------------------------------------
        stub(function () {
            return jsonResponse({
                date: '2026-12-08',
                dayNumber: 146,
                resetsAt: '2026-12-09T05:00:00.000Z',
                prompts: [
                    { id: 'p1', text: 'Name a type of pepper' },
                    { id: 'p2', text: 'Name a team' }
                ]
            });
        });
        let res = await call(new Request(base + 'today', { headers: { Origin: ORIGIN } }));
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
        assert.strictEqual(res.headers.get('Vary'), 'Origin');
        let body = await res.json();
        assert.strictEqual(body.date, '2026-12-08');
        assert.strictEqual(body.dayNumber, 146);
        assert.deepStrictEqual(body.prompts[0], { id: 'p1', text: 'Name a type of pepper' });
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].url, 'https://krillion.io/api/today');
        assert.strictEqual(calls[0].init.method, 'GET');

        // A caller-supplied url/query must never change the upstream target.
        stub(function () { return jsonResponse({ date: '2026-12-08', prompts: [{ id: 'p1', text: 'x' }] }); });
        await call(new Request(base + 'today&url=https://evil.example/x', { headers: { Origin: ORIGIN } }));
        assert.strictEqual(calls[0].url, 'https://krillion.io/api/today');

        // Upstream shape failures are reported, not passed through.
        stub(function () { return jsonResponse({ nope: true }); });
        res = await call(new Request(base + 'today', { headers: { Origin: ORIGIN } }));
        assert.strictEqual(res.status, 502);
        assert.strictEqual((await res.json()).error, 'upstream_shape');

        // ---- submit ------------------------------------------------------
        stub(function () {
            return jsonResponse({
                accepted: true,
                tier: 'plankton',
                score: 10,
                answer: 'Jalapeño',
                receipt: 'must-not-leak'
            });
        });
        res = await call(new Request(base + 'submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.4', Origin: ORIGIN },
            body: JSON.stringify({
                date: '2026-12-08',
                promptId: 'p1',
                answer: 'jalapeno',
                playerId: 'rk-abcdef123456'
            })
        }));
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);
        body = await res.json();
        assert.strictEqual(body.accepted, true);
        assert.strictEqual(body.tier, 'plankton');
        assert.strictEqual(body.score, 10);
        assert.strictEqual(body.answer, 'Jalapeño');
        assert.strictEqual(body.receipt, undefined, 'receipt must not be forwarded to the page');
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].url, 'https://krillion.io/api/submit');
        const sent = JSON.parse(calls[0].init.body);
        assert.deepStrictEqual(Object.keys(sent).sort(),
            ['answer', 'date', 'playerId', 'previewCorrection', 'promptId']);
        assert.strictEqual(sent.previewCorrection, true);
        assert.strictEqual(calls[0].init.headers['Origin'], 'https://krillion.io');

        // Rejections and corrections are passed through (the page renders both).
        stub(function () { return jsonResponse({ accepted: false, correction: 'Jalapeño' }); });
        res = await call(new Request(base + 'submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.5', Origin: ORIGIN },
            body: JSON.stringify({ date: '2026-12-08', promptId: 'p1', answer: 'jalapenoo', playerId: 'rk-abcdef123456' })
        }));
        body = await res.json();
        assert.strictEqual(body.accepted, false);
        assert.strictEqual(body.correction, 'Jalapeño');

        // ---- validation before any fetch --------------------------------
        stub(function () { return jsonResponse({ accepted: false }); });
        const badBodies = [
            { date: 'x', promptId: 'p1', answer: 'a', playerId: 'rk-abcdef123456' },
            { date: '2026-12-08', promptId: 'p9', answer: 'a', playerId: 'rk-abcdef123456' },
            { date: '2026-12-08', promptId: 'p1', answer: 'a', playerId: 'ab' },
            { date: '2026-12-08', promptId: 'p1', answer: 'x'.repeat(257), playerId: 'rk-abcdef123456' }
        ];
        for (const bad of badBodies) {
            res = await call(new Request(base + 'submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.6', Origin: ORIGIN },
                body: JSON.stringify(bad)
            }));
            assert.strictEqual(res.status, 400, 'expected 400 for ' + JSON.stringify(bad).slice(0, 60));
        }
        assert.strictEqual(calls.length, 0, 'invalid input must not reach krillion.io');

        // Malformed JSON.
        res = await call(new Request(base + 'submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '1.2.3.6', Origin: ORIGIN },
            body: '{'
        }));
        assert.strictEqual(res.status, 400);
        assert.strictEqual(calls.length, 0);

        // ---- CORS allowlist ----------------------------------------------
        res = await call(new Request(base + 'submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
            body: JSON.stringify({ date: '2026-12-08', promptId: 'p1', answer: 'a', playerId: 'rk-abcdef123456' })
        }));
        assert.strictEqual(res.status, 403);
        assert.strictEqual((await res.json()).error, 'origin_not_allowed');
        assert.strictEqual(calls.length, 0);

        res = await call(new Request(base + 'submit', {
            method: 'OPTIONS',
            headers: { Origin: 'https://evil.example' }
        }));
        assert.strictEqual(res.status, 403);

        res = await call(new Request(base + 'submit', {
            method: 'OPTIONS',
            headers: { Origin: ORIGIN }
        }));
        assert.strictEqual(res.status, 204);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
        assert.ok(Number(res.headers.get('Access-Control-Max-Age')) >= 600);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), ORIGIN);

        // Localhost dev origins are allowed for visual/API testing.
        res = await call(new Request(base + 'today', {
            method: 'OPTIONS',
            headers: { Origin: 'http://127.0.0.1:8123' }
        }));
        assert.strictEqual(res.status, 204);
        assert.strictEqual(res.headers.get('Access-Control-Allow-Origin'), 'http://127.0.0.1:8123');

        // ---- method / action handling ------------------------------------
        res = await call(new Request(base + 'today', { method: 'POST', headers: { Origin: ORIGIN } }));
        assert.strictEqual(res.status, 405);
        res = await call(new Request(base + 'submit', { headers: { Origin: ORIGIN } }));
        assert.strictEqual(res.status, 405);
        res = await call(new Request(base + 'other', { headers: { Origin: ORIGIN } }));
        assert.strictEqual(res.status, 400);

        // ---- upstream failures -------------------------------------------
        stub(function () { return new Response('nope', { status: 500 }); });
        res = await call(new Request(base + 'today', { headers: { Origin: ORIGIN } }));
        assert.strictEqual(res.status, 502);
        assert.strictEqual(calls.length, 2, '5xx is retried once');

        // ---- per-IP token bucket ----------------------------------------
        stub(function () { return jsonResponse({ accepted: false }); });
        let limited = 0;
        for (let i = 0; i < 41; i++) {
            res = await call(new Request(base + 'submit', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.9.9.9', Origin: ORIGIN },
                body: JSON.stringify({ date: '2026-12-08', promptId: 'p1', answer: 'x', playerId: 'rk-abcdef123456' })
            }));
            if (res.status === 429) limited++;
        }
        assert.strictEqual(limited, 1, 'the 41st request from one IP is rate limited');
        res = await call(new Request(base + 'submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': '9.9.9.9', Origin: ORIGIN },
            body: JSON.stringify({ date: '2026-12-08', promptId: 'p1', answer: 'x', playerId: 'rk-abcdef123456' })
        }));
        assert.strictEqual(res.headers.get('Retry-After'), '5');
    } finally {
        global.fetch = realFetch;
    }

    console.log('PASS - krillion worker (paths, CORS, validation, response shape, rate limit)');
})().catch(function (err) {
    console.error('FAIL - ' + err.message);
    process.exit(1);
});
