const fs = require('fs');
const path = require('path');
const { redactSecrets } = require('../core/promptGuard');

/**
 * Journal d'audit OpenClaw (DATA_DIR/audit.jsonl).
 * Borne a 500 entrees recentes, avec redaction systematique des secrets.
 */

const MAX_AUDIT_LINES = 500;

function auditFilePath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    return path.join(dir, 'audit.jsonl');
}

function appendAuditEvent(event, meta = {}) {
    try {
        const file = auditFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const safeMeta = JSON.parse(redactSecrets(JSON.stringify(meta || {})));
        const entry = {
            at: new Date().toISOString(),
            event: String(event || 'unknown').slice(0, 80),
            meta: safeMeta
        };
        let lines = [];
        try {
            lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
        } catch (_) { /* nouveau fichier */ }
        lines.push(JSON.stringify(entry));
        if (lines.length > MAX_AUDIT_LINES) {
            lines = lines.slice(-MAX_AUDIT_LINES);
        }
        const tmp = `${file}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, `${lines.join('\n')}\n`, 'utf8');
        fs.renameSync(tmp, file);
    } catch (_) { /* ignore si disque lecture seule */ }
}

function readRecentAuditEvents(limit = 50) {
    const capped = Math.max(1, Math.min(200, Number(limit) || 50));
    try {
        const lines = fs.readFileSync(auditFilePath(), 'utf8').split('\n').filter(Boolean);
        return lines.slice(-capped).map(l => JSON.parse(l));
    } catch (_) {
        return [];
    }
}

module.exports = {
    appendAuditEvent,
    readRecentAuditEvents
};
