const fs = require('fs');
const path = require('path');
const {
    getEffectiveDeepSeekKey,
    getEffectiveGroqKey,
    getEffectiveGeminiKey,
    getEffectiveOpenAIKey
} = require('./requestContext');

/**
 * Suivi local des quotas, tokens et cooldowns (429) par fournisseur IA.
 * Ecritures atomiques via fichier temporaire pour eviter la corruption.
 */

const PROVIDER_IDS = ['deepseek', 'groq', 'gemini', 'openai', 'local'];

function envInt(name, def) {
    const raw = process.env[name];
    if (raw === undefined || raw === '') return def;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : def;
}

function usageFilePath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    return path.join(dir, 'usage.json');
}

function todayKey() {
    return new Date().toISOString().slice(0, 10);
}

function nextMidnightMs() {
    const d = new Date();
    d.setHours(24, 0, 0, 0);
    return d.getTime();
}

function formatDuration(ms) {
    const clamped = Math.max(0, ms);
    const totalMin = Math.ceil(clamped / 60000);
    const days = Math.floor(totalMin / 1440);
    const hours = Math.floor((totalMin % 1440) / 60);
    const mins = totalMin % 60;
    if (days > 0) return `${days}j ${hours}h`;
    if (hours > 0) return `${hours}h ${mins}m`;
    return `${mins}m`;
}

function defaultProviderState() {
    const now = Date.now();
    return {
        day: todayKey(),
        requestsToday: 0,
        tokensToday: 0,
        hourWindowStart: now,
        requestsHour: 0,
        cooldownUntil: 0,
        lastError: '',
        lastUsedAt: 0
    };
}

let store = null;

function loadStore() {
    if (store) return store;
    const initial = {};
    for (const id of PROVIDER_IDS) initial[id] = defaultProviderState();
    try {
        const raw = fs.readFileSync(usageFilePath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
            for (const id of PROVIDER_IDS) {
                if (parsed[id] && typeof parsed[id] === 'object') {
                    initial[id] = { ...defaultProviderState(), ...parsed[id] };
                }
            }
        }
    } catch (_) { /* premier demarrage */ }
    store = initial;
    return store;
}

function saveStore() {
    if (!store) return;
    try {
        const file = usageFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (_) { /* ignore si disque lecture seule */ }
}

function rollover(entry) {
    const now = Date.now();
    const today = todayKey();
    if (entry.day !== today) {
        entry.day = today;
        entry.requestsToday = 0;
        entry.tokensToday = 0;
    }
    if (!entry.hourWindowStart || now - entry.hourWindowStart >= 3600000) {
        entry.hourWindowStart = now;
        entry.requestsHour = 0;
    }
    if (entry.cooldownUntil && now >= entry.cooldownUntil) {
        entry.cooldownUntil = 0;
        entry.lastError = '';
    }
}

function getLimits(provider) {
    if (provider === 'deepseek') {
        return { dailyLimit: envInt('DEEPSEEK_DAILY_LIMIT', 500), hourLimit: envInt('DEEPSEEK_HOUR_LIMIT', 60) };
    }
    if (provider === 'groq') {
        return { dailyLimit: envInt('GROQ_DAILY_LIMIT', 500), hourLimit: envInt('GROQ_HOUR_LIMIT', 60) };
    }
    if (provider === 'gemini') {
        return { dailyLimit: envInt('GEMINI_DAILY_LIMIT', 250), hourLimit: envInt('GEMINI_HOUR_LIMIT', 40) };
    }
    if (provider === 'openai') {
        return { dailyLimit: envInt('OPENAI_DAILY_LIMIT', 250), hourLimit: envInt('OPENAI_HOUR_LIMIT', 60) };
    }
    return { dailyLimit: null, hourLimit: null };
}

function recordSuccess(provider, tokens = 0) {
    const s = loadStore();
    if (!Object.prototype.hasOwnProperty.call(s, provider)) return;
    const entry = s[provider];
    rollover(entry);
    entry.requestsToday += 1;
    entry.requestsHour += 1;
    const boundedTokens = Math.min(500000, Math.max(0, Number(tokens) || 0));
    entry.tokensToday += boundedTokens;
    entry.lastUsedAt = Date.now();
    entry.cooldownUntil = 0;
    entry.lastError = '';
    saveStore();
}

function recordQuotaError(provider, reason = 'Quota atteint', retryAfterSec = 900) {
    const s = loadStore();
    if (!Object.prototype.hasOwnProperty.call(s, provider)) return;
    const entry = s[provider];
    rollover(entry);
    const waitMs = Math.max(60, Math.min(86400, Number(retryAfterSec) || 900)) * 1000;
    entry.cooldownUntil = Date.now() + waitMs;
    entry.lastError = String(reason || '').slice(0, 140);
    saveStore();
}

function isProviderInCooldown(provider) {
    const s = loadStore();
    if (!Object.prototype.hasOwnProperty.call(s, provider)) return false;
    const entry = s[provider];
    rollover(entry);
    return entry.cooldownUntil > Date.now();
}

function clearCooldown(provider) {
    const s = loadStore();
    if (!Object.prototype.hasOwnProperty.call(s, provider)) return;
    s[provider].cooldownUntil = 0;
    s[provider].lastError = '';
    saveStore();
}

function buildProviderSnapshot(id, title, configured) {
    const s = loadStore();
    const entry = Object.prototype.hasOwnProperty.call(s, id) ? s[id] : defaultProviderState();
    rollover(entry);
    const now = Date.now();
    const limits = getLimits(id);
    const inCooldown = entry.cooldownUntil > now;

    let dailyPct = 100;
    let hourPct = 100;
    if (limits.dailyLimit) {
        dailyPct = inCooldown ? 0 : Math.max(0, Math.round(((limits.dailyLimit - entry.requestsToday) / limits.dailyLimit) * 100));
    }
    if (limits.hourLimit) {
        hourPct = inCooldown ? 0 : Math.max(0, Math.round(((limits.hourLimit - entry.requestsHour) / limits.hourLimit) * 100));
    }

    return {
        id,
        title,
        configured,
        unlimited: !limits.dailyLimit,
        inCooldown,
        cooldownResetsIn: inCooldown ? formatDuration(entry.cooldownUntil - now) : '',
        lastError: entry.lastError || '',
        dailyPct,
        dailyUsed: entry.requestsToday,
        dailyLimit: limits.dailyLimit,
        dailyResetsIn: formatDuration(nextMidnightMs() - now),
        hourPct,
        hourUsed: entry.requestsHour,
        hourLimit: limits.hourLimit,
        hourResetsIn: formatDuration((entry.hourWindowStart + 3600000) - now),
        tokensToday: entry.tokensToday
    };
}

function getUsageSnapshot() {
    return {
        updatedAt: new Date().toISOString(),
        providers: [
            buildProviderSnapshot('deepseek', 'DeepSeek AI', Boolean(getEffectiveDeepSeekKey())),
            buildProviderSnapshot('groq', 'Groq AI', Boolean(getEffectiveGroqKey())),
            buildProviderSnapshot('gemini', 'Gemini Cloud', Boolean(getEffectiveGeminiKey())),
            buildProviderSnapshot('openai', 'OpenAI Cloud', Boolean(getEffectiveOpenAIKey())),
            buildProviderSnapshot('local', 'IA Locale (LM Studio / Ollama)', true)
        ]
    };
}

module.exports = {
    PROVIDER_IDS,
    recordSuccess,
    recordQuotaError,
    isProviderInCooldown,
    clearCooldown,
    getUsageSnapshot
};
