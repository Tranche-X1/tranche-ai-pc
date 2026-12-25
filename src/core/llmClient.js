const fs = require('fs');
const path = require('path');
const {
    getRequestKeys,
    getEffectiveDeepSeekKey,
    getEffectiveDeepSeekModel,
    getEffectiveGroqKey,
    getEffectiveGroqModel,
    getEffectiveGeminiKey,
    getEffectiveGeminiModel,
    getEffectiveOpenAIKey,
    getEffectiveAnthropicKey,
    getEffectiveAnthropicModel
} = require('./requestContext');
const {
    isClaudeCodeInstalled,
    runClaudeCodePrompt
} = require('../connectors/claudeCodeConnector');
const {
    recordSuccess,
    recordQuotaError,
    isProviderInCooldown,
    clearCooldown,
    getUsageSnapshot
} = require('./usageTracker');
const { probeNvidiaVram } = require('../diagnostics/systemDiagSkill');

/**
 * Routeur LLM unifie Tranche AI avec bascule auto, local et cloud.
 * Repris et durci depuis LinguaCrew avec ajout de DeepSeek AI.
 */

const VALID_PROVIDERS = ['auto', 'deepseek', 'groq', 'gemini', 'openai', 'anthropic', 'claude_code', 'local'];
const VALID_TASK_MODES = ['auto', 'fast', 'reasoning', 'local'];
const ALLOWED_CLOUD_HOSTS = {
    deepseek: new Set(['api.deepseek.com']),
    groq: new Set(['api.groq.com']),
    openai: new Set(['api.openai.com']),
    anthropic: new Set(['api.anthropic.com'])
};
const PROVIDER_LABELS = {
    deepseek: 'DeepSeek AI',
    groq: 'Groq AI',
    gemini: 'Gemini',
    openai: 'OpenAI',
    anthropic: 'Anthropic (Claude)',
    claude_code: 'Claude Code CLI',
    local: 'IA Locale'
};

function validateProviderUrl(provider, rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch (_) {
        throw new Error(`URL fournisseur invalide (${provider}).`);
    }
    if (provider === 'local') {
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
            throw new Error('Protocole IA locale non autorise.');
        }
        const host = parsed.hostname.toLowerCase();
        const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1'
            || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
            || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
            || /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host);
        if (!isLocal) {
            throw new Error('URL IA locale doit cibler localhost ou le reseau local.');
        }
        return parsed.toString();
    }
    if (parsed.protocol !== 'https:') {
        throw new Error(`HTTPS requis pour le fournisseur cloud (${provider}).`);
    }
    const allowed = ALLOWED_CLOUD_HOSTS[provider];
    if (allowed && !allowed.has(parsed.hostname.toLowerCase())) {
        throw new Error(`Hote non autorise pour ${provider}.`);
    }
    return parsed.toString();
}

