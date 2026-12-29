'use strict';

const crypto = require('node:crypto');
const ChessEngine = require('../../js/chess.js');
const { findBestMove, evaluateBoard } = require('../ai-engine');
const { getDb, logSecurityEvent } = require('../db');
const { readJsonBody, sendJson, getClientIp } = require('../security');
const { requireAuth } = require('../auth-middleware');

const VALID_ELEMENTS = new Set(['fire', 'lightning', 'wind', 'earth', 'ice', 'light', 'water', 'shadow', 'nature', 'arcane']);
const VALID_PIECES = new Set(['p', 'n', 'b', 'r', 'q', 'k']);
const VALID_PROMOS = new Set(['q', 'r', 'b', 'n']);
const VALID_DIFFS = new Set(['easy', 'normal', 'hard', 'arcane']);
const VALID_TIMERS = new Set(['none', '1m', '3m', '5m', '10m', '15m']);

function sanitizeLoadout(raw) {
    const def = { p: 'fire', n: 'lightning', b: 'wind', r: 'earth', q: 'ice', k: 'light' };
    if (!raw || typeof raw !== 'object') return def;
    const out = {};
    for (const p of VALID_PIECES) {
        out[p] = VALID_ELEMENTS.has(raw[p]) ? raw[p] : def[p];
    }
    return out;
}

function getLevelForXp(xp) {
    return Math.max(1, Math.floor(Math.sqrt(Math.max(0, xp) / 25)) + 1);
}

function awardServerMatchCompletion(db, userId, matchRow, winner, reason) {
    const prog = db.prepare('SELECT * FROM progression WHERE user_id = ?').get(userId);
    if (!prog) return null;

    const stats = JSON.parse(prog.stats_json || '{}');
    const achievements = JSON.parse(prog.achievements_json || '{}');

    stats.gamesPlayed = (stats.gamesPlayed || 0) + 1;
    const isDraw = winner === 'Draw';
    const isResign = Boolean(reason && reason.toLowerCase().includes('resign'));
    const isPlayerWin = !isDraw && (
        matchRow.mode === 'pvc'
            ? ((winner === 'White' && matchRow.player_color === 'w') || (winner === 'Black' && matchRow.player_color === 'b'))
            : (!isResign && (winner === 'White' || winner === 'Black'))
    );

    if (isDraw) stats.draws = (stats.draws || 0) + 1;
    else if (isPlayerWin) stats.wins = (stats.wins || 0) + 1;
    else stats.losses = (stats.losses || 0) + 1;

    if (reason && reason.toLowerCase().includes('checkmate')) {
        stats.checkmates = (stats.checkmates || 0) + 1;
    }

    const xpEarned = 20 + (isDraw ? 8 : (isPlayerWin ? 15 : 5));
    const newXp = (prog.xp || 0) + xpEarned;
    const newLevel = getLevelForXp(newXp);

    if (isPlayerWin && !achievements.first_victory?.unlocked) {
        achievements.first_victory = { progress: 1, unlocked: true, unlockedAt: new Date().toISOString() };
    }

    const now = Date.now();
    db.prepare(`
        UPDATE progression
        SET xp = ?, level = ?, stats_json = ?, achievements_json = ?, updated_at = ?
        WHERE user_id = ?
    `).run(newXp, newLevel, JSON.stringify(stats), JSON.stringify(achievements), now, userId);

    const historyEntry = {
        id: crypto.randomUUID(),
        matchId: matchRow.id,
        date: new Date(now).toISOString(),
        winner,
        reason,
        mode: matchRow.mode,
        movesCount: JSON.parse(matchRow.moves_json || '[]').length
    };

    db.prepare(`
        INSERT INTO match_history (id, user_id, match_id, entry_json, created_at)
        VALUES (?, ?, ?, ?, ?)
    `).run(historyEntry.id, userId, matchRow.id, JSON.stringify(historyEntry), now);

    return { xp: newXp, level: newLevel, xpEarned, stats, achievements };
}

