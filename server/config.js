'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT_DIR = path.resolve(__dirname, '..');

function loadEnvFile() {
    const envPath = path.join(ROOT_DIR, '.env');
    if (!fs.existsSync(envPath)) return;
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        const eqIdx = line.indexOf('=');
        if (eqIdx <= 0) continue;
        const key = line.slice(0, eqIdx).trim();
        let val = line.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
            val = val.slice(1, -1);
        }
        if (!(key in process.env)) {
            process.env[key] = val;
        }
    }
}

loadEnvFile();

const NODE_ENV = process.env.NODE_ENV || 'development';
const IS_PROD = NODE_ENV === 'production';

const rawSecret = process.env.SESSION_SECRET || '';
if (IS_PROD && (!rawSecret || rawSecret.includes('replace-with') || rawSecret.length < 32)) {
    throw new Error('FATAL: SESSION_SECRET must be a strong >=32-char secret in production.');
}

const SESSION_SECRET = rawSecret || crypto.randomBytes(32).toString('hex');

const parseList = (val, fallback) => {
    const src = (val && val.trim()) ? val : fallback;
    return src.split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
};

module.exports = {
    ROOT_DIR,
    NODE_ENV,
    IS_PROD,
    HOST: process.env.HOST || '127.0.0.1',
    PORT: parseInt(process.env.PORT || '8765', 10),
    ALLOWED_ORIGINS: new Set(parseList(process.env.ALLOWED_ORIGINS, 'http://127.0.0.1:8765,http://localhost:8765')),
    ALLOWED_HOSTS: new Set(parseList(process.env.ALLOWED_HOSTS, '127.0.0.1:8765,localhost:8765')),
    SESSION_SECRET,
    DB_PATH: path.resolve(ROOT_DIR, process.env.DB_PATH || 'data/maho_no_chesu.db'),
    SESSION_TTL_MS: Math.max(1, parseInt(process.env.SESSION_TTL_HOURS || '24', 10)) * 3600 * 1000,
    COOKIE_SECURE: IS_PROD || process.env.COOKIE_SECURE === 'true',
    TRUST_PROXY: process.env.TRUST_PROXY === 'true',
    RATE_LIMIT_WINDOW_MS: parseInt(process.env.RATE_LIMIT_WINDOW_MS || '60000', 10),
    RATE_LIMIT_MAX: parseInt(process.env.RATE_LIMIT_MAX || '120', 10),
    AUTH_RATE_LIMIT_MAX: parseInt(process.env.AUTH_RATE_LIMIT_MAX || '15', 10),
    MAX_BODY_BYTES: parseInt(process.env.MAX_BODY_BYTES || '32768', 10)
};

