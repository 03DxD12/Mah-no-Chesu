/**
 * MAHŌ NO CHESU | Elemental Chess
 * js/ai.js - Thin Client AI Coordinator (Delegates Search & Evaluation to Authoritative Backend)
 */

class ChessAI {
    constructor() {
        this.currentRequestId = 0;
    }

    cancelPendingSearch() {
        this.currentRequestId++;
    }

    async getBestMove(engine, difficulty = 'normal', personality = null, matchId = null) {
        const requestId = ++this.currentRequestId;
        if (!matchId || !window.apiClient?.isAuthenticated()) {
            return null;
        }
        try {
            const result = await window.apiClient.requestAIMove(matchId);
            if (requestId !== this.currentRequestId) return null;
            return result;
        } catch (err) {
            console.warn('Server AI request failed:', err.message);
            return null;
        }
    }

    async evaluateBoardAsync(engine) {
        if (!window.apiClient?.isAuthenticated() || !engine) return 0;
        try {
            const res = await window.apiClient.evalFEN(engine.exportFEN());
            return res.score || 0;
        } catch {
            return 0;
        }
    }
}

if (typeof window !== 'undefined') {
    window.ChessAI = ChessAI;
}
