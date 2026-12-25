const path = require('path');
require('dotenv').config({ path: process.env.ENV_PATH || path.join(__dirname, '..', '..', '.env') });
const express = require('express');
const cors = require('cors');

const { Agent } = require('../core/agentCore');
const {
    ALLOWED_MEMORY_FILES,
    WRITABLE_MEMORY_FILES,
    readMemoryFile,
    writeMemoryFile
} = require('../core/memoryManager');
const {
    runWithUserKeys,
    getEffectiveAzureSpeechKey,
    getEffectiveAzureSpeechRegion
} = require('../core/requestContext');
const {
    getVaultPublicSummary,
    updateVault
} = require('../core/keyVault');
const {
    VALID_PROVIDERS,
    VALID_TASK_MODES,
    checkHealth,
    setActiveProvider,
    chatMessages,
    getLastUsedProvider,
    consumeFailoverNotice,
    consumeRoutingMeta
} = require('../core/llmClient');
const {
    isValidSessionId,
    createSession,
    getSession,
    listSessions,
    deleteSession,
    appendTurn
} = require('../core/sessionStore');
const { mcpRegistry } = require('../mcp/mcpRegistry');
const {
    getOutlookStatus,
    disconnectOutlook,
    startOutlookPkceLogin,
    completeOutlookPkceCallback,
    startOutlookDeviceLogin,
    pollOutlookDeviceLogin
} = require('../connectors/outlookConnector');
const { handleMcpJsonRpc } = require('../mcp/mcpServer');
const { listSkills, createSkillTools } = require('../skills/skillRegistry');
const { runDeepSeekReasoning } = require('../skills/deepseekSkill');
const { searchNotion, readNotionPageBlocks, createNotionPage } = require('../skills/notionSkill');
const { transcribeWithParakeet } = require('../skills/parakeetSkill');
const { listVoices, synthesizeSpeech } = require('../skills/voiceSkill');
const {
    startVoiceSidecar,
    getVoiceSidecarStatus,
    sidecarRequest,
    enrollOwnerVoice,
    clearOwnerVoice,
    verifyOwnerVoice
} = require('../skills/voiceIdBridge');
const {
    createScheduledTask,
    listScheduledTasks,
    updateTaskStatus,
    unlockApprovedTask,
    rejectApprovedTask,
    deleteScheduledTask,
    runTaskNow,
    startScheduler
} = require('../autonomous/taskScheduler');
const {
    listNotifications,
    markNotificationRead,
    listApprovals,
    decideApproval
} = require('../autonomous/approvalQueue');
const { listSandboxDir, readSandboxFile } = require('../autonomous/localSandbox');
const { listRecentEmails, summarizeEmails, prepareEmailSend } = require('../majordome/mailSkill');
const { listUpcomingEvents, scheduleMeeting, deleteEvent } = require('../majordome/calendarSkill');
const { recommendProducts, prepareOrderIntent } = require('../majordome/shoppingSkill');
const {
    runPcDiagnosticReport,
    probeNvidiaVram,
    checkToolPrerequisites,
    checkLocalPort,
    analyzeMobileTelemetry
} = require('../diagnostics/systemDiagSkill');
const {
    listPilotWindows,
    inspectPilotWindow,
    proposePilotAction,
    executeApprovedPilotAction
} = require('../skills/pilotSkill');
const { appendAuditEvent, readRecentAuditEvents } = require('./auditLog');
const {
    getClientIp,
    requireGatewayAuth,
    createRateLimiter,
    securityHeadersMiddleware,
    buildCorsOptions,
    resolveSessionSecret,
    sanitizeHistory
} = require('./security');

const PORT = Number(process.env.PORT) || 3020;
const HOST = process.env.HOST || '127.0.0.1';
const extraOrigins = String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);

// Initialise le secret de session en memoire (jamais logge)
resolveSessionSecret();

const app = express();
const sseClients = new Set();
const recentVoiceTurns = [];

function broadcastSseEvent(eventName, payload) {
    const line = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
        try {
            res.write(line);
        } catch (_) {
            sseClients.delete(res);
        }
    }
}
const mainAgent = new Agent(
    'Tranche AI',
    createSkillTools(),
    'Tu es Tranche AI, un assistant personnel persistant, rapide et securise.',
    {
        beforeTool: (info) => appendAuditEvent('agent.tool.start', { tool: info.tool }),
        afterTool: (info) => appendAuditEvent('agent.tool.end', { tool: info.tool, ok: info.ok }),
        beforeReply: (info) => appendAuditEvent('agent.reply', { steps: info.steps, toolCount: info.toolCount })
    }
);

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(securityHeadersMiddleware);
app.use(cors(buildCorsOptions(extraOrigins)));
const jsonDefaultParser = express.json({ limit: '1mb' });
const LARGE_AUDIO_PATHS = new Set([
    '/api/chat',
    '/api/voice/transcribe',
    '/api/voice/voice-id/enroll',
    '/api/voice/voice-id/verify'
]);
app.use((req, res, next) => {
    if (LARGE_AUDIO_PATHS.has(req.path)) return next();
    return jsonDefaultParser(req, res, next);
});

