'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const config = require('./server/config');
const { getDb, logSecurityEvent } = require('./server/db');
const {
    checkRateLimit,
    getClientIp,
    isHostAllowed,
    isOriginAllowed,
    applySecurityHeaders,
    sendJson
} = require('./server/security');
const { handleAuthRoute } = require('./server/routes/auth');
const { handleGameRoute } = require('./server/routes/game');
const { handleAdminRoute } = require('./server/routes/admin');

// Explicit allowlist of public frontend assets.
// Server code, worker AI, DB files, .env, .git, floorplan, and dev scripts are NEVER served.
const PUBLIC_STATIC_ALLOWLIST = new Map([
    ['/', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
    ['/index.html', { file: 'index.html', mime: 'text/html; charset=utf-8' }],
    ['/style.css', { file: 'style.css', mime: 'text/css; charset=utf-8' }],
    ['/js/api-client.js', { file: 'js/api-client.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/chess.js', { file: 'js/chess.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/loadout.js', { file: 'js/loadout.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/audio.js', { file: 'js/audio.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/effects.js', { file: 'js/effects.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/settings.js', { file: 'js/settings.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/ui.js', { file: 'js/ui.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/ai.js', { file: 'js/ai.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/progression.js', { file: 'js/progression.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/match-presentation.js', { file: 'js/match-presentation.js', mime: 'application/javascript; charset=utf-8' }],
    ['/js/main.js', { file: 'js/main.js', mime: 'application/javascript; charset=utf-8' }]
]);

function createServer() {
    getDb();

    return http.createServer(async (req, res) => {
        const ip = getClientIp(req);
        try {
            applySecurityHeaders(req, res);

            // 1. Validate Host header (blocks Host-header spoofing & unauthorized domain aliasing)
            if (!isHostAllowed(req)) {
                logSecurityEvent('blocked_host', {
                    ip,
                    origin: req.headers.origin || null,
                    detail: `Disallowed Host: ${req.headers.host || 'missing'}`
                });
                return sendJson(res, 403, { error: 'Forbidden host.' });
            }

            const parsedUrl = new URL(req.url || '/', `http://${req.headers.host}`);
            const pathname = parsedUrl.pathname;

            // 2. Origin check for browser-based API requests
            if (pathname.startsWith('/api/')) {
                const originCheck = isOriginAllowed(req);
                if (originCheck.present && !originCheck.allowed) {
                    logSecurityEvent('blocked_origin', {
                        ip,
                        origin: originCheck.origin,
                        detail: `Disallowed Origin on ${pathname}`
                    });
                    return sendJson(res, 403, { error: 'Origin not authorized.' });
                }

                if (req.method === 'OPTIONS') {
                    res.writeHead(204);
                    return res.end();
                }

                if (!checkRateLimit(`api:${ip}`, config.RATE_LIMIT_MAX)) {
                    logSecurityEvent('rate_limit_api', { ip, origin: req.headers.origin || null, detail: pathname });
                    return sendJson(res, 429, { error: 'Rate limit exceeded. Slow down.' });
                }

                if (await handleAuthRoute(req, res, pathname) || res.writableEnded) return;
                if (await handleAdminRoute(req, res, pathname) || res.writableEnded) return;
                if (await handleGameRoute(req, res, pathname) || res.writableEnded) return;

                return sendJson(res, 404, { error: 'Not found.' });
            }

            // 3. Static allowlist delivery (only GET / HEAD)
            if (req.method !== 'GET' && req.method !== 'HEAD') {
                return sendJson(res, 405, { error: 'Method not allowed.' });
            }

            const asset = PUBLIC_STATIC_ALLOWLIST.get(pathname);
            if (!asset) {
                return sendJson(res, 404, { error: 'Not found.' });
            }

            const fullPath = path.resolve(config.ROOT_DIR, asset.file);
            if (!fullPath.startsWith(config.ROOT_DIR + path.sep)) {
                return sendJson(res, 403, { error: 'Forbidden.' });
            }

            const content = fs.readFileSync(fullPath);
            res.writeHead(200, {
                'Content-Type': asset.mime,
                'Cache-Control': pathname.endsWith('.html') ? 'no-cache' : 'public, max-age=300'
            });
            if (req.method === 'HEAD') return res.end();
            return res.end(content);
        } catch (err) {
            const status = err.statusCode || 500;
            if (status >= 500) {
                console.error('[Server Error]', err);
            }
            return sendJson(res, status, {
                error: status >= 500 ? 'Internal server error.' : (err.message || 'Bad request.')
            });
        }
    });
}

if (require.main === module) {
    const server = createServer();
    server.listen(config.PORT, config.HOST, () => {
        console.log(`[Mahō no Chesu] Hardened server running at http://${config.HOST}:${config.PORT} (${config.NODE_ENV})`);
    });
}

module.exports = { createServer };
