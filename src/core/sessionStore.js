const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sanitizeUserInput, redactSecrets } = require('./promptGuard');

/**
 * Gestionnaire de sessions isolees style OpenClaw avec compaction automatique.
 * Persiste atomiquement dans DATA_DIR/sessions.json.
 */

const SESSION_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_SESSIONS = 50;
const MAX_MESSAGES_BEFORE_COMPACT = 16;
const KEEP_RECENT_MESSAGES = 8;
const MAX_SUMMARY_CHARS = 2000;

let cache = null;

function sessionsFilePath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    return path.join(dir, 'sessions.json');
}

function loadSessions() {
    if (cache) return cache;
    try {
        const raw = fs.readFileSync(sessionsFilePath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            cache = parsed;
            return cache;
        }
    } catch (_) { /* premier demarrage */ }
    cache = {};
    return cache;
}

function saveSessions() {
    if (!cache) return;
    try {
        const file = sessionsFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (_) { /* ignore si disque lecture seule */ }
}

function isValidSessionId(id) {
    return typeof id === 'string' && SESSION_ID_RE.test(id);
}

function pruneOldSessions(store) {
    const ids = Object.keys(store);
    if (ids.length <= MAX_SESSIONS) return;
    ids.sort((a, b) => (store[a].updatedAt || 0) - (store[b].updatedAt || 0));
    const toRemove = ids.length - MAX_SESSIONS;
    for (let i = 0; i < toRemove; i++) {
        delete store[ids[i]];
    }
}

function createSession(title = 'Nouvelle session') {
    const store = loadSessions();
    const id = `sess_${crypto.randomBytes(12).toString('hex')}`;
    const now = Date.now();
    store[id] = {
        id,
        title: sanitizeUserInput(title, 80) || 'Nouvelle session',
        summary: '',
        messages: [],
        createdAt: now,
        updatedAt: now
    };
    pruneOldSessions(store);
    saveSessions();
    return store[id];
}

function getSession(id) {
    if (!isValidSessionId(id)) return null;
    const store = loadSessions();
    return Object.prototype.hasOwnProperty.call(store, id) ? store[id] : null;
}

function listSessions() {
    const store = loadSessions();
    return Object.values(store)
        .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
        .map(s => ({
            id: s.id,
            title: s.title,
            messageCount: Array.isArray(s.messages) ? s.messages.length : 0,
            hasSummary: Boolean(s.summary),
            createdAt: s.createdAt,
            updatedAt: s.updatedAt
        }));
}

function deleteSession(id) {
    if (!isValidSessionId(id)) return false;
    const store = loadSessions();
    if (!Object.prototype.hasOwnProperty.call(store, id)) return false;
    delete store[id];
    saveSessions();
    return true;
}

function compactSessionIfNeeded(session) {
    if (!Array.isArray(session.messages) || session.messages.length <= MAX_MESSAGES_BEFORE_COMPACT) {
        return false;
    }
    const splitIndex = session.messages.length - KEEP_RECENT_MESSAGES;
    const older = session.messages.slice(0, splitIndex);
    const recent = session.messages.slice(splitIndex);

    const digestLines = older.map(m => {
        const prefix = m.role === 'assistant' ? 'AI' : 'U';
        return `${prefix}: ${String(m.content || '').slice(0, 140)}`;
    });
    const combined = [session.summary, ...digestLines].filter(Boolean).join('\n');
    session.summary = combined.slice(-MAX_SUMMARY_CHARS);
    session.messages = recent;
    return true;
}

function appendTurn(id, userText, assistantText) {
    const session = getSession(id);
    if (!session) return null;
    const now = Date.now();
    session.messages.push(
        { role: 'user', content: sanitizeUserInput(userText, 4000), at: now },
        { role: 'assistant', content: redactSecrets(String(assistantText || '')).slice(0, 8000), at: now }
    );
    compactSessionIfNeeded(session);
    session.updatedAt = now;
    saveSessions();
    return session;
}

module.exports = {
    isValidSessionId,
    createSession,
    getSession,
    listSessions,
    deleteSession,
    appendTurn,
    compactSessionIfNeeded
};