// Contexte BYOK par requete (cles uniquement en memoire, jamais sur disque)
app.use((req, _res, next) => {
    const preferredProvider = String(req.headers['x-user-llm-provider'] || '').trim().toLowerCase();
    const keys = {
        deepseekKey: String(req.headers['x-user-deepseek-key'] || '').trim(),
        deepseekModel: String(req.headers['x-user-deepseek-model'] || '').trim(),
        groqKey: String(req.headers['x-user-groq-key'] || '').trim(),
        groqModel: String(req.headers['x-user-groq-model'] || '').trim(),
        geminiKey: String(req.headers['x-user-gemini-key'] || '').trim(),
        geminiModel: String(req.headers['x-user-gemini-model'] || '').trim(),
        openaiKey: String(req.headers['x-user-openai-key'] || '').trim(),
        anthropicKey: String(req.headers['x-user-anthropic-key'] || '').trim(),
        anthropicModel: String(req.headers['x-user-anthropic-model'] || '').trim(),
        notionKey: String(req.headers['x-user-notion-key'] || '').trim(),
        parakeetKey: String(req.headers['x-user-parakeet-key'] || '').trim(),
        azureSpeechKey: String(req.headers['x-user-azure-speech-key'] || '').trim(),
        azureSpeechRegion: String(req.headers['x-user-azure-speech-region'] || '').trim(),
        googleToken: String(req.headers['x-user-google-token'] || '').trim(),
        preferredProvider: VALID_PROVIDERS.includes(preferredProvider) ? preferredProvider : ''
    };
    runWithUserKeys(keys, () => next());
});

const apiReadLimit = createRateLimiter({
    windowMs: 60 * 1000,
    max: 120,
    keyFn: req => `read:${getClientIp(req)}`,
    message: 'Trop de requetes API. Patientez une minute.'
});

const aiChatLimit = createRateLimiter({
    windowMs: 60 * 1000,
    max: 30,
    keyFn: req => `chat:${getClientIp(req)}`,
    message: 'Limite de requetes IA atteinte. Patientez une minute.'
});

const configWriteLimit = createRateLimiter({
    windowMs: 60 * 1000,
    max: 20,
    keyFn: req => `cfg:${getClientIp(req)}`,
    message: 'Trop de changements de configuration.'
});

app.use('/api', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
});

const APP_VERSION_CODE = 2;
const APP_VERSION_NAME = '1.0.1';
const DEFAULT_UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/Tranche-X1/tranche-ai-android/main/version.json';

function isSafeHttpsApkUrl(rawUrl) {
    try {
        const u = new URL(String(rawUrl || '').trim());
        return u.protocol === 'https:';
    } catch (_) {
        return false;
    }
}

