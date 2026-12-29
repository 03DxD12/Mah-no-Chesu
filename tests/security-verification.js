'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');

// Use isolated test DB
const TEST_DB = path.resolve(__dirname, '../data/test_security.db');
for (const ext of ['', '-wal', '-shm']) {
    if (fs.existsSync(TEST_DB + ext)) fs.unlinkSync(TEST_DB + ext);
}
process.env.DB_PATH = TEST_DB;
process.env.NODE_ENV = 'test';
process.env.SESSION_SECRET = 'a'.repeat(64);
process.env.ALLOWED_ORIGINS = 'http://127.0.0.1:8765,http://localhost:8765';
process.env.ALLOWED_HOSTS = '127.0.0.1:8765,localhost:8765';
process.env.AUTH_RATE_LIMIT_MAX = '50';
process.env.RATE_LIMIT_MAX = '200';

const { createServer } = require('../server');
const { getDb } = require('../server/db');

function request(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
    return new Promise((resolve, reject) => {
        const reqHeaders = { Host: '127.0.0.1:8765', ...headers };
        let payload = null;
        if (body !== null) {
            payload = typeof body === 'string' ? body : JSON.stringify(body);
            if (!reqHeaders['Content-Type']) reqHeaders['Content-Type'] = 'application/json';
            reqHeaders['Content-Length'] = Buffer.byteLength(payload);
        }
        const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers: reqHeaders }, (res) => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const text = Buffer.concat(chunks).toString('utf8');
                let json = null;
                try { json = JSON.parse(text); } catch {}
                resolve({ status: res.statusCode, headers: res.headers, text, json });
            });
        });
        req.on('error', reject);
        if (payload !== null) req.write(payload);
        req.end();
    });
}

function extractCookie(res) {
    const setCookie = res.headers['set-cookie'];
    if (!setCookie || !setCookie.length) return '';
    return setCookie[0].split(';')[0];
}

