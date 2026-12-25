const { sidecarRequest, startVoiceSidecar } = require('./voiceIdBridge');
const { createApprovalRequest, listApprovals } = require('../autonomous/approvalQueue');
const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');

/**
 * Controleur Node.js Mode Pilot Windows (Jalon V3 OpenUltron durci).
 * - Inspection lecture seule des fenetres autorisees
 * - Liste noire stricte cote Node + cote Python (defense en profondeur)
 * - Aucune action souris/clavier sans approbation humaine explicite a usage unique
 */

const ALLOWED_PILOT_ACTIONS = new Set(['focus_window', 'click_control', 'type_text']);
const FORBIDDEN_TARGET_RE = /(powershell|cmd\.exe|invite de commandes|windows terminal|regedit|registre|taskmgr|gestionnaire des taches|1password|bitwarden|keepass|credential|controle de compte|\buac\b|paiement|checkout|banque|carte bancaire|metamask)/i;
const FORBIDDEN_CONTROL_RE = /(password|mot de passe|passcode|code pin|\bcvv\b|\bcvc\b|secret|api key|token)/i;
const SENDKEYS_MODIFIER_RE = /[{}[\]^%+~]/g;

const pendingPilotActions = new Map();
const PENDING_TTL_MS = 10 * 60 * 1000;

function pruneExpiredPayloads() {
    const now = Date.now();
    for (const [k, entry] of pendingPilotActions.entries()) {
        if (now - entry.createdAt > PENDING_TTL_MS) {
            pendingPilotActions.delete(k);
        }
    }
}

function validatePilotProposal({ actionType, windowTitle, controlName = '', text = '' } = {}) {
    const cleanAction = String(actionType || '').trim();
    if (!ALLOWED_PILOT_ACTIONS.has(cleanAction)) {
        throw new Error(`Action Pilot interdite : ${cleanAction}`);
    }
    const cleanWin = sanitizeUserInput(windowTitle, 120);
    if (!cleanWin) throw new Error('Titre de fenetre cible requis.');
    if (FORBIDDEN_TARGET_RE.test(cleanWin)) {
        throw new Error('Securite Pilot : fenetre systeme, terminal ou bancaire interdite.');
    }

    let cleanCtrl = '';
    if (cleanAction !== 'focus_window') {
        cleanCtrl = sanitizeUserInput(controlName, 100);
        if (!cleanCtrl) throw new Error('Nom du controle UI requis.');
        if (FORBIDDEN_CONTROL_RE.test(cleanCtrl)) {
            throw new Error('Securite Pilot : interaction interdite sur un champ sensible ou mot de passe.');
        }
    }

    let cleanText = '';
    if (cleanAction === 'type_text') {
        cleanText = sanitizeUserInput(text, 400).replace(SENDKEYS_MODIFIER_RE, '').trim();
        if (!cleanText) throw new Error('Texte a saisir vide ou bloque.');
    }

    return {
        actionType: cleanAction,
        windowTitle: cleanWin,
        controlName: cleanCtrl,
        text: cleanText
    };
}

async function listPilotWindows() {
    startVoiceSidecar();
    const res = await sidecarRequest('/pilot/windows', 'GET', null, 5000);
    const windows = Array.isArray(res.windows) ? res.windows : [];
    return windows.map(w => ({
        title: redactSecrets(String(w.title || '')).slice(0, 120),
        className: String(w.className || '').slice(0, 64),
        blocked: Boolean(w.blocked) || FORBIDDEN_TARGET_RE.test(String(w.title || ''))
    }));
}

async function inspectPilotWindow(windowTitle) {
    const cleanWin = sanitizeUserInput(windowTitle, 120);
    if (!cleanWin) throw new Error('Titre de fenetre requis.');
    if (FORBIDDEN_TARGET_RE.test(cleanWin)) {
        throw new Error('Securite Pilot : inspection interdite sur cette fenetre.');
    }
    startVoiceSidecar();
    const res = await sidecarRequest('/pilot/inspect', 'POST', { windowTitle: cleanWin }, 6000);
    return {
        windowTitle: redactSecrets(String(res.windowTitle || cleanWin)),
        controls: Array.isArray(res.controls) ? res.controls.slice(0, 40) : []
    };
}

function proposePilotAction(rawPayload = {}) {
    pruneExpiredPayloads();
    const validated = validatePilotProposal(rawPayload);
    const summary = validated.actionType === 'focus_window'
        ? `Activer la fenetre "${validated.windowTitle}"`
        : validated.actionType === 'click_control'
            ? `Cliquer sur "${validated.controlName}" dans "${validated.windowTitle}"`
            : `Saisir du texte (${validated.text.length} car.) dans "${validated.controlName}" sur "${validated.windowTitle}"`;

    const approval = createApprovalRequest({
        action: `pilot:${validated.actionType}`,
        reason: `${summary}. Astuce : bougez la souris ou appuyez sur Echap pour interrompre.`
    });

    pendingPilotActions.set(approval.id, {
        payload: validated,
        createdAt: Date.now()
    });

    return {
        status: 'awaiting_approval',
        approvalId: approval.id,
        proposal: validated
    };
}

async function executeApprovedPilotAction(approvalId) {
    pruneExpiredPayloads();
    const cleanId = String(approvalId || '').trim();
    const entry = pendingPilotActions.get(cleanId);
    if (!entry) {
        throw new Error('Aucune action Pilot en attente ou deja executee pour cet identifiant.');
    }

    const approvals = listApprovals();
    const record = approvals.find(a => a.id === cleanId);
    if (!record || record.status !== 'approved') {
        throw new Error('Execution Pilot refusee : approbation humaine non validee.');
    }

    // Usage unique strict (anti-rejeu)
    pendingPilotActions.delete(cleanId);
    startVoiceSidecar();
    return sidecarRequest('/pilot/execute', 'POST', entry.payload, 10000);
}

module.exports = {
    ALLOWED_PILOT_ACTIONS,
    FORBIDDEN_TARGET_RE,
    FORBIDDEN_CONTROL_RE,
    validatePilotProposal,
    listPilotWindows,
    inspectPilotWindow,
    proposePilotAction,
    executeApprovedPilotAction
};
