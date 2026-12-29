'use strict';

const { getDb, logSecurityEvent } = require('./db');
const {
    SESSION_COOKIE_NAME,
    parseCookies,
    hashToken,
    sendJson,
    getClientIp,
    safeTimingEqualStr
} = require('./security');

function authenticateRequest(req) {
    const cookies = parseCookies(req);
    const rawToken = cookies[SESSION_COOKIE_NAME];
    if (!rawToken) return null;

    const sessionHash = hashToken(rawToken);
    const db = getDb();
    const row = db.prepare(`
        SELECT s.id AS session_id, s.user_id, s.csrf_token, s.expires_at, s.revoked_at,
               u.username, u.role, u.status
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.id = ?
    `).get(sessionHash);

    if (!row) return null;
    if (row.revoked_at !== null) return null;
    if (row.expires_at <= Date.now()) return null;
    if (row.status !== 'active') return null;

    return {
        sessionId: row.session_id,
        userId: row.user_id,
        username: row.username,
        role: row.role,
        csrfToken: row.csrf_token
    };
}

function requireAuth(req, res, { requireCsrf = false } = {}) {
    const auth = authenticateRequest(req);
    if (!auth) {
        sendJson(res, 401, { error: 'Authentication required' });
        return null;
    }

    if (requireCsrf) {
        const headerToken = req.headers['x-csrf-token'];
        if (!safeTimingEqualStr(String(headerToken || ''), auth.csrfToken)) {
            logSecurityEvent('csrf_failure', {
                userId: auth.userId,
                ip: getClientIp(req),
                origin: req.headers.origin || null,
                detail: `${req.method} ${req.url}`
            });
            sendJson(res, 403, { error: 'Invalid or missing CSRF token' });
            return null;
        }
    }

    return auth;
}

function requireAdmin(req, res, { requireCsrf = false } = {}) {
    const auth = requireAuth(req, res, { requireCsrf });
    if (!auth) return null;
    if (auth.role !== 'admin') {
        logSecurityEvent('rbac_denied', {
            userId: auth.userId,
            ip: getClientIp(req),
            origin: req.headers.origin || null,
            detail: `Admin access denied on ${req.url}`
        });
        sendJson(res, 403, { error: 'Administrator privileges required' });
        return null;
    }
    return auth;
}

module.exports = {
    authenticateRequest,
    requireAuth,
    requireAdmin
};