async function handleGameRoute(req, res, pathname) {
    const db = getDb();

    // 1. Start a new server-authoritative match
    if (pathname === '/api/match/start' && req.method === 'POST') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        const body = await readJsonBody(req);
        const mode = body.mode === 'pvc' ? 'pvc' : 'pvp';
        const playerColor = body.playerColor === 'b' ? 'b' : 'w';
        const aiDifficulty = VALID_DIFFS.has(body.aiDifficulty) ? body.aiDifficulty : 'normal';
        const aiPersonality = typeof body.aiPersonality === 'string' ? body.aiPersonality.slice(0, 24) : 'kaen';
        const timerMode = VALID_TIMERS.has(body.timerMode) ? body.timerMode : 'none';
        const clockIncrement = Math.max(0, Math.min(60, parseInt(body.clockIncrement || '0', 10) || 0));

        const whiteLoadout = sanitizeLoadout(body.whiteLoadout);
        const blackLoadout = sanitizeLoadout(body.blackLoadout);

        const engine = new ChessEngine();
        const matchId = crypto.randomUUID();
        const now = Date.now();

        db.prepare(`
            INSERT INTO matches (
                id, user_id, mode, player_color, ai_difficulty, ai_personality,
                timer_mode, clock_increment, fen, moves_json, white_loadout_json, black_loadout_json,
                status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, ?, 'active', ?, ?)
        `).run(
            matchId,
            auth.userId,
            mode,
            playerColor,
            aiDifficulty,
            aiPersonality,
            timerMode,
            clockIncrement,
            engine.exportFEN(),
            JSON.stringify(whiteLoadout),
            JSON.stringify(blackLoadout),
            now,
            now
        );

        return sendJson(res, 201, {
            matchId,
            fen: engine.exportFEN(),
            mode,
            playerColor,
            turn: engine.turn
        });
    }

    // 2. Validate & commit a player move on the server
    const moveMatch = pathname.match(/^\/api\/match\/([a-f0-9-]{36})\/move$/i);
    if (moveMatch && req.method === 'POST') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        const matchId = moveMatch[1];
        const match = db.prepare('SELECT * FROM matches WHERE id = ? AND user_id = ?').get(matchId, auth.userId);
        if (!match) {
            return sendJson(res, 404, { error: 'Match not found.' });
        }
        if (match.status !== 'active') {
            return sendJson(res, 409, { error: 'Match has already ended.' });
        }

        const body = await readJsonBody(req);
        const from = Number.isInteger(body.from) ? body.from : -1;
        const to = Number.isInteger(body.to) ? body.to : -1;
        const promotion = VALID_PROMOS.has(body.promotion) ? body.promotion : undefined;

        if (from < 0 || from > 63 || to < 0 || to > 63) {
            return sendJson(res, 400, { error: 'Invalid square coordinates.' });
        }

        const engine = new ChessEngine(match.fen);
        if (match.mode === 'pvc' && engine.turn !== match.player_color) {
            return sendJson(res, 409, { error: 'Not player turn.' });
        }

        const legalMoves = engine.generateLegalMoves(engine.turn);
        const found = legalMoves.find(m => m.from === from && m.to === to && (!m.promotion || m.promotion === (promotion || 'q')));
        if (!found) {
            return sendJson(res, 400, { error: 'Illegal chess move.' });
        }

        const san = engine.generateSAN(found);
        engine.makeMove(found);
        const status = engine.getGameStatus();
        const moves = JSON.parse(match.moves_json || '[]');
        moves.push({ from: found.from, to: found.to, promotion: found.promotion || null, san });

        const now = Date.now();
        let winner = null;
        let reason = null;
        let matchStatus = 'active';
        let progressionUpdate = null;

        if (status.gameOver) {
            matchStatus = 'finished';
            winner = status.winner === 'w' ? 'White' : (status.winner === 'b' ? 'Black' : 'Draw');
            reason = status.reason || 'Game Over';
        }

        db.prepare(`
            UPDATE matches
            SET fen = ?, moves_json = ?, status = ?, winner = ?, reason = ?, updated_at = ?
            WHERE id = ? AND user_id = ?
        `).run(engine.exportFEN(), JSON.stringify(moves), matchStatus, winner, reason, now, matchId, auth.userId);

        if (matchStatus === 'finished') {
            match.moves_json = JSON.stringify(moves);
            progressionUpdate = awardServerMatchCompletion(db, auth.userId, match, winner, reason);
        }

        return sendJson(res, 200, {
            valid: true,
            move: found,
            san,
            fen: engine.exportFEN(),
            gameStatus: status,
            progression: progressionUpdate
        });
    }

    // 3. Server-side AI Move computation
    const aiMatch = pathname.match(/^\/api\/match\/([a-f0-9-]{36})\/ai-move$/i);
    if (aiMatch && req.method === 'POST') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        const matchId = aiMatch[1];
        const match = db.prepare('SELECT * FROM matches WHERE id = ? AND user_id = ?').get(matchId, auth.userId);
        if (!match) return sendJson(res, 404, { error: 'Match not found.' });
        if (match.status !== 'active') return sendJson(res, 409, { error: 'Match has already ended.' });
        if (match.mode !== 'pvc') return sendJson(res, 400, { error: 'AI move only available in PvC mode.' });

        const engine = new ChessEngine(match.fen);
        const aiColor = match.player_color === 'w' ? 'b' : 'w';
        if (engine.turn !== aiColor) {
            return sendJson(res, 409, { error: 'Not AI turn.' });
        }

        const result = findBestMove(match.fen, {
            difficulty: match.ai_difficulty,
            personality: match.ai_personality
        });

        if (!result.bestMove) {
            return sendJson(res, 409, { error: 'No legal AI moves available.' });
        }

        const san = engine.generateSAN(result.bestMove);
        engine.makeMove(result.bestMove);
        const status = engine.getGameStatus();
        const moves = JSON.parse(match.moves_json || '[]');
        moves.push({
            from: result.bestMove.from,
            to: result.bestMove.to,
            promotion: result.bestMove.promotion || null,
            san
        });

        const now = Date.now();
        let winner = null;
        let reason = null;
        let matchStatus = 'active';
        let progressionUpdate = null;

        if (status.gameOver) {
            matchStatus = 'finished';
            winner = status.winner === 'w' ? 'White' : (status.winner === 'b' ? 'Black' : 'Draw');
            reason = status.reason || 'Game Over';
        }

        db.prepare(`
            UPDATE matches
            SET fen = ?, moves_json = ?, status = ?, winner = ?, reason = ?, updated_at = ?
            WHERE id = ? AND user_id = ?
        `).run(engine.exportFEN(), JSON.stringify(moves), matchStatus, winner, reason, now, matchId, auth.userId);

        if (matchStatus === 'finished') {
            match.moves_json = JSON.stringify(moves);
            progressionUpdate = awardServerMatchCompletion(db, auth.userId, match, winner, reason);
        }

        return sendJson(res, 200, {
            bestMove: result.bestMove,
            san,
            depth: result.depth,
            nodes: result.nodes,
            time: result.time,
            fen: engine.exportFEN(),
            gameStatus: status,
            progression: progressionUpdate
        });
    }

    // 4. Resign / Timeout
    const resignMatch = pathname.match(/^\/api\/match\/([a-f0-9-]{36})\/(resign|timeout)$/i);
    if (resignMatch && req.method === 'POST') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        const matchId = resignMatch[1];
        const action = resignMatch[2].toLowerCase();
        const match = db.prepare('SELECT * FROM matches WHERE id = ? AND user_id = ?').get(matchId, auth.userId);
        if (!match) return sendJson(res, 404, { error: 'Match not found.' });
        if (match.status !== 'active') return sendJson(res, 409, { error: 'Match already ended.' });

        const body = await readJsonBody(req);
        const losingColor = body.losingColor === 'b' ? 'b' : 'w';
        const winner = losingColor === 'w' ? 'Black' : 'White';
        const reason = action === 'resign' ? 'Resignation' : 'Time Expired';

        db.prepare(`
            UPDATE matches SET status = 'finished', winner = ?, reason = ?, updated_at = ?
            WHERE id = ? AND user_id = ?
        `).run(winner, reason, Date.now(), matchId, auth.userId);

        const progressionUpdate = awardServerMatchCompletion(db, auth.userId, match, winner, reason);
        return sendJson(res, 200, { ok: true, winner, reason, progression: progressionUpdate });
    }

    // 5. Match History (user-scoped)
    if (pathname === '/api/match/history' && req.method === 'GET') {
        const auth = requireAuth(req, res);
        if (!auth) return true;

        const rows = db.prepare(`
            SELECT entry_json FROM match_history
            WHERE user_id = ?
            ORDER BY created_at DESC
            LIMIT 20
        `).all(auth.userId);

        return sendJson(res, 200, {
            history: rows.map(r => JSON.parse(r.entry_json))
        });
    }

    // 6. Progression GET (server-authoritative)
    if (pathname === '/api/progression' && req.method === 'GET') {
        const auth = requireAuth(req, res);
        if (!auth) return true;

        const row = db.prepare('SELECT * FROM progression WHERE user_id = ?').get(auth.userId);
        if (!row) return sendJson(res, 404, { error: 'Progression not found.' });

        return sendJson(res, 200, {
            profileName: row.profile_name,
            avatarIcon: row.avatar_icon,
            title: row.title,
            auraElement: row.aura_element,
            xp: row.xp,
            level: row.level,
            stats: JSON.parse(row.stats_json || '{}'),
            mastery: JSON.parse(row.mastery_json || '{}'),
            achievements: JSON.parse(row.achievements_json || '{}'),
            completedLessons: JSON.parse(row.completed_lessons_json || '[]'),
            solvedPuzzles: JSON.parse(row.solved_puzzles_json || '{}'),
            dailyChallenges: JSON.parse(row.daily_challenges_json || '{}')
        });
    }

    // 7. Profile Cosmetic Preferences Update (only cosmetic fields, never XP/level/role)
    if (pathname === '/api/progression/profile' && req.method === 'PUT') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        const body = await readJsonBody(req);
        const profileName = typeof body.profileName === 'string'
            ? body.profileName.trim().slice(0, 32) || auth.username
            : auth.username;
        const auraElement = VALID_ELEMENTS.has(body.auraElement) ? body.auraElement : 'fire';

        db.prepare(`
            UPDATE progression
            SET profile_name = ?, aura_element = ?, updated_at = ?
            WHERE user_id = ?
        `).run(profileName, auraElement, Date.now(), auth.userId);

        return sendJson(res, 200, { ok: true, profileName, auraElement });
    }

    // 8. Loadouts & Settings GET / PUT
    if (pathname === '/api/loadout' && req.method === 'GET') {
        const auth = requireAuth(req, res);
        if (!auth) return true;

        const row = db.prepare('SELECT * FROM loadouts WHERE user_id = ?').get(auth.userId);
        if (!row) return sendJson(res, 404, { error: 'Loadout not found.' });

        return sendJson(res, 200, {
            whiteLoadout: JSON.parse(row.white_loadout_json),
            blackLoadout: JSON.parse(row.black_loadout_json),
            customNames: JSON.parse(row.custom_names_json || '{}'),
            savedArmies: JSON.parse(row.saved_armies_json || '[]'),
            favoriteEffects: JSON.parse(row.favorite_effects_json || '[]'),
            settings: JSON.parse(row.settings_json || '{}')
        });
    }

    if (pathname === '/api/loadout' && req.method === 'PUT') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        const body = await readJsonBody(req);
        const white = sanitizeLoadout(body.whiteLoadout);
        const black = sanitizeLoadout(body.blackLoadout);
        const customNames = (body.customNames && typeof body.customNames === 'object')
            ? {
                white: typeof body.customNames.white === 'string' ? body.customNames.white.slice(0, 32) : null,
                black: typeof body.customNames.black === 'string' ? body.customNames.black.slice(0, 32) : null
            }
            : {};

        db.prepare(`
            UPDATE loadouts
            SET white_loadout_json = ?, black_loadout_json = ?, custom_names_json = ?, updated_at = ?
            WHERE user_id = ?
        `).run(JSON.stringify(white), JSON.stringify(black), JSON.stringify(customNames), Date.now(), auth.userId);

        return sendJson(res, 200, { ok: true, whiteLoadout: white, blackLoadout: black });
    }

    // 9. Static evaluation endpoint (authenticated)
    if (pathname === '/api/dev/eval' && req.method === 'POST') {
        const auth = requireAuth(req, res, { requireCsrf: true });
        if (!auth) return true;

        const body = await readJsonBody(req);
        if (typeof body.fen !== 'string' || body.fen.length > 120) {
            return sendJson(res, 400, { error: 'Valid FEN required.' });
        }
        try {
            const eng = new ChessEngine(body.fen);
            const score = evaluateBoard(eng);
            return sendJson(res, 200, { score });
        } catch {
            return sendJson(res, 400, { error: 'Invalid FEN.' });
        }
    }

    // Log any unknown API route probing
    if (pathname.startsWith('/api/')) {
        logSecurityEvent('unknown_api_probe', {
            ip: getClientIp(req),
            origin: req.headers.origin || null,
            detail: `${req.method} ${pathname}`
        });
        return sendJson(res, 404, { error: 'Endpoint not found.' });
    }

    return false;
}

module.exports = { handleGameRoute };