async function runTests() {
    const server = createServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const results = [];

    const record = (name, expected, actual, passed, evidence) => {
        results.push({ name, expected, actual, passed, evidence });
        console.log(`[${passed ? 'PASS' : 'FAIL'}] ${name} -> ${evidence}`);
        assert.equal(passed, true, `${name} failed: ${evidence}`);
    };

    try {
        // TEST B: Direct API access without authentication
        const unauthMatch = await request(port, { method: 'POST', path: '/api/match/start', body: { mode: 'pvc' } });
        const unauthProg = await request(port, { method: 'GET', path: '/api/progression' });
        record(
            'Test B: Direct unauthenticated API access',
            '401 Unauthorized',
            `POST /api/match/start=${unauthMatch.status}, GET /api/progression=${unauthProg.status}`,
            unauthMatch.status === 401 && unauthProg.status === 401,
            `Statuses ${unauthMatch.status}, ${unauthProg.status}`
        );

        // TEST A & D: Unauthorized Origin (frontend copied to another domain) & Host spoofing
        const badOrigin = await request(port, {
            method: 'POST',
            path: '/api/auth/login',
            headers: { Origin: 'https://evil-clone-domain.com' },
            body: { username: 'alice', password: 'Password123!' }
        });
        const badHost = await request(port, {
            method: 'GET',
            path: '/api/auth/me',
            headers: { Host: 'evil-clone-domain.com' }
        });
        record(
            'Test A & D: Unauthorized Origin & Host rejection',
            '403 Forbidden',
            `Origin=${badOrigin.status}, Host=${badHost.status}`,
            badOrigin.status === 403 && badHost.status === 403 && !badOrigin.headers['access-control-allow-origin'],
            `Origin status=${badOrigin.status}, Host status=${badHost.status}, ACAO=${badOrigin.headers['access-control-allow-origin'] || 'none'}`
        );

        // Register User 1 (alice) & User 2 (bob)
        const regAlice = await request(port, {
            method: 'POST',
            path: '/api/auth/register',
            headers: { Origin: 'http://127.0.0.1:8765' },
            body: { username: 'alice', password: 'StrongPassword123!', role: 'admin' } // Attempt privilege escalation!
        });
        const aliceCookie = extractCookie(regAlice);
        const aliceCsrf = regAlice.json?.csrfToken;
        assert.equal(regAlice.status, 201);

        // TEST F: Role & Privilege Escalation Rejection
        record(
            'Test F: Client-supplied role escalation ignored',
            'role === player',
            `role=${regAlice.json?.user?.role}`,
            regAlice.json?.user?.role === 'player',
            `Registered user role=${regAlice.json?.user?.role}`
        );

        // CSRF Protection check
        const noCsrf = await request(port, {
            method: 'POST',
            path: '/api/match/start',
            headers: { Cookie: aliceCookie, Origin: 'http://127.0.0.1:8765' },
            body: { mode: 'pvc' }
        });
        record(
            'CSRF protection on state-changing endpoint',
            '403 Forbidden',
            `status=${noCsrf.status}`,
            noCsrf.status === 403,
            `Missing X-CSRF-Token returned ${noCsrf.status}`
        );

        // RBAC check: player trying to access /api/admin/audit-logs
        const adminAttempt = await request(port, {
            method: 'GET',
            path: '/api/admin/audit-logs',
            headers: { Cookie: aliceCookie }
        });
        record(
            'RBAC: Non-admin blocked from admin audit logs',
            '403 Forbidden',
            `status=${adminAttempt.status}`,
            adminAttempt.status === 403,
            `Player access to /api/admin/audit-logs returned ${adminAttempt.status}`
        );

        // End-to-End Server-Authoritative Chess & AI Match
        const startMatch = await request(port, {
            method: 'POST',
            path: '/api/match/start',
            headers: { Cookie: aliceCookie, 'X-CSRF-Token': aliceCsrf, Origin: 'http://127.0.0.1:8765' },
            body: { mode: 'pvc', playerColor: 'w', aiDifficulty: 'easy' }
        });
        const matchId = startMatch.json?.matchId;
        assert.equal(startMatch.status, 201);

        // Illegal move e2 -> e8 (12 -> 60) on player's turn
        const illegalMove = await request(port, {
            method: 'POST',
            path: `/api/match/${matchId}/move`,
            headers: { Cookie: aliceCookie, 'X-CSRF-Token': aliceCsrf, Origin: 'http://127.0.0.1:8765' },
            body: { from: 12, to: 60 }
        });
        // Legal move e2 -> e4 (12 -> 28)
        const legalMove = await request(port, {
            method: 'POST',
            path: `/api/match/${matchId}/move`,
            headers: { Cookie: aliceCookie, 'X-CSRF-Token': aliceCsrf, Origin: 'http://127.0.0.1:8765' },
            body: { from: 12, to: 28 }
        });
        // Server-side AI Move
        const aiMove = await request(port, {
            method: 'POST',
            path: `/api/match/${matchId}/ai-move`,
            headers: { Cookie: aliceCookie, 'X-CSRF-Token': aliceCsrf, Origin: 'http://127.0.0.1:8765' },
            body: {}
        });
        record(
            'Server-authoritative move validation & server AI',
            'Legal=200, Illegal=400, AI=200',
            `Legal=${legalMove.status}, Illegal=${illegalMove.status}, AI=${aiMove.status}`,
            legalMove.status === 200 && illegalMove.status === 400 && aiMove.status === 200 && Boolean(aiMove.json?.bestMove),
            `Legal=${legalMove.status}, Illegal=${illegalMove.status}, AI=${aiMove.status}, bestMove=${Boolean(aiMove.json?.bestMove)}, SAN=${legalMove.json?.san}, AI SAN=${aiMove.json?.san}`
        );

        // TEST E: IDOR protection (Bob trying to move or resign Alice's match)
        const regBob = await request(port, {
            method: 'POST',
            path: '/api/auth/register',
            headers: { Origin: 'http://127.0.0.1:8765' },
            body: { username: 'bob', password: 'StrongPassword123!' }
        });
        const bobCookie = extractCookie(regBob);
        const bobCsrf = regBob.json?.csrfToken;
        const idorMove = await request(port, {
            method: 'POST',
            path: `/api/match/${matchId}/move`,
            headers: { Cookie: bobCookie, 'X-CSRF-Token': bobCsrf, Origin: 'http://127.0.0.1:8765' },
            body: { from: 11, to: 27 }
        });
        record(
            'Test E: IDOR protection on another user match',
            '404 Not Found',
            `status=${idorMove.status}`,
            idorMove.status === 404,
            `Bob attempting move on Alice match returned ${idorMove.status}`
        );

        // TEST C: Credential & AI leakage inspection in public static assets
        const indexRes = await request(port, { method: 'GET', path: '/index.html' });
        const aiJsRes = await request(port, { method: 'GET', path: '/js/ai.js' });
        const hasSecrets = /SESSION_SECRET|password_hash|scryptSync/i.test(indexRes.text + aiJsRes.text);
        const hasMinimax = /quiescence|evaluateBoard\s*\(/i.test(aiJsRes.text);
        record(
            'Test C: No server secrets or AI engine in frontend assets',
            'No secrets & no minimax in frontend',
            `hasSecrets=${hasSecrets}, hasMinimax=${hasMinimax}`,
            !hasSecrets && !hasMinimax,
            `index.html=${indexRes.status}, js/ai.js=${aiJsRes.status}`
        );

        // TEST G: Production file exposure (server/, .env, DB, worker/, floorplan/, .git/)
        const sensitivePaths = [
            '/.env',
            '/.env.example',
            '/server.js',
            '/server/config.js',
            '/server/db.js',
            '/data/maho_no_chesu.db',
            '/worker/ai-worker.js',
            '/package.json',
            '/.git/config',
            '/floorplan/architecture.json',
            '/js/../server/config.js'
        ];
        const exposures = [];
        for (const p of sensitivePaths) {
            const r = await request(port, { method: 'GET', path: p });
            if (r.status === 200) exposures.push(p);
        }
        record(
            'Test G: Sensitive server, config, DB, and dev files blocked',
            '0 files exposed (all 404)',
            `${exposures.length} exposed`,
            exposures.length === 0,
            `Tested ${sensitivePaths.length} sensitive paths, 0 returned 200`
        );

        // Session revocation on logout
        const logoutRes = await request(port, {
            method: 'POST',
            path: '/api/auth/logout',
            headers: { Cookie: aliceCookie, 'X-CSRF-Token': aliceCsrf, Origin: 'http://127.0.0.1:8765' },
            body: {}
        });
        const afterLogout = await request(port, {
            method: 'GET',
            path: '/api/progression',
            headers: { Cookie: aliceCookie }
        });
        record(
            'Session revocation on logout',
            'Logout=200, subsequent API=401',
            `Logout=${logoutRes.status}, After=${afterLogout.status}`,
            logoutRes.status === 200 && afterLogout.status === 401,
            `Revoked cookie rejected with ${afterLogout.status}`
        );

        console.log(`\nALL ${results.length} SECURITY TESTS PASSED.`);
    } finally {
        server.close();
        try { getDb().close(); } catch {}
        for (const ext of ['', '-wal', '-shm']) {
            if (fs.existsSync(TEST_DB + ext)) {
                try { fs.unlinkSync(TEST_DB + ext); } catch {}
            }
        }
    }
}

runTests().catch((err) => {
    console.error(err);
    process.exit(1);
});
