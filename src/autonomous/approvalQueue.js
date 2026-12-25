const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');

/**
 * File d'approbations humaines et notifications proactives (Dots / Muse / OpenClaw).
 * Ecritures atomiques et transitions d'etat a usage unique (anti-rejeu).
 */

const MAX_NOTIFICATIONS = 100;
const MAX_APPROVALS = 50;
const APPROVAL_ID_RE = /^apr_[a-f0-9]{16}$/;
const NOTIF_ID_RE = /^ntf_[a-f0-9]{16}$/;

let stateCache = null;

function storePath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    return path.join(dir, 'notifications.json');
}

function loadState() {
    if (stateCache) return stateCache;
    try {
        const raw = fs.readFileSync(storePath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            stateCache = {
                notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
                approvals: Array.isArray(parsed.approvals) ? parsed.approvals : []
            };
            return stateCache;
        }
    } catch (_) { /* premier demarrage */ }
    stateCache = { notifications: [], approvals: [] };
    return stateCache;
}

function saveState() {
    if (!stateCache) return;
    try {
        const file = storePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(stateCache, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (_) { /* ignore si disque lecture seule */ }
}

function pushNotification({ type = 'info', title, message, taskId = '' }) {
    const st = loadState();
    const entry = {
        id: `ntf_${crypto.randomBytes(8).toString('hex')}`,
        type: ['info', 'task_completed', 'approval_required', 'security_alert'].includes(type) ? type : 'info',
        title: sanitizeUserInput(title, 120) || 'Notification Tranche AI',
        message: redactSecrets(sanitizeUserInput(message, 600)),
        taskId: String(taskId || '').slice(0, 64),
        read: false,
        createdAt: new Date().toISOString()
    };
    st.notifications.unshift(entry);
    if (st.notifications.length > MAX_NOTIFICATIONS) {
        st.notifications = st.notifications.slice(0, MAX_NOTIFICATIONS);
    }
    saveState();
    return entry;
}

function listNotifications(unreadOnly = false) {
    const st = loadState();
    return unreadOnly ? st.notifications.filter(n => !n.read) : st.notifications.slice();
}

function markNotificationRead(id) {
    if (!NOTIF_ID_RE.test(String(id || ''))) return false;
    const st = loadState();
    const found = st.notifications.find(n => n.id === id);
    if (!found) return false;
    found.read = true;
    saveState();
    return true;
}

function createApprovalRequest({ taskId = '', action, reason }) {
    const st = loadState();
    const req = {
        id: `apr_${crypto.randomBytes(8).toString('hex')}`,
        taskId: String(taskId || '').slice(0, 64),
        action: sanitizeUserInput(action, 120) || 'action_sensible',
        reason: redactSecrets(sanitizeUserInput(reason, 400)),
        status: 'pending',
        createdAt: new Date().toISOString(),
        decidedAt: null
    };
    st.approvals.unshift(req);
    if (st.approvals.length > MAX_APPROVALS) {
        st.approvals = st.approvals.slice(0, MAX_APPROVALS);
    }
    saveState();
    pushNotification({
        type: 'approval_required',
        title: `Approbation requise : ${req.action}`,
        message: req.reason || 'Validation humaine necessaire avant execution.',
        taskId: req.taskId
    });
    return req;
}

function listApprovals(statusFilter = '') {
    const st = loadState();
    if (statusFilter) {
        return st.approvals.filter(a => a.status === statusFilter);
    }
    return st.approvals.slice();
}

function decideApproval(id, decision) {
    if (!APPROVAL_ID_RE.test(String(id || ''))) {
        throw new Error('Identifiant d approbation invalide.');
    }
    if (decision !== 'approved' && decision !== 'rejected') {
        throw new Error('Decision invalide (approved ou rejected).');
    }
    const st = loadState();
    const found = st.approvals.find(a => a.id === id);
    if (!found) {
        throw new Error('Demande d approbation introuvable.');
    }
    if (found.status !== 'pending') {
        throw new Error('Cette demande d approbation a deja ete traitee.');
    }
    found.status = decision;
    found.decidedAt = new Date().toISOString();
    saveState();
    return { ...found };
}

module.exports = {
    APPROVAL_ID_RE,
    NOTIF_ID_RE,
    pushNotification,
    listNotifications,
    markNotificationRead,
    createApprovalRequest,
    listApprovals,
    decideApproval
};
