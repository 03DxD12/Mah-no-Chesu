'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const config = require('./config');

let dbInstance = null;

function getDb() {
    if (dbInstance) return dbInstance;

    const dir = path.dirname(config.DB_PATH);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }

    const db = new DatabaseSync(config.DB_PATH);
    db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;

        CREATE TABLE IF NOT EXISTS users (
            id TEXT PRIMARY KEY,
            username TEXT NOT NULL UNIQUE COLLATE NOCASE,
            password_hash TEXT NOT NULL,
            role TEXT NOT NULL DEFAULT 'player' CHECK (role IN ('player', 'admin')),
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
            created_at INTEGER NOT NULL,
            last_login_at INTEGER
        );

        CREATE TABLE IF NOT EXISTS sessions (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            csrf_token TEXT NOT NULL,
            origin TEXT,
            ip TEXT,
            user_agent TEXT,
            expires_at INTEGER NOT NULL,
            revoked_at INTEGER,
            created_at INTEGER NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

        CREATE TABLE IF NOT EXISTS matches (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            mode TEXT NOT NULL CHECK (mode IN ('pvc', 'pvp')),
            player_color TEXT NOT NULL CHECK (player_color IN ('w', 'b')),
            ai_difficulty TEXT NOT NULL DEFAULT 'normal',
            ai_personality TEXT NOT NULL DEFAULT 'kaen',
            timer_mode TEXT NOT NULL DEFAULT 'none',
            clock_increment INTEGER NOT NULL DEFAULT 0,
            fen TEXT NOT NULL,
            moves_json TEXT NOT NULL DEFAULT '[]',
            white_loadout_json TEXT NOT NULL,
            black_loadout_json TEXT NOT NULL,
            status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'finished')),
            winner TEXT,
            reason TEXT,
            stats_json TEXT NOT NULL DEFAULT '{}',
            created_at INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_matches_user ON matches(user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS progression (
            user_id TEXT PRIMARY KEY,
            profile_name TEXT NOT NULL DEFAULT 'Arcane Tactician',
            avatar_icon TEXT NOT NULL DEFAULT '🧙',
            title TEXT NOT NULL DEFAULT 'Apprentice Initiate',
            aura_element TEXT NOT NULL DEFAULT 'fire',
            xp INTEGER NOT NULL DEFAULT 0,
            level INTEGER NOT NULL DEFAULT 1,
            stats_json TEXT NOT NULL DEFAULT '{}',
            mastery_json TEXT NOT NULL DEFAULT '{}',
            achievements_json TEXT NOT NULL DEFAULT '{}',
            completed_lessons_json TEXT NOT NULL DEFAULT '[]',
            solved_puzzles_json TEXT NOT NULL DEFAULT '{}',
            daily_challenges_json TEXT NOT NULL DEFAULT '{}',
            updated_at INTEGER NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS loadouts (
            user_id TEXT PRIMARY KEY,
            white_loadout_json TEXT NOT NULL,
            black_loadout_json TEXT NOT NULL,
            custom_names_json TEXT NOT NULL DEFAULT '{}',
            saved_armies_json TEXT NOT NULL DEFAULT '[]',
            favorite_effects_json TEXT NOT NULL DEFAULT '[]',
            settings_json TEXT NOT NULL DEFAULT '{}',
            updated_at INTEGER NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS match_history (
            id TEXT PRIMARY KEY,
            user_id TEXT NOT NULL,
            match_id TEXT,
            entry_json TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_history_user ON match_history(user_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS security_audit_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            event_type TEXT NOT NULL,
            user_id TEXT,
            ip TEXT,
            origin TEXT,
            detail TEXT,
            created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_audit_time ON security_audit_log(created_at DESC);
    `);

    dbInstance = db;
    return dbInstance;
}

function logSecurityEvent(eventType, { userId = null, ip = null, origin = null, detail = '' } = {}) {
    try {
        const db = getDb();
        db.prepare(`
            INSERT INTO security_audit_log (event_type, user_id, ip, origin, detail, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `).run(
            String(eventType).slice(0, 64),
            userId ? String(userId).slice(0, 64) : null,
            ip ? String(ip).slice(0, 64) : null,
            origin ? String(origin).slice(0, 255) : null,
            String(detail || '').slice(0, 512),
            Date.now()
        );
    } catch {
        // Audit logging must never crash request handling
    }
}

module.exports = {
    getDb,
    logSecurityEvent
};