let runtimeOverride = null;
let lastUsedProvider = '';
let lastFailoverNotice = null;
let lastRoutingMeta = null;
let hwCache = { at: 0, data: null };
const HW_CACHE_TTL_MS = 8000;
const HARD_PROMPT_RE = /```|\b(code|fonction|architecture|analyse|debug|algorithme|sql|regex|python|javascript|audit|securite|comparatif|optimise)\b/i;

function estimatePromptComplexity(messages = []) {
    const list = Array.isArray(messages) ? messages : [];
    let lastUser = '';
    for (let i = list.length - 1; i >= 0; i--) {
        if (list[i] && list[i].role !== 'assistant' && list[i].content) {
            lastUser = String(list[i].content);
            break;
        }
    }
    if (lastUser.length > 420 || HARD_PROMPT_RE.test(lastUser)) return 'hard';
    if (lastUser.length <= 160) return 'easy';
    return 'normal';
}

function consumeRoutingMeta() {
    const m = lastRoutingMeta;
    lastRoutingMeta = null;
    return m;
}

function isUsingUserKey(provider) {
    const req = getRequestKeys();
    if (provider === 'deepseek') return Boolean(req.deepseekKey);
    if (provider === 'groq') return Boolean(req.groqKey);
    if (provider === 'gemini') return Boolean(req.geminiKey);
    if (provider === 'openai') return Boolean(req.openaiKey);
    if (provider === 'anthropic') return Boolean(req.anthropicKey);
    return false;
}

function consumeFailoverNotice() {
    const n = lastFailoverNotice;
    lastFailoverNotice = null;
    return n;
}

function settingsFilePath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    return path.join(dir, 'settings.json');
}

function loadSavedOverride() {
    if (runtimeOverride !== null) return runtimeOverride;
    try {
        const raw = fs.readFileSync(settingsFilePath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && VALID_PROVIDERS.includes(parsed.provider)) {
            runtimeOverride = { provider: parsed.provider, model: String(parsed.model || '').slice(0, 120) };
            return runtimeOverride;
        }
    } catch (_) { /* pas encore de fichier */ }
    runtimeOverride = { provider: '', model: '' };
    return runtimeOverride;
}

function setActiveProvider(provider, model = '') {
    const clean = String(provider || '').toLowerCase();
    if (!VALID_PROVIDERS.includes(clean)) {
        throw new Error(`Fournisseur IA inconnu : ${provider}`);
    }
    if (clean !== 'auto' && clean !== 'local') clearCooldown(clean);
    runtimeOverride = { provider: clean, model: String(model || '').trim().slice(0, 120) };
    try {
        const file = settingsFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(runtimeOverride, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (_) { /* ignore si disque lecture seule */ }
    return runtimeOverride;
}

function getRequestedProvider() {
    const reqProvider = String(getRequestKeys().preferredProvider || '').toLowerCase();
    if (VALID_PROVIDERS.includes(reqProvider)) return reqProvider;
    const saved = loadSavedOverride();
    const raw = (saved.provider || process.env.LLM_PROVIDER || 'auto').toLowerCase();
    return VALID_PROVIDERS.includes(raw) ? raw : 'auto';
}

function getLastUsedProvider() {
    return lastUsedProvider;
}

function getAvailableProviders() {
    return [
        {
            id: 'auto',
            label: 'Auto (Bascule hybride)',
            configured: true,
            defaultModel: 'DeepSeek -> Groq -> Gemini -> OpenAI -> Local'
        },
        {
            id: 'deepseek',
            label: 'DeepSeek AI (Raisonnement et Code)',
            configured: Boolean(getEffectiveDeepSeekKey()),
            defaultModel: getEffectiveDeepSeekModel()
        },
        {
            id: 'groq',
            label: 'Groq AI (Ultra-rapide)',
            configured: Boolean(getEffectiveGroqKey()),
            defaultModel: getEffectiveGroqModel()
        },
        {
            id: 'gemini',
            label: 'Gemini (Cloud)',
            configured: Boolean(getEffectiveGeminiKey()),
            defaultModel: getEffectiveGeminiModel()
        },
        {
            id: 'openai',
            label: 'OpenAI (Cloud)',
            configured: Boolean(getEffectiveOpenAIKey()),
            defaultModel: process.env.OPENAI_MODEL || 'gpt-4o-mini'
        },
        {
            id: 'anthropic',
            label: 'Anthropic (Claude API)',
            configured: Boolean(getEffectiveAnthropicKey()),
            defaultModel: getEffectiveAnthropicModel()
        },
        {
            id: 'claude_code',
            label: 'Claude Code CLI (PC)',
            configured: isClaudeCodeInstalled(),
            defaultModel: 'claude -p'
        },
        {
            id: 'local',
            label: 'IA Locale (LM Studio / Ollama)',
            configured: true,
            defaultModel: process.env.LM_MODEL || 'modele local'
        }
    ];
}

function envNum(name, def) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return def;
    const n = Number(raw);
    return Number.isFinite(n) ? n : def;
}

function buildSingleProviderConfig(provider) {
    const saved = loadSavedOverride();

    if (provider === 'deepseek') {
        const apiKey = getEffectiveDeepSeekKey();
        if (!apiKey) return { provider: 'deepseek', missingKey: true };
        return {
            provider: 'deepseek',
            url: validateProviderUrl('deepseek', process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1/chat/completions'),
            apiKey,
            model: (saved.provider === 'deepseek' && saved.model) || getEffectiveDeepSeekModel(),
            temperature: envNum('DEEPSEEK_TEMPERATURE', 0.4),
            maxTokens: envNum('DEEPSEEK_MAX_TOKENS', 2048)
        };
    }

    if (provider === 'groq') {
        const apiKey = getEffectiveGroqKey();
        if (!apiKey) return { provider: 'groq', missingKey: true };
        return {
            provider: 'groq',
            url: validateProviderUrl('groq', process.env.GROQ_BASE_URL || 'https://api.groq.com/openai/v1/chat/completions'),
            apiKey,
            model: (saved.provider === 'groq' && saved.model) || getEffectiveGroqModel(),
            temperature: envNum('GROQ_TEMPERATURE', 0.45),
            maxTokens: envNum('GROQ_MAX_TOKENS', 1200)
        };
    }

    if (provider === 'gemini') {
        const apiKey = getEffectiveGeminiKey();
        if (!apiKey) return { provider: 'gemini', missingKey: true };
        return {
            provider: 'gemini',
            apiKey,
            model: (saved.provider === 'gemini' && saved.model) || getEffectiveGeminiModel(),
            temperature: envNum('GEMINI_TEMPERATURE', 0.5),
            maxTokens: envNum('GEMINI_MAX_TOKENS', 2048)
        };
    }

    if (provider === 'openai') {
        const apiKey = getEffectiveOpenAIKey();
        if (!apiKey) return { provider: 'openai', missingKey: true };
        return {
            provider: 'openai',
            url: validateProviderUrl('openai', process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1/chat/completions'),
            apiKey,
            model: (saved.provider === 'openai' && saved.model) || process.env.OPENAI_MODEL || 'gpt-4o-mini',
            temperature: envNum('OPENAI_TEMPERATURE', 0.5),
            maxTokens: envNum('OPENAI_MAX_TOKENS', 1200)
        };
    }

    if (provider === 'anthropic') {
        const apiKey = getEffectiveAnthropicKey();
        if (!apiKey) return { provider: 'anthropic', missingKey: true };
        return {
            provider: 'anthropic',
            url: validateProviderUrl('anthropic', process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1/messages'),
            apiKey,
            model: (saved.provider === 'anthropic' && saved.model) || getEffectiveAnthropicModel(),
            temperature: envNum('ANTHROPIC_TEMPERATURE', 0.4),
            maxTokens: envNum('ANTHROPIC_MAX_TOKENS', 2048)
        };
    }

    if (provider === 'claude_code') {
        return {
            provider: 'claude_code',
            apiKey: getEffectiveAnthropicKey(),
            model: 'claude-code-cli',
            maxTokens: 2048
        };
    }

    return {
        provider: 'local',
        url: validateProviderUrl('local', process.env.LM_API_URL || 'http://127.0.0.1:1234/v1/chat/completions'),
        apiKey: (process.env.LM_API_KEY || '').trim(),
        model: (saved.provider === 'local' && saved.model) || process.env.LM_MODEL || '',
        temperature: envNum('LM_TEMPERATURE', 0.5),
        maxTokens: envNum('LM_MAX_TOKENS', 1200)
    };
}

function resolveCandidateConfigs(taskMode = 'auto', hw = {}) {
    const requested = getRequestedProvider();
    const cleanMode = VALID_TASK_MODES.includes(taskMode) ? taskMode : 'auto';
    const complexity = hw.complexity || 'normal';
    const gpuAvailable = Boolean(hw.gpuAvailable);
    const vramFreeMib = Number.isFinite(hw.vramFreeMib) ? hw.vramFreeMib : 99999;
    const localOnline = Boolean(hw.localOnline);
    const vramSaturated = gpuAvailable && vramFreeMib < 1500;

    let order;
    let selectedTier = 'hybrid-default';

    if (requested === 'local' || cleanMode === 'local') {
        order = ['local'];
        selectedTier = 'local-strict';
    } else if (requested === 'claude_code') {
        order = ['claude_code'];
        selectedTier = 'pinned-claude_code';
    } else if (requested !== 'auto') {
        const base = ['deepseek', 'groq', 'gemini', 'anthropic', 'openai', 'local'];
        order = [requested, ...base.filter(p => p !== requested)];
        selectedTier = `pinned-${requested}`;
    } else if (vramSaturated) {
        order = ['groq', 'gemini', 'deepseek', 'anthropic', 'openai', 'local'];
        selectedTier = 'cloud-vram-offload';
    } else if (cleanMode === 'fast') {
        order = ['groq', 'gemini', 'local', 'deepseek', 'anthropic', 'openai'];
        selectedTier = 'fast-low-latency';
    } else if (cleanMode === 'reasoning' || complexity === 'hard') {
        order = ['anthropic', 'deepseek', 'gemini', 'openai', 'groq', 'local'];
        selectedTier = 'cloud-teacher-reasoning';
    } else if (localOnline && complexity === 'easy') {
        order = ['local', 'groq', 'gemini', 'deepseek', 'anthropic', 'openai'];
        selectedTier = 'local-student-fast';
    } else {
        order = ['deepseek', 'groq', 'gemini', 'anthropic', 'openai', 'local'];
    }

    lastRoutingMeta = {
        complexity,
        vramFreeMib: gpuAvailable ? vramFreeMib : null,
        vramOffloaded: vramSaturated && requested === 'auto' && cleanMode !== 'local',
        selectedTier
    };

    const candidates = [];
    for (const id of order) {
        const cfg = buildSingleProviderConfig(id);
        if (cfg.missingKey) continue;
        if (id !== 'local' && !isUsingUserKey(id) && isProviderInCooldown(id)) continue;
        if (id === 'local' && gpuAvailable && vramFreeMib < 900) {
            cfg.maxTokens = Math.min(cfg.maxTokens || 1200, 600);
        }
        candidates.push(cfg);
    }
    return candidates;
}

function isQuotaError(status, detail) {
    if (status === 429 || status === 402) return true;
    const d = String(detail || '').toLowerCase();
    return d.includes('quota') || d.includes('rate_limit') || d.includes('resource_exhausted') || d.includes('insufficient_quota');
}

function trimHistory(messages, maxChars) {
    const list = Array.isArray(messages) ? messages : [];
    const kept = [];
    let total = 0;

    for (let i = list.length - 1; i >= 0; i--) {
        const m = list[i];
        if (!m || !m.content) continue;
        const text = String(m.content);
        if (total + text.length > maxChars && kept.length > 0) break;
        total += text.length;
        kept.unshift({
            role: m.role === 'assistant' ? 'assistant' : 'user',
            content: text.slice(0, maxChars)
        });
    }
    return kept;
}

function buildGeminiContents(cleanedMessages, mediaAttachments = []) {
    const merged = [];
    for (const m of cleanedMessages) {
        const role = m.role === 'assistant' ? 'model' : 'user';
        const last = merged[merged.length - 1];
        if (last && last.role === role) {
            last.parts[0].text += `\n${m.content}`;
        } else {
            merged.push({ role, parts: [{ text: m.content }] });
        }
    }
    if (merged.length === 0 || merged[0].role !== 'user') {
        merged.unshift({ role: 'user', parts: [{ text: 'Bonjour' }] });
    }
    if (Array.isArray(mediaAttachments) && mediaAttachments.length > 0) {
        for (let i = merged.length - 1; i >= 0; i--) {
            if (merged[i].role === 'user') {
                for (const att of mediaAttachments) {
                    merged[i].parts.push({
                        inlineData: {
                            mimeType: att.mimeType,
                            data: att.dataBase64
                        }
                    });
                }
                break;
            }
        }
    }
    return merged;
}

async function callGemini(cfg, system, cleanedMessages, temperature, maxTokens, wantJson, signal, mediaAttachments = []) {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`;
    const body = {
        contents: buildGeminiContents(cleanedMessages, mediaAttachments),
        generationConfig: {
            temperature: temperature ?? cfg.temperature,
            maxOutputTokens: maxTokens ?? cfg.maxTokens,
            ...(wantJson ? { responseMimeType: 'application/json' } : {})
        }
    };
    if (system) {
        body.system_instruction = { parts: [{ text: String(system) }] };
    }

    const res = await fetch(url, {
        method: 'POST',
        headers: {
            'x-goog-api-key': cfg.apiKey,
            'Content-Type': 'application/json'
        },
        body: JSON.stringify(body),
        signal
    });

    if (!res.ok) {
        const detail = (await res.text()).slice(0, 220);
        if (!isUsingUserKey('gemini') && isQuotaError(res.status, detail)) {
            const retryAfter = parseInt(res.headers.get('retry-after') || '900', 10);
            recordQuotaError('gemini', `HTTP ${res.status} quota`, retryAfter);
        }
        let shortReason = `HTTP ${res.status}`;
        try {
            const parsedErr = JSON.parse(detail);
            if (parsedErr?.error?.message) shortReason = `HTTP ${res.status} : ${String(parsedErr.error.message).slice(0, 140)}`;
        } catch (_) { /* garde statut HTTP */ }
        const err = new Error(`Erreur IA (gemini / ${cfg.model}) ${shortReason}`);
        err.status = res.status;
        err.isQuota = isQuotaError(res.status, detail);
        throw err;
    }

    const data = await res.json();
    const candidate = data.candidates?.[0];
    const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
    const text = parts
        .filter(p => !p.thought && typeof p.text === 'string')
        .map(p => p.text)
        .join('')
        .trim();

    if (!text) {
        throw new Error('Reponse vide du modele Gemini.');
    }
    recordSuccess('gemini', data.usageMetadata?.totalTokenCount || 0);
    lastUsedProvider = 'gemini';
    return text;
}

