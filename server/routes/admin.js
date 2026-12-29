'use strict';

const { getDb, logSecurityEvent } = require('../db');
const { readJsonBody, sendJson, getClientIp } = require('../security');
const { requireAdmin } = require('../auth-middleware');

async function handleAdminRoute(req, res, pathname) {
    if (pathname === '/api/admin/audit-logs' && req.method === 'GET') {
        const auth = requireAdmin(req, res);
        if (!auth) return true;

        const db = getDb();
        const logs = db.prepare(`
            SELECT id, event_type, user_id, ip, origin, detail, created_at
            FROM security_audit_log
            ORDER BY created_at DESC
            LIMIT 100
        `).all();

        return sendJson(res, 200, { logs });
    }

    if (pathname === '/api/admin/users/status' && req.method === 'POST') {
        const auth = requireAdmin(req, res, { requireCsrf: true });
        if (!auth) return true;

        const body = await readJsonBody(req);
        const targetUserId = typeof body.userId === 'string' ? body.userId.trim() : '';
        const status = body.status === 'suspended' ? 'suspended' : (body.status === 'active' ? 'active' : null);

        if (!targetUserId || !status) {
            return sendJson(res, 400, { error: 'Valid userId and status (active|suspended) required.' });
        }
        if (targetUserId === auth.userId) {
            return sendJson(res, 400, { error: 'Cannot change your own status.' });
        }

        const db = getDb();
        const resUpdate = db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, targetUserId);
        if (resUpdate.changes === 0) {
            return sendJson(res, 404, { error: 'User not found.' });
        }

        if (status === 'suspended') {
            db.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(Date.now(), targetUserId);
        }

        logSecurityEvent('admin_user_status', {
            userId: auth.userId,
            ip: getClientIp(req),
            detail: `Set ${targetUserId} -> ${status}`
        });

        return sendJson(res, 200, { ok: true, userId: targetUserId, status });
    }

    return false;
}

module.exports = { handleAdminRoute };

