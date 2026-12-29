'use strict';

const crypto = require('node:crypto');
const config = require('./config');

const SESSION_COOKIE_NAME = 'mnc_session';

// Sliding-window in-memory rate limiter
const rateBuckets = new Map();
setInterval(() => {
    const cutoff = Date.now() - config.RATE_LIMIT_WINDOW_MS;
    for (const [key, timestamps] of rateBuckets.entries()) {
        const kept = timestamps.filter(t => t > cutoff);
        if (kept.length === 0) rateBuckets.delete(key);
        else rateBuckets.set(key, kept);
    }
}, 60000).unref();

function checkRateLimit(key, maxRequests = config.RATE_LIMIT_MAX) {
    const now = Date.now();
    const cutoff = now - config.RATE_LIMIT_WINDOW_MS;
    const list = (rateBuckets.get(key) || []).filter(t => t > cutoff);
    if (list.length >= maxRequests) {
        rateBuckets.set(key, list);
        return false;
    }
    list.push(now);
    rateBuckets.set(key, list);
    return true;
}

function getClientIp(req) {
    if (config.TRUST_PROXY) {
        const xff = req.headers['x-forwarded-for'];
        if (typeof xff === 'string' && xff.trim()) {
            return xff.split(',')[0].trim();
        }
    }
    return req.socket?.remoteAddress || 'unknown';
}

function hashPassword(password) {
    const salt = crypto.randomBytes(16).toString('hex');
    const derived = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${derived}`;
}

function verifyPassword(password, storedHash) {
    if (typeof storedHash !== 'string' || !storedHash.includes(':')) return false;
    const [salt, hex] = storedHash.split(':');
    if (!salt || !hex) return false;
    const expected = Buffer.from(hex, 'hex');
    const actual = crypto.scryptSync(password, salt, 64);
    if (expected.length !== actual.length) return false;
    return crypto.timingSafeEqual(expected, actual);
}

function generateOpaqueToken() {
    return crypto.randomBytes(32).toString('base64url');
}

function hashToken(token) {
    return crypto.createHmac('sha256', config.SESSION_SECRET).update(String(token)).digest('hex');
}

function parseCookies(req) {
    const header = req.headers.cookie;
    const cookies = Object.create(null);
    if (!header || typeof header !== 'string') return cookies;
    for (const part of header.split(';')) {
        const idx = part.indexOf('=');
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const val = part.slice(idx + 1).trim();
        if (name) {
            try {
                cookies[name] = decodeURIComponent(val);
            } catch {
                cookies[name] = val;
            }
        }
    }
    return cookies;
}

function buildSessionCookie(token, maxAgeSec) {
    const parts = [
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        `Max-Age=${Math.max(0, Math.floor(maxAgeSec))}`
    ];
    if (config.COOKIE_SECURE) parts.push('Secure');
    return parts.join('; ');
}

function buildClearSessionCookie() {
    const parts = [
        `${SESSION_COOKIE_NAME}=`,
        'Path=/',
        'HttpOnly',
        'SameSite=Strict',
        'Max-Age=0'
    ];
    if (config.COOKIE_SECURE) parts.push('Secure');
    return parts.join('; ');
}

function isHostAllowed(req) {
    const host = (req.headers.host || '').toLowerCase().trim();
    if (!host) return false;
    return config.ALLOWED_HOSTS.has(host);
}

function isOriginAllowed(req) {
    const origin = (req.headers.origin || '').toLowerCase().trim();
    if (!origin) return { present: false, allowed: true };
    return { present: true, allowed: config.ALLOWED_ORIGINS.has(origin), origin };
}

function applySecurityHeaders(req, res) {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'geolocation=(), microphone=(), camera=(), payment=()');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');

    // Strict CSP: no inline scripts, no eval, only self-hosted assets
    res.setHeader(
        'Content-Security-Policy',
        [
            "default-src 'self'",
            "script-src 'self'",
            "style-src 'self' 'unsafe-inline'",
            "img-src 'self' data: blob:",
            "connect-src 'self'",
            "font-src 'self'",
            "object-src 'none'",
            "base-uri 'self'",
            "form-action 'self'",
            "frame-ancestors 'none'"
        ].join('; ')
    );

    if (config.COOKIE_SECURE) {
        res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    // Strict CORS: echo only exact allowlisted origins
    const originCheck = isOriginAllowed(req);
    if (originCheck.present && originCheck.allowed) {
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Access-Control-Allow-Credentials', 'true');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-CSRF-Token');
        res.setHeader('Vary', 'Origin');
    }
}

function readJsonBody(req, maxBytes = config.MAX_BODY_BYTES) {
    return new Promise((resolve, reject) => {
        const contentType = (req.headers['content-type'] || '').toLowerCase();
        if (contentType && !contentType.includes('application/json')) {
            const err = new Error('Content-Type must be application/json');
            err.statusCode = 415;
            return reject(err);
        }

        let size = 0;
        const chunks = [];
        req.on('data', (chunk) => {
            size += chunk.length;
            if (size > maxBytes) {
                const err = new Error('Request payload too large');
                err.statusCode = 413;
                req.destroy();
                return reject(err);
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (chunks.length === 0) return resolve({});
            try {
                const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                    const err = new Error('JSON body must be an object');
                    err.statusCode = 400;
                    return reject(err);
                }
                resolve(parsed);
            } catch {
                const err = new Error('Invalid JSON payload');
                err.statusCode = 400;
                reject(err);
            }
        });
        req.on('error', (err) => reject(err));
    });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
    if (res.writableEnded) return true;
    const body = JSON.stringify(data);
    res.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store, no-cache, must-revalidate, private',
        'Pragma': 'no-cache',
        ...extraHeaders
    });
    res.end(body);
    return true;
}

function safeTimingEqualStr(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    const ba = Buffer.from(a);
    const bb = Buffer.from(b);
    if (ba.length !== bb.length) return false;
    return crypto.timingSafeEqual(ba, bb);
}

module.exports = {
    SESSION_COOKIE_NAME,
    checkRateLimit,
    getClientIp,
    hashPassword,
    verifyPassword,
    generateOpaqueToken,
    hashToken,
    parseCookies,
    buildSessionCookie,
    buildClearSessionCookie,
    isHostAllowed,
    isOriginAllowed,
    applySecurityHeaders,
    readJsonBody,
    sendJson,
    safeTimingEqualStr
};