async function callOpenAICompat(cfg, system, cleanedMessages, temperature, maxTokens, responseFormat, signal) {
    const payloadMessages = [];
    if (system) payloadMessages.push({ role: 'system', content: String(system) });
    payloadMessages.push(...cleanedMessages);

    const body = {
        messages: payloadMessages,
        temperature: temperature ?? cfg.temperature,
        max_tokens: maxTokens ?? cfg.maxTokens
    };
    if (cfg.model) body.model = cfg.model;
    if (responseFormat) body.response_format = responseFormat;

    const headers = { 'Content-Type': 'application/json' };
    if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;

    const post = (b) => fetch(cfg.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(b),
        signal
    });

    let res = await post(body);
    if (res.status === 400 && body.response_format) {
        delete body.response_format;
        res = await post(body);
    }
    if (!res.ok) {
        const detail = (await res.text()).slice(0, 350);
        if (!isUsingUserKey(cfg.provider) && isQuotaError(res.status, detail) && cfg.provider !== 'local') {
            const retryAfter = parseInt(res.headers.get('retry-after') || '900', 10);
            recordQuotaError(cfg.provider, `HTTP ${res.status} quota`, retryAfter);
        }
        const err = new Error(`Erreur IA (${cfg.provider}) HTTP ${res.status}`);
        err.status = res.status;
        err.isQuota = isQuotaError(res.status, detail);
        throw err;
    }

    const data = await res.json();
    const text = data.choices?.[0]?.message?.content?.trim();
    if (!text) throw new Error(`Reponse vide du modele ${cfg.provider}.`);
    recordSuccess(cfg.provider, data.usage?.total_tokens || 0);
    lastUsedProvider = cfg.provider;
    return text;
}

