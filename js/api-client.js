/**
 * MAHŌ NO CHESU | Elemental Chess
 * js/api-client.js - Authenticated Backend API Client (HttpOnly Session + CSRF)
 */

class ApiClient {
    constructor() {
        this.user = null;
        this.csrfToken = null;
    }

    isAuthenticated() {
        return Boolean(this.user && this.csrfToken);
    }

    async request(url, { method = 'GET', body = null } = {}) {
        const headers = {};
        if (body !== null) {
            headers['Content-Type'] = 'application/json';
        }
        if (method !== 'GET' && method !== 'HEAD' && this.csrfToken) {
            headers['X-CSRF-Token'] = this.csrfToken;
        }

        const res = await fetch(url, {
            method,
            headers,
            credentials: 'same-origin',
            body: body !== null ? JSON.stringify(body) : undefined
        });

        let data = {};
        try {
            data = await res.json();
        } catch {
            data = {};
        }

        if (!res.ok) {
            const err = new Error(data.error || `Request failed (${res.status})`);
            err.status = res.status;
            err.data = data;
            if (res.status === 401) {
                this.user = null;
                this.csrfToken = null;
            }
            throw err;
        }

        return data;
    }

    async refreshSession() {
        try {
            const data = await this.request('/api/auth/me');
            if (data.authenticated && data.user) {
                this.user = data.user;
                this.csrfToken = data.csrfToken;
                return true;
            }
        } catch {
            // Backend unreachable or unauthenticated
        }
        this.user = null;
        this.csrfToken = null;
        return false;
    }

    async register(username, password) {
        const data = await this.request('/api/auth/register', {
            method: 'POST',
            body: { username, password }
        });
        this.user = data.user;
        this.csrfToken = data.csrfToken;
        return data;
    }

    async login(username, password) {
        const data = await this.request('/api/auth/login', {
            method: 'POST',
            body: { username, password }
        });
        this.user = data.user;
        this.csrfToken = data.csrfToken;
        return data;
    }

    async logout() {
        try {
            await this.request('/api/auth/logout', { method: 'POST', body: {} });
        } finally {
            this.user = null;
            this.csrfToken = null;
        }
    }

    startMatch(payload) {
        return this.request('/api/match/start', { method: 'POST', body: payload });
    }

    submitMove(matchId, move) {
        return this.request(`/api/match/${encodeURIComponent(matchId)}/move`, {
            method: 'POST',
            body: {
                from: move.from,
                to: move.to,
                promotion: move.promotion || undefined
            }
        });
    }

    requestAIMove(matchId) {
        return this.request(`/api/match/${encodeURIComponent(matchId)}/ai-move`, {
            method: 'POST',
            body: {}
        });
    }

    resignMatch(matchId, losingColor) {
        return this.request(`/api/match/${encodeURIComponent(matchId)}/resign`, {
            method: 'POST',
            body: { losingColor }
        });
    }

    timeoutMatch(matchId, losingColor) {
        return this.request(`/api/match/${encodeURIComponent(matchId)}/timeout`, {
            method: 'POST',
            body: { losingColor }
        });
    }

    getMatchHistory() {
        return this.request('/api/match/history');
    }

    getProgression() {
        return this.request('/api/progression');
    }

    updateProfile(profileName, auraElement) {
        return this.request('/api/progression/profile', {
            method: 'PUT',
            body: { profileName, auraElement }
        });
    }

    getLoadout() {
        return this.request('/api/loadout');
    }

    saveLoadout(whiteLoadout, blackLoadout, customNames) {
        return this.request('/api/loadout', {
            method: 'PUT',
            body: { whiteLoadout, blackLoadout, customNames }
        });
    }

    evalFEN(fen) {
        return this.request('/api/dev/eval', {
            method: 'POST',
            body: { fen }
        });
    }
}

if (typeof window !== 'undefined') {
    window.ApiClient = ApiClient;
    window.apiClient = new ApiClient();
}

