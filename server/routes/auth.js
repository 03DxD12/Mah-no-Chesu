'use strict';

const crypto = require('node:crypto');
const config = require('../config');
const { getDb, logSecurityEvent } = require('../db');
const {
    checkRateLimit,
    getClientIp,
    hashPassword,
    verifyPassword,
    generateOpaqueToken,
    hashToken,
    buildSessionCookie,
    buildClearSessionCookie,
    readJsonBody,
    sendJson
} = require('../security');
const { requireAuth, authenticateRequest } = require('../auth-middleware');

const DEFAULT_LOADOUT = { p: 'fire', n: 'lightning', b: 'wind', r: 'earth', q: 'ice', k: 'light' };

function createSessionForUser(db, userId, req) {
    const rawToken = generateOpaqueToken();
    const sessionId = hashToken(rawToken);
    const csrfToken = generateOpaqueToken();
    const now = Date.now();
    const expiresAt = now + config.SESSION_TTL_MS;

    db.prepare(`
        INSERT INTO sessions (id, user_id, csrf_token, origin, ip, user_agent, expires_at, revoked_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
    `).run(
        sessionId,
        userId,
        csrfToken,
        (req.headers.origin || '').slice(0, 255) || null,
        getClientIp(req),
        (req.headers['user-agent'] || '').slice(0, 255) || null,
        expiresAt,
        now
    );

    return {
        cookie: buildSessionCookie(rawToken, config.SESSION_TTL_MS / 1000),
        csrfToken
    };
}

async function handleAuthRoute(req, res, pathname) {
    const ip = getClientIp(req);
    const db = getDb();

    if (pathname === '/api/auth/me' && req.method === 'GET') {
        const auth = authenticateRequest(req);
        if (!auth) {
            return sendJson(res, 200, { authenticated: false, user: null });
        }
        return sendJson(res, 200, {
            authenticated: true,
            user: { id: auth.userId, username: auth.username, role: auth.role },
            csrfToken: auth.csrfToken
        });
    }

    if (pathname === '/api/auth/register' && req.method === 'POST') {
        if (!checkRateLimit(`auth:${ip}`, config.AUTH_RATE_LIMIT_MAX)) {
            logSecurityEvent('rate_limit_auth', { ip, origin: req.headers.origin, detail: 'register' });
            return sendJson(res, 429, { error: 'Too many authentication attempts. Please wait and try again.' });
        }

        const body = await readJsonBody(req);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';

        if (!/^[a-zA-Z0-9_-]{3,24}$/.test(username)) {
            return sendJson(res, 400, { error: 'Username must be 3-24 characters (letters, numbers, _ or -).' });
        }
        if (password.length < 8 || password.length > 128) {
            return sendJson(res, 400, { error: 'Password must be between 8 and 128 characters.' });
        }

        const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
        if (existing) {
            return sendJson(res, 409, { error: 'Username is already taken.' });
        }

        const userId = crypto.randomUUID();
        const now = Date.now();
        const pwHash = hashPassword(password);

        // Role is strictly 'player' — never accept role from client input
        db.prepare(`
            INSERT INTO users (id, username, password_hash, role, status, created_at, last_login_at)
            VALUES (?, ?, ?, 'player', 'active', ?, ?)
        `).run(userId, username, pwHash, now, now);

        db.prepare(`
            INSERT INTO progression (user_id, profile_name, updated_at)
            VALUES (?, ?, ?)
        `).run(userId, username, now);

        db.prepare(`
            INSERT INTO loadouts (user_id, white_loadout_json, black_loadout_json, updated_at)
            VALUES (?, ?, ?, ?)
        `).run(userId, JSON.stringify(DEFAULT_LOADOUT), JSON.stringify(DEFAULT_LOADOUT), now);

        const sess = createSessionForUser(db, userId, req);
        logSecurityEvent('user_registered', { userId, ip, origin: req.headers.origin });

        return sendJson(
            res,
            201,
            {
                authenticated: true,
                user: { id: userId, username, role: 'player' },
                csrfToken: sess.csrfToken
            },
            { 'Set-Cookie': sess.cookie }
        );
    }

    if (pathname === '/api/auth/login' && req.method === 'POST') {
        if (!checkRateLimit(`auth:${ip}`, config.AUTH_RATE_LIMIT_MAX)) {
            logSecurityEvent('rate_limit_auth', { ip, origin: req.headers.origin, detail: 'login' });
            return sendJson(res, 429, { error: 'Too many login attempts. Please wait and try again.' });
        }

        const body = await readJsonBody(req);
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = typeof body.password === 'string' ? body.password : '';

        if (!username || !password || password.length > 128) {
            return sendJson(res, 400, { error: 'Username and password are required.' });
        }

        const user = db.prepare(`
            SELECT id, username, password_hash, role, status
            FROM users WHERE username = ?
        `).get(username);

        if (!user || !verifyPassword(password, user.password_hash)) {
            logSecurityEvent('login_failed', { ip, origin: req.headers.origin, detail: username });
            return sendJson(res, 401, { error: 'Invalid username or password.' });
        }

        if (user.status !== 'active') {
            logSecurityEvent('login_suspended', { userId: user.id, ip, origin: req.headers.origin });
            return sendJson(res, 403, { error: 'Account is suspended.' });
        }

        db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(Date.now(), user.id);
        const sess = createSessionForUser(db, user.id, req);
        logSecurityEvent('login_success', { userId: user.id, ip, origin: req.headers.origin });

        return sendJson(
            res,
            200,
            {
                authenticated: true,
                user: { id: user.id, username: user.username, role: user.role },
                csrfToken: sess.csrfToken
            },
            { 'Set-Cookie': sess.cookie }
        );
    }

    if (pathname === '/api/auth/logout' && req.method === 'POST') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(Date.now(), auth.sessionId);
        logSecurityEvent('logout', { userId: auth.userId, ip, origin: req.headers.origin });

        return sendJson(
            res,
            200,
            { ok: true },
            { 'Set-Cookie': buildClearSessionCookie() }
        );
    }

    return false;
}

module.exports = { handleAuthRoute };