async function callAnthropic(cfg, system, cleanedMessages, temperature, maxTokens, signal, mediaAttachments = []) {
    const merged = [];
    for (const m of cleanedMessages) {
        const role = m.role === 'assistant' ? 'assistant' : 'user';
        const last = merged[merged.length - 1];
        if (last && last.role === role) {
            last.content += `\n${m.content}`;
        } else {
            merged.push({ role, content: m.content });
        }
    }
    if (merged.length === 0 || merged[0].role !== 'user') {
        merged.unshift({ role: 'user', content: 'Bonjour' });
    }
    if (Array.isArray(mediaAttachments) && mediaAttachments.length > 0) {
        for (let i = merged.length - 1; i >= 0; i--) {
            if (merged[i].role === 'user') {
                const blocks = [{ type: 'text', text: String(merged[i].content || '') }];
                for (const att of mediaAttachments) {
                    if (att.mimeType === 'application/pdf') {
                        blocks.push({
                            type: 'document',
                            source: { type: 'base64', media_type: 'application/pdf', data: att.dataBase64 }
                        });
                    } else if (String(att.mimeType || '').startsWith('image/')) {
                        blocks.push({
                            type: 'image',
                            source: { type: 'base64', media_type: att.mimeType, data: att.dataBase64 }
                        });
                    }
                }
                merged[i].content = blocks;
                break;
            }
        }
    }

    const body = {
        model: cfg.model,
        max_tokens: maxTokens ?? cfg.maxTokens,
        temperature: temperature ?? cfg.temperature,
        messages: merged
    };
    if (system) body.system = String(system);

    const res = await fetch(cfg.url, {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'x-api-key': cfg.apiKey,
            'anthropic-version': '2023-06-01'
        },
        body: JSON.stringify(body),
        signal
    });

    if (!res.ok) {
        const detail = (await res.text()).slice(0, 260);
        if (!isUsingUserKey('anthropic') && isQuotaError(res.status, detail)) {
            const retryAfter = parseInt(res.headers.get('retry-after') || '900', 10);
            recordQuotaError('anthropic', `HTTP ${res.status} quota`, retryAfter);
        }
        let shortReason = `HTTP ${res.status}`;
        try {
            const parsedErr = JSON.parse(detail);
            if (parsedErr?.error?.message) shortReason = `HTTP ${res.status} : ${String(parsedErr.error.message).slice(0, 140)}`;
        } catch (_) { /* garde statut */ }
        const err = new Error(`Erreur IA (anthropic / ${cfg.model}) ${shortReason}`);
        err.status = res.status;
        err.isQuota = isQuotaError(res.status, detail);
        throw err;
    }

    const data = await res.json();
    const blocks = Array.isArray(data.content) ? data.content : [];
    const text = blocks.filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('\n').trim();
    if (!text) throw new Error('Reponse vide du modele Anthropic.');
    const totalTokens = (data.usage?.input_tokens || 0) + (data.usage?.output_tokens || 0);
    recordSuccess('anthropic', totalTokens);
    lastUsedProvider = 'anthropic';
    return text;
}