app.get('/api/app/version', apiReadLimit, async (_req, res) => {
    const current = { versionCode: APP_VERSION_CODE, versionName: APP_VERSION_NAME };
    const manifestUrl = String(process.env.TRANCHE_UPDATE_MANIFEST_URL || DEFAULT_UPDATE_MANIFEST_URL).trim();
    if (!manifestUrl || !isSafeHttpsApkUrl(manifestUrl)) {
        return res.json({
            success: true,
            current,
            updateAvailable: false,
            latest: current,
            configured: false
        });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
        const r = await fetch(manifestUrl, { redirect: 'manual', signal: controller.signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const data = await r.json();
        const remoteCode = Number(data?.versionCode) || 0;
        const remoteName = String(data?.versionName || '').slice(0, 32);
        const apkUrl = isSafeHttpsApkUrl(data?.apkUrl) ? String(data.apkUrl).slice(0, 400) : '';
        const sha256 = /^[a-f0-9]{64}$/i.test(String(data?.sha256 || '')) ? String(data.sha256) : '';
        const notes = String(data?.notes || '').slice(0, 240);
        const updateAvailable = remoteCode > APP_VERSION_CODE && Boolean(apkUrl);
        return res.json({
            success: true,
            configured: true,
            current,
            updateAvailable,
            latest: { versionCode: remoteCode, versionName: remoteName, apkUrl, sha256, notes }
        });
    } catch (_) {
        return res.json({
            success: true,
            configured: true,
            current,
            updateAvailable: false,
            latest: current
        });
    } finally {
        clearTimeout(timer);
    }
});

app.get('/api/health', apiReadLimit, async (_req, res) => {
    const [llm, gpu, sidecar] = await Promise.all([
        checkHealth(),
        probeNvidiaVram(),
        getVoiceSidecarStatus()
    ]);
    res.json({
        success: true,
        name: 'Tranche AI',
        phase: 'V3 OpenUltron',
        llm,
        gpu,
        voice: {
            azureSpeechConfigured: Boolean(getEffectiveAzureSpeechKey()),
            azureSpeechRegion: getEffectiveAzureSpeechRegion(),
            parakeetMode: process.env.PARAKEET_MODE || 'auto',
            voiceId: {
                sidecarOnline: sidecar.online,
                enrolled: sidecar.enrolled,
                enforce: sidecar.enforce,
                wespeakerReady: Boolean(sidecar.wespeaker_model_ready),
                fasterWhisperReady: Boolean(sidecar.faster_whisper_installed)
            }
        },
        autonomous: {
            activeTasks: listScheduledTasks().filter(t => t.status === 'active').length,
            pendingApprovals: listApprovals('pending').length
        },
        mcp: mcpRegistry.getCapabilities(),
        skills: listSkills()
    });
});

app.get('/api/audit', apiReadLimit, requireGatewayAuth, (req, res) => {
    const limit = Number(req.query?.limit) || 50;
    return res.json({ success: true, events: readRecentAuditEvents(limit) });
});

app.get('/api/events', requireGatewayAuth, (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    sseClients.add(res);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, recentTurns: recentVoiceTurns.slice(-5) })}\n\n`);
    const heartbeat = setInterval(() => {
        try { res.write(': ping\n\n'); } catch (_) { /* ignore */ }
    }, 25000);
    req.on('close', () => {
        clearInterval(heartbeat);
        sseClients.delete(res);
    });
});

app.get('/api/settings', apiReadLimit, requireGatewayAuth, (_req, res) => {
    return res.json({ success: true, ...getVaultPublicSummary() });
});

app.post('/api/settings', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const secrets = req.body?.secrets && typeof req.body.secrets === 'object' ? req.body.secrets : {};
        const prefs = req.body?.prefs && typeof req.body.prefs === 'object' ? req.body.prefs : {};
        if (prefs.provider && VALID_PROVIDERS.includes(String(prefs.provider).toLowerCase())) {
            setActiveProvider(String(prefs.provider).toLowerCase());
        }
        const summary = updateVault({ secrets, prefs });
        appendAuditEvent('settings.vault.update', {
            updatedPrefs: Object.keys(prefs),
            updatedSecretsCount: Object.keys(secrets).filter(k => Boolean(secrets[k])).length
        });
        return res.json({ success: true, ...summary });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/memory/:file', apiReadLimit, requireGatewayAuth, (req, res) => {
    const file = String(req.params.file || '').trim();
    if (!ALLOWED_MEMORY_FILES.has(file)) {
        return res.status(400).json({ success: false, error: 'Fichier memoire non autorise.' });
    }
    const content = readMemoryFile(file);
    return res.json({ success: true, file, content });
});

app.put('/api/memory/:file', configWriteLimit, requireGatewayAuth, (req, res) => {
    const file = String(req.params.file || '').trim();
    if (!WRITABLE_MEMORY_FILES.has(file)) {
        return res.status(403).json({ success: false, error: 'Modification interdite pour ce fichier memoire.' });
    }
    try {
        const updated = writeMemoryFile(file, req.body?.content);
        appendAuditEvent('memory.update', { file, bytes: Buffer.byteLength(updated, 'utf8') });
        return res.json({ success: true, file, bytes: Buffer.byteLength(updated, 'utf8') });
    } catch (err) {
        appendAuditEvent('memory.update.blocked', { file, reason: err.message });
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/sessions', apiReadLimit, requireGatewayAuth, (_req, res) => {
    return res.json({ success: true, sessions: listSessions() });
});

app.post('/api/sessions', configWriteLimit, requireGatewayAuth, (req, res) => {
    const session = createSession(req.body?.title || 'Nouvelle session');
    appendAuditEvent('session.create', { sessionId: session.id });
    return res.status(201).json({ success: true, session: { id: session.id, title: session.title } });
});

app.delete('/api/sessions/:id', configWriteLimit, requireGatewayAuth, (req, res) => {
    const id = String(req.params.id || '').trim();
    if (!isValidSessionId(id)) {
        return res.status(400).json({ success: false, error: 'Identifiant de session invalide.' });
    }
    const removed = deleteSession(id);
    if (!removed) {
        return res.status(404).json({ success: false, error: 'Session introuvable.' });
    }
    appendAuditEvent('session.delete', { sessionId: id });
    return res.json({ success: true, deleted: id });
});

app.post('/api/provider', configWriteLimit, requireGatewayAuth, (req, res) => {
    const provider = String(req.body?.provider || '').trim().toLowerCase();
    const model = String(req.body?.model || '').trim();
    if (!VALID_PROVIDERS.includes(provider)) {
        return res.status(400).json({ success: false, error: 'Fournisseur IA invalide.' });
    }
    const updated = setActiveProvider(provider, model);
    appendAuditEvent('provider.update', { provider: updated.provider });
    return res.json({ success: true, active: updated });
});

const pendingConfirmations = new Map();
const CONFIRMATION_TTL_MS = 5 * 60 * 1000;

function isExplicitConfirmation(text) {
    const norm = String(text || '').trim().toLowerCase()
        .replace(/^(oui|ouais|ok|d'accord|dac|vas[- ]y|confirme|je confirme|valide|c'est bon|parfait|go|allez|fais[- ]le|fait[- ]le)\b/, '$1');
    return /^(oui|ouais|ok|d'accord|dac|vas[- ]y|confirme|je confirme|valide|c'est bon|parfait|go|allez|fais[- ]le|fait[- ]le)([,!.\s]+(merci|s'il te plait|stp|tranche|vas[- ]y|confirme))?[.!\s]*$/i.test(norm.trim());
}

const ALLOWED_MEDIA_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf']);

function sanitizeChatAttachments(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const out = [];
    for (const item of raw.slice(0, 3)) {
        if (!item || typeof item !== 'object') continue;
        const name = String(item.name || 'fichier').replace(/[\r\n\0]/g, '').trim().slice(0, 80) || 'fichier';
        const mimeType = String(item.mimeType || '').trim().toLowerCase();
        if (item.kind === 'media') {
            if (!ALLOWED_MEDIA_MIMES.has(mimeType)) {
                throw new Error(`Type de fichier non autorise : ${mimeType || 'inconnu'}`);
            }
            const b64 = String(item.dataBase64 || '').replace(/\s+/g, '');
            if (!b64 || b64.length > 8200000 || !/^[A-Za-z0-9+/=]+$/.test(b64)) {
                throw new Error(`Fichier "${name}" invalide ou trop volumineux (max 6 Mo).`);
            }
            out.push({ kind: 'media', name, mimeType, dataBase64: b64 });
        } else if (item.kind === 'text') {
            const textContent = String(item.textContent || '').slice(0, 30000);
            if (!textContent.trim()) continue;
            out.push({ kind: 'text', name, mimeType: mimeType || 'text/plain', textContent });
        }
    }
    return out;
}

app.post('/api/chat', aiChatLimit, requireGatewayAuth, express.json({ limit: '14mb' }), async (req, res) => {
    let attachments = [];
    try {
        attachments = sanitizeChatAttachments(req.body?.attachments);
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
    const message = String(req.body?.message || '').trim().slice(0, 4000)
        || (attachments.length > 0 ? 'Analyse ces pieces jointes de facon claire et factuelle. Utilise le contexte precedent uniquement s il y a un lien evident.' : '');
    if (!message) {
        return res.status(400).json({ success: false, error: 'Message vide.' });
    }
    const rawMode = String(req.body?.taskMode || 'auto').trim().toLowerCase();
    const taskMode = VALID_TASK_MODES.includes(rawMode) ? rawMode : 'auto';
    const sessionId = String(req.body?.sessionId || '').trim();
    let session = null;
    if (sessionId) {
        if (!isValidSessionId(sessionId)) {
            return res.status(400).json({ success: false, error: 'Identifiant de session invalide.' });
        }
        session = getSession(sessionId);
        if (!session) {
            return res.status(404).json({ success: false, error: 'Session introuvable.' });
        }
    }

    const history = session
        ? sanitizeHistory(session.messages, 12, 4000)
        : sanitizeHistory(req.body?.history, 12, 4000);

    const rawConfirmed = Array.isArray(req.body?.confirmedTools) ? req.body.confirmedTools : [];
    const confirmedTools = rawConfirmed
        .slice(0, 10)
        .map(t => String(t || '').trim())
        .filter(t => /^[a-zA-Z0-9_.-]{1,64}$/.test(t));

    const confirmKey = session ? session.id : 'default';
    const pendingEntry = pendingConfirmations.get(confirmKey);
    if (pendingEntry) {
        if (Date.now() > pendingEntry.expiresAt) {
            pendingConfirmations.delete(confirmKey);
        } else if (isExplicitConfirmation(message)) {
            if (!confirmedTools.includes(pendingEntry.tool)) {
                confirmedTools.push(pendingEntry.tool);
            }
            pendingConfirmations.delete(confirmKey);
        }
    }

    try {
        const result = await mainAgent.runLoop({
            userMessage: message,
            history,
            sessionSummary: session ? session.summary : '',
            taskMode,
            llmFn: chatMessages,
            confirmedTools,
            attachments
        });
        if (result.pendingConfirmation?.tool) {
            pendingConfirmations.set(confirmKey, {
                tool: result.pendingConfirmation.tool,
                expiresAt: Date.now() + CONFIRMATION_TTL_MS
            });
        }
        if (session) {
            appendTurn(session.id, message, result.reply);
        }
        const source = String(req.body?.source || 'web').slice(0, 24);
        if (source === 'overlay') {
            const turnPayload = {
                id: `vt_${Date.now()}`,
                userText: message,
                reply: result.reply,
                provider: getLastUsedProvider(),
                toolTrace: result.toolTrace,
                at: new Date().toISOString()
            };
            recentVoiceTurns.push(turnPayload);
            if (recentVoiceTurns.length > 10) recentVoiceTurns.shift();
            broadcastSseEvent('voice_turn', turnPayload);
        }
        return res.json({
            success: true,
            reply: result.reply,
            steps: result.steps,
            toolTrace: result.toolTrace,
            provider: getLastUsedProvider(),
            taskMode,
            routing: consumeRoutingMeta(),
            failover: consumeFailoverNotice()
        });
    } catch (err) {
        const errMsg = err.message || 'Erreur lors de la generation.';
        if (session) {
            appendTurn(session.id, message, errMsg);
        }
        appendAuditEvent('chat.error', { taskMode, error: err.message });
        return res.status(503).json({
            success: false,
            error: errMsg
        });
    }
});

app.post('/mcp', aiChatLimit, requireGatewayAuth, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const response = await handleMcpJsonRpc(req.body);
    appendAuditEvent('mcp.server.rpc', { method: String(req.body?.method || 'unknown').slice(0, 64) });
    return res.json(response);
});

app.get('/api/connectors/outlook/status', apiReadLimit, requireGatewayAuth, (_req, res) => {
    return res.json({ success: true, ...getOutlookStatus() });
});

app.post('/api/connectors/outlook/pkce-start', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const result = startOutlookPkceLogin(req.body?.clientId || '');
        appendAuditEvent('connector.outlook.pkce_start', {});
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/connectors/outlook/callback', apiReadLimit, async (req, res) => {
    const errParam = String(req.query?.error_description || req.query?.error || '').trim();
    if (errParam) {
        return res.status(400).type('html').send(`<!doctype html><html><body style="font-family:sans-serif;background:#0b0f17;color:#f87171;padding:24px;"><h3>Erreur Outlook</h3><p>${errParam.replace(/[<>&"']/g, '')}</p></body></html>`);
    }
    try {
        const result = await completeOutlookPkceCallback({
            code: req.query?.code,
            state: req.query?.state
        });
        appendAuditEvent('connector.outlook.connected', { email: result.email || '' });
        const safeEmail = String(result.email || '').replace(/[<>&"']/g, '');
        return res.type('html').send(`<!doctype html><html><body style="font-family:sans-serif;background:#0b0f17;color:#e2e8f0;padding:24px;"><h3>Outlook connecte</h3><p>${safeEmail || 'Compte Microsoft lie.'}</p><p>Vous pouvez fermer cette fenetre et revenir sur Tranche AI.</p></body></html>`);
    } catch (err) {
        const safeMsg = String(err.message || 'Erreur OAuth').replace(/[<>&"']/g, '');
        return res.status(400).type('html').send(`<!doctype html><html><body style="font-family:sans-serif;background:#0b0f17;color:#f87171;padding:24px;"><h3>Echec connexion Outlook</h3><p>${safeMsg}</p></body></html>`);
    }
});

app.post('/api/connectors/outlook/device-code', configWriteLimit, requireGatewayAuth, async (req, res) => {
    try {
        const flow = await startOutlookDeviceLogin(req.body?.clientId || '');
        appendAuditEvent('connector.outlook.device_code', {});
        return res.json({ success: true, ...flow });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/connectors/outlook/poll', apiReadLimit, requireGatewayAuth, async (req, res) => {
    try {
        const result = await pollOutlookDeviceLogin(req.body?.deviceCode || '', req.body?.clientId || '');
        if (result.connected) {
            appendAuditEvent('connector.outlook.connected', { email: result.email || '' });
        }
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/connectors/outlook/disconnect', configWriteLimit, requireGatewayAuth, (_req, res) => {
    const status = disconnectOutlook();
    appendAuditEvent('connector.outlook.disconnected', {});
    return res.json({ success: true, ...status });
});

app.get('/api/connectors/claude-code/status', apiReadLimit, requireGatewayAuth, (_req, res) => {
    return res.json({ success: true, ...mcpRegistry.getClaudeCodeStatus() });
});

app.post('/api/connectors/claude-code/connect', configWriteLimit, requireGatewayAuth, async (_req, res) => {
    try {
        const server = await mcpRegistry.connectClaudeCodePreset();
        appendAuditEvent('connector.claude_code.connected', { toolCount: server.toolCount });
        return res.json({ success: true, server, ...mcpRegistry.getClaudeCodeStatus() });
    } catch (err) {
        appendAuditEvent('connector.claude_code.error', { error: err.message });
        return res.status(400).json({ success: false, error: err.message, ...mcpRegistry.getClaudeCodeStatus() });
    }
});

app.post('/api/connectors/claude-code/disconnect', configWriteLimit, requireGatewayAuth, (_req, res) => {
    mcpRegistry.removeServer('claude-code');
    appendAuditEvent('connector.claude_code.disconnected', {});
    return res.json({ success: true, ...mcpRegistry.getClaudeCodeStatus() });
});

app.get('/api/mcp/servers', apiReadLimit, requireGatewayAuth, (_req, res) => {
    return res.json({ success: true, servers: mcpRegistry.listServers() });
});

app.post('/api/mcp/servers', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const added = mcpRegistry.registerServer(req.body);
        appendAuditEvent('mcp.server.register', { id: added.id, transport: added.transport });
        return res.status(201).json({ success: true, server: added });
    } catch (err) {
        appendAuditEvent('mcp.server.register.blocked', { reason: err.message });
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/mcp/servers/:id/connect', configWriteLimit, requireGatewayAuth, async (req, res) => {
    try {
        const connected = await mcpRegistry.connectServer(req.params.id);
        appendAuditEvent('mcp.server.connect', { id: connected.id, toolCount: connected.toolCount });
        return res.json({ success: true, server: connected });
    } catch (err) {
        appendAuditEvent('mcp.server.connect.error', { id: String(req.params.id).slice(0, 48), error: err.message });
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.delete('/api/mcp/servers/:id', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const removed = mcpRegistry.removeServer(req.params.id);
        if (!removed) return res.status(404).json({ success: false, error: 'Serveur MCP introuvable.' });
        appendAuditEvent('mcp.server.remove', { id: String(req.params.id).slice(0, 48) });
        return res.json({ success: true, deleted: req.params.id });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/skills/deepseek', aiChatLimit, requireGatewayAuth, async (req, res) => {
    try {
        const result = await runDeepSeekReasoning({
            prompt: req.body?.prompt,
            mode: req.body?.mode,
            systemHint: req.body?.systemHint
        });
        appendAuditEvent('skill.deepseek', { provider: result.provider });
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/skills/notion/search', apiReadLimit, requireGatewayAuth, async (req, res) => {
    try {
        const results = await searchNotion(req.body?.query || '', req.body?.pageSize || 8);
        appendAuditEvent('skill.notion.search', { count: results.length });
        return res.json({ success: true, results });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/skills/notion/page/:id', apiReadLimit, requireGatewayAuth, async (req, res) => {
    try {
        const content = await readNotionPageBlocks(req.params.id);
        appendAuditEvent('skill.notion.read', { bytes: Buffer.byteLength(content, 'utf8') });
        return res.json({ success: true, content });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/skills/notion/page', configWriteLimit, requireGatewayAuth, async (req, res) => {
    try {
        const created = await createNotionPage({
            parentPageId: req.body?.parentPageId,
            title: req.body?.title,
            content: req.body?.content,
            confirmed: req.body?.confirmed === true
        });
        appendAuditEvent('skill.notion.create', { pageId: created.id });
        return res.status(201).json({ success: true, page: created });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/voice/voices', apiReadLimit, (_req, res) => {
    return res.json({ success: true, ...listVoices() });
});

app.post('/api/voice/tts', aiChatLimit, requireGatewayAuth, async (req, res) => {
    try {
        const audio = await synthesizeSpeech({
            text: req.body?.text,
            voiceId: req.body?.voiceId
        });
        appendAuditEvent('voice.tts', { voiceId: audio.voiceId, provider: audio.provider });
        return res.json({ success: true, ...audio });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/voice/transcribe', aiChatLimit, requireGatewayAuth, express.json({ limit: '14mb' }), async (req, res) => {
    try {
        const result = await transcribeWithParakeet({
            audioBase64: req.body?.audioBase64,
            mimeType: req.body?.mimeType,
            language: req.body?.language,
            mode: req.body?.mode
        });
        appendAuditEvent('voice.transcribe', { engine: result.engine });
        return res.json({ success: true, ...result });
    } catch (err) {
        const status = err && err.isVoiceIdRejected ? 403 : 400;
        if (err && err.isVoiceIdRejected) {
            appendAuditEvent('voice.voice_id.rejected', { reason: err.message });
        }
        return res.status(status).json({ success: false, error: err.message });
    }
});

app.get('/api/voice/sidecar', apiReadLimit, requireGatewayAuth, async (_req, res) => {
    const status = await getVoiceSidecarStatus();
    return res.json({ success: true, ...status });
});

app.post('/api/voice/wake-check', apiReadLimit, requireGatewayAuth, express.json({ limit: '2mb' }), async (req, res) => {
    try {
        const audioBase64 = String(req.body?.audioBase64 || '').trim();
        if (!audioBase64 || audioBase64.length > 2600000) {
            return res.status(400).json({ success: false, error: 'Audio wake-word invalide.' });
        }
        startVoiceSidecar();
        const result = await sidecarRequest('/wake/detect', 'POST', { audioBase64 }, 8000);
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(503).json({ success: false, error: err.message });
    }
});

app.post('/api/voice/voice-id/enroll', configWriteLimit, requireGatewayAuth, express.json({ limit: '8mb' }), async (req, res) => {
    try {
        const enrolled = await enrollOwnerVoice({
            audioBase64: req.body?.audioBase64,
            mimeType: req.body?.mimeType || 'audio/wav'
        });
        appendAuditEvent('voice.voice_id.enroll', { dims: enrolled.dims });
        return res.status(201).json({ success: true, ...enrolled });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/voice/voice-id/verify', aiChatLimit, requireGatewayAuth, express.json({ limit: '8mb' }), async (req, res) => {
    try {
        const verified = await verifyOwnerVoice({
            audioBase64: req.body?.audioBase64,
            mimeType: req.body?.mimeType || 'audio/wav'
        });
        appendAuditEvent('voice.voice_id.verify', { verified: verified.verified, score: verified.score });
        return res.json({ success: true, ...verified });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.delete('/api/voice/voice-id', configWriteLimit, requireGatewayAuth, (_req, res) => {
    const cleared = clearOwnerVoice();
    appendAuditEvent('voice.voice_id.clear', {});
    return res.json({ success: true, ...cleared });
});

const executeAutonomousTask = (task) => mainAgent.runLoop({
    userMessage: task.prompt,
    taskMode: task.taskMode,
    llmFn: chatMessages,
    confirmedTools: []
});

app.get('/api/tasks', apiReadLimit, requireGatewayAuth, (_req, res) => {
    return res.json({ success: true, tasks: listScheduledTasks() });
});

app.post('/api/tasks', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const task = createScheduledTask(req.body || {});
        appendAuditEvent('task.create', { taskId: task.id, requiresApproval: task.requiresApproval });
        return res.status(201).json({ success: true, task });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.patch('/api/tasks/:id', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const updated = updateTaskStatus(req.params.id, String(req.body?.status || '').trim());
        appendAuditEvent('task.update', { taskId: updated.id, status: updated.status });
        return res.json({ success: true, task: updated });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/tasks/:id/run', aiChatLimit, requireGatewayAuth, async (req, res) => {
    try {
        const updated = await runTaskNow(req.params.id, executeAutonomousTask);
        appendAuditEvent('task.run', { taskId: updated.id, status: updated.status });
        return res.json({ success: true, task: updated });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.delete('/api/tasks/:id', configWriteLimit, requireGatewayAuth, (req, res) => {
    const removed = deleteScheduledTask(req.params.id);
    if (!removed) return res.status(404).json({ success: false, error: 'Tache introuvable.' });
    appendAuditEvent('task.delete', { taskId: String(req.params.id).slice(0, 64) });
    return res.json({ success: true, deleted: req.params.id });
});

app.get('/api/notifications', apiReadLimit, requireGatewayAuth, (req, res) => {
    const unreadOnly = String(req.query?.unread || '') === 'true';
    return res.json({ success: true, notifications: listNotifications(unreadOnly) });
});

app.post('/api/notifications/:id/read', configWriteLimit, requireGatewayAuth, (req, res) => {
    const ok = markNotificationRead(req.params.id);
    if (!ok) return res.status(404).json({ success: false, error: 'Notification introuvable.' });
    return res.json({ success: true });
});

app.get('/api/approvals', apiReadLimit, requireGatewayAuth, (req, res) => {
    const status = String(req.query?.status || '').trim();
    return res.json({ success: true, approvals: listApprovals(status) });
});

app.post('/api/approvals/:id/decide', configWriteLimit, requireGatewayAuth, async (req, res) => {
    try {
        const decision = String(req.body?.decision || '').trim().toLowerCase();
        const decided = decideApproval(req.params.id, decision);
        let pilotResult = null;
        if (decided.status === 'approved') {
            if (decided.taskId) unlockApprovedTask(decided.taskId);
            if (String(decided.action || '').startsWith('pilot:')) {
                pilotResult = await executeApprovedPilotAction(decided.id);
            }
        } else if (decided.status === 'rejected' && decided.taskId) {
            rejectApprovedTask(decided.taskId);
        }
        appendAuditEvent('approval.decide', { approvalId: decided.id, status: decided.status });
        return res.json({ success: true, approval: decided, pilotResult });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/sandbox/list', apiReadLimit, requireGatewayAuth, (req, res) => {
    try {
        const entries = listSandboxDir(req.body?.path || '.');
        return res.json({ success: true, entries });
    } catch (err) {
        appendAuditEvent('sandbox.list.blocked', { reason: err.message });
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/sandbox/read', apiReadLimit, requireGatewayAuth, (req, res) => {
    try {
        const content = readSandboxFile(req.body?.path || '');
        return res.json({ success: true, content });
    } catch (err) {
        appendAuditEvent('sandbox.read.blocked', { reason: err.message });
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/majordome/mail/recent', apiReadLimit, requireGatewayAuth, async (req, res) => {
    try {
        const emails = await listRecentEmails(req.query?.limit || 8);
        appendAuditEvent('majordome.mail.list', { count: emails.length });
        return res.json({ success: true, emails });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/majordome/mail/summarize', aiChatLimit, requireGatewayAuth, async (req, res) => {
    try {
        const result = await summarizeEmails(req.body?.emails || []);
        appendAuditEvent('majordome.mail.summarize', { count: result.count });
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/majordome/mail/draft', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const result = prepareEmailSend({
            to: req.body?.to,
            subject: req.body?.subject,
            body: req.body?.body,
            confirmed: req.body?.confirmed === true
        });
        appendAuditEvent('majordome.mail.draft', { status: result.status });
        return res.status(201).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/majordome/calendar', apiReadLimit, requireGatewayAuth, async (req, res) => {
    const events = await listUpcomingEvents(req.query?.days || 14);
    return res.json({ success: true, events });
});

app.post('/api/majordome/calendar', configWriteLimit, requireGatewayAuth, async (req, res) => {
    try {
        const result = await scheduleMeeting({
            title: req.body?.title,
            startIso: req.body?.startIso,
            endIso: req.body?.endIso,
            attendees: req.body?.attendees,
            notes: req.body?.notes,
            confirmed: req.body?.confirmed === true
        });
        appendAuditEvent('majordome.calendar.schedule', { status: result.status });
        return res.status(201).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.delete('/api/majordome/calendar/:id', configWriteLimit, requireGatewayAuth, async (req, res) => {
    try {
        const removed = await deleteEvent(req.params.id);
        appendAuditEvent('majordome.calendar.delete', { id: String(req.params.id).slice(0, 48) });
        return res.json({ success: true, deleted: req.params.id, ...removed });
    } catch (err) {
        return res.status(404).json({ success: false, error: err.message || 'Evenement introuvable.' });
    }
});

app.post('/api/majordome/shopping/recommend', aiChatLimit, requireGatewayAuth, async (req, res) => {
    try {
        const result = await recommendProducts({
            query: req.body?.query,
            maxBudgetEur: req.body?.maxBudgetEur,
            preferences: req.body?.preferences
        });
        appendAuditEvent('majordome.shopping.recommend', { query: result.query.slice(0, 60) });
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/majordome/shopping/order', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const result = prepareOrderIntent({
            itemTitle: req.body?.itemTitle,
            priceEur: req.body?.priceEur,
            merchantUrl: req.body?.merchantUrl,
            quantity: req.body?.quantity
        });
        appendAuditEvent('majordome.shopping.order_intent', { approvalId: result.approvalId });
        return res.status(201).json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.get('/api/diagnostics/pc', apiReadLimit, requireGatewayAuth, async (_req, res) => {
    try {
        const report = await runPcDiagnosticReport();
        appendAuditEvent('diagnostics.pc', { alerts: report.health.alerts.length });
        return res.json({ success: true, ...report });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/diagnostics/prereqs', apiReadLimit, requireGatewayAuth, async (req, res) => {
    try {
        const prereqs = await checkToolPrerequisites(req.body?.tools);
        return res.json({ success: true, prereqs });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/diagnostics/port', apiReadLimit, requireGatewayAuth, async (req, res) => {
    try {
        const result = await checkLocalPort(req.body?.port);
        return res.json({ success: true, ...result });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/diagnostics/mobile', apiReadLimit, requireGatewayAuth, (req, res) => {
    const analysis = analyzeMobileTelemetry(req.body || {});
    appendAuditEvent('diagnostics.mobile', { alerts: analysis.alerts.length });
    return res.json({ success: true, ...analysis });
});

app.get('/api/pilot/windows', apiReadLimit, requireGatewayAuth, async (_req, res) => {
    try {
        const windows = await listPilotWindows();
        return res.json({ success: true, windows });
    } catch (err) {
        return res.status(400).json({ success: false, error: err.message });
    }
});

app.post('/api/pilot/inspect', apiReadLimit, requireGatewayAuth, async (req, res) => {
    try {
        const inspected = await inspectPilotWindow(req.body?.windowTitle || '');
        appendAuditEvent('pilot.inspect', { windowTitle: inspected.windowTitle.slice(0, 60) });
        return res.json({ success: true, ...inspected });
    } catch (err) {
        appendAuditEvent('pilot.inspect.blocked', { reason: err.message });
        return res.status(403).json({ success: false, error: err.message });
    }
});

app.post('/api/pilot/propose', configWriteLimit, requireGatewayAuth, (req, res) => {
    try {
        const proposal = proposePilotAction(req.body || {});
        appendAuditEvent('pilot.propose', {
            approvalId: proposal.approvalId,
            actionType: proposal.proposal.actionType,
            windowTitle: proposal.proposal.windowTitle.slice(0, 60)
        });
        return res.status(201).json({ success: true, ...proposal });
    } catch (err) {
        appendAuditEvent('pilot.propose.blocked', { reason: err.message });
        return res.status(403).json({ success: false, error: err.message });
    }
});

app.use(express.static(path.join(__dirname, '..', '..', 'public')));

// Gestionnaire d'erreurs securise (CORS, JSON invalide, erreurs internes sans stack trace)
app.use((err, _req, res, _next) => {
    if (err && err.type === 'entity.too.large') {
        return res.status(413).json({ success: false, error: 'Charge utile trop volumineuse.' });
    }
    if (err && err.type === 'entity.parse.failed') {
        return res.status(400).json({ success: false, error: 'JSON invalide.' });
    }
    if (err && String(err.message || '').includes('CORS')) {
        return res.status(403).json({ success: false, error: 'Origine CORS refusee.' });
    }
    return res.status(500).json({ success: false, error: 'Erreur interne du serveur.' });
});

if (require.main === module) {
    startVoiceSidecar();
    startScheduler(executeAutonomousTask);
    app.listen(PORT, HOST, () => {
        console.log(`Tranche AI Gateway actif sur http://${HOST}:${PORT}`);
    });
}

module.exports = { app };