async function executeWithConfig(cfg, system, cleaned, temperature, maxTokens, timeoutMs, responseFormat, wantJson, mediaAttachments = []) {
    const defaultDelay = cfg.provider === 'local' ? 180000 : (cfg.provider === 'claude_code' ? 120000 : 60000);
    const delay = timeoutMs ?? envNum('LM_TIMEOUT_MS', defaultDelay);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), delay);

    try {
        if (cfg.provider === 'claude_code') {
            const text = await runClaudeCodePrompt({ system, messages: cleaned, timeoutMs: delay, apiKey: cfg.apiKey });
            recordSuccess('claude_code', 0);
            lastUsedProvider = 'claude_code';
            return text;
        }
        if (cfg.provider === 'anthropic') {
            return await callAnthropic(cfg, system, cleaned, temperature, maxTokens, controller.signal, mediaAttachments);
        }
        if (cfg.provider === 'gemini') {
            return await callGemini(cfg, system, cleaned, temperature, maxTokens, Boolean(wantJson), controller.signal, mediaAttachments);
        }
        return await callOpenAICompat(cfg, system, cleaned, temperature, maxTokens, responseFormat, controller.signal);
    } catch (e) {
        if (e.name === 'AbortError') {
            throw new Error(`Delai depasse (${Math.round(delay / 1000)} s).`);
        }
        if (e.cause && e.cause.code === 'ECONNREFUSED') {
            const err = new Error(`Serveur IA hors ligne (${cfg.provider}).`);
            err.isOffline = true;
            throw err;
        }
        throw e;
    } finally {
        clearTimeout(timer);
    }
}

async function getCachedHardwareContext() {
    const now = Date.now();
    if (hwCache.data && now - hwCache.at < HW_CACHE_TTL_MS) {
        return hwCache.data;
    }
    const [localStatus, gpu] = await Promise.all([
        probeLocalLlm(),
        probeNvidiaVram()
    ]);
    const ctx = {
        localOnline: Boolean(localStatus?.online),
        gpuAvailable: Boolean(gpu?.available),
        vramFreeMib: gpu?.available ? gpu.freeMib : 99999,
        vramTotalMib: gpu?.available ? gpu.totalMib : 0
    };
    hwCache = { at: now, data: ctx };
    return ctx;
}

async function chatMessages({ system, messages, taskMode = 'auto', temperature, maxTokens, timeoutMs, responseFormat, wantJson, attachments = [] } = {}) {
    const complexity = estimatePromptComplexity(messages);
    const hw = await getCachedHardwareContext();
    let candidates = resolveCandidateConfigs(taskMode, { ...hw, complexity });
    if (candidates.length === 0) {
        throw new Error('Aucun moteur IA configure ou disponible.');
    }

    const mediaAttachments = Array.isArray(attachments)
        ? attachments.filter(a => a && a.kind === 'media' && a.dataBase64 && a.mimeType)
        : [];
    if (mediaAttachments.length > 0) {
        const multimodal = candidates.filter(c => c.provider === 'gemini' || c.provider === 'anthropic');
        if (multimodal.length === 0) {
            throw new Error('L analyse d images ou de PDF requiert une cle API Gemini ou Anthropic configuree dans Parametres.');
        }
        candidates = multimodal;
    }

    const maxChars = envNum('LM_MAX_INPUT_CHARS', 16000);
    const cleaned = trimHistory(messages, maxChars);
    if (cleaned.length === 0) throw new Error('Message utilisateur vide.');

    let firstCloudError = null;
    let lastError = null;
    lastFailoverNotice = null;
    for (let i = 0; i < candidates.length; i++) {
        const cfg = candidates[i];
        try {
            return await executeWithConfig(cfg, system, cleaned, temperature, maxTokens, timeoutMs, responseFormat, wantJson, mediaAttachments);
        } catch (err) {
            if (!firstCloudError && cfg.provider !== 'local') firstCloudError = err;
            lastError = err;
            const canFailover = i < candidates.length - 1 && err.name !== 'AbortError';
            if (canFailover) {
                const next = candidates[i + 1];
                const reason = err.isQuota ? 'Quota atteint' : 'Indisponible';
                lastFailoverNotice = {
                    from: cfg.provider,
                    to: next.provider,
                    message: `${reason} sur ${PROVIDER_LABELS[cfg.provider]} : bascule sur ${PROVIDER_LABELS[next.provider]}.`
                };
                continue;
            }
            if (cfg.provider === 'local' && err.isOffline && firstCloudError) {
                throw firstCloudError;
            }
            throw err;
        }
    }
    throw firstCloudError || lastError || new Error('Aucun moteur IA disponible.');
}

async function probeLocalLlm() {
    const rawUrl = process.env.LM_API_URL || 'http://127.0.0.1:1234/v1/chat/completions';
    let modelsUrl;
    try {
        const safe = validateProviderUrl('local', rawUrl);
        modelsUrl = safe.replace(/\/chat\/completions\/?$/i, '/models');
    } catch (_) {
        return { online: false, engine: 'local', model: '' };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    try {
        const res = await fetch(modelsUrl, { signal: controller.signal });
        if (!res.ok) return { online: false, engine: 'local', model: '' };
        const data = await res.json();
        const firstModel = Array.isArray(data?.data) && data.data[0]?.id ? String(data.data[0].id).slice(0, 80) : '';
        return { online: true, engine: 'LM Studio / Local', model: firstModel };
    } catch (_) {
        return { online: false, engine: 'local', model: '' };
    } finally {
        clearTimeout(timer);
    }
}

async function checkHealth() {
    const requested = getRequestedProvider();
    const candidates = resolveCandidateConfigs();
    const localStatus = await probeLocalLlm();
    return {
        ok: candidates.length > 0,
        requestedProvider: requested,
        lastUsedProvider,
        localStatus,
        providers: getAvailableProviders(),
        usage: getUsageSnapshot()
    };
}

module.exports = {
    VALID_PROVIDERS,
    VALID_TASK_MODES,
    validateProviderUrl,
    estimatePromptComplexity,
    resolveCandidateConfigs,
    setActiveProvider,
    getRequestedProvider,
    getLastUsedProvider,
    getAvailableProviders,
    consumeFailoverNotice,
    consumeRoutingMeta,
    chatMessages,
    checkHealth,
    getUsageSnapshot
};
