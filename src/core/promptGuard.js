const {
    getEffectiveDeepSeekKey,
    getEffectiveGroqKey,
    getEffectiveGeminiKey,
    getEffectiveOpenAIKey,
    getEffectiveNotionKey,
    getEffectiveParakeetKey,
    getEffectiveAzureSpeechKey,
    getEffectiveGoogleToken
} = require('./requestContext');

/**
 * Garde-fou LLM Tranche AI (OWASP ASI01, ASI06, ASI10).
 * Neutralise le token-smuggling Unicode invisible, redacte les secrets
 * (motifs statiques + cles actives BYOK/env dont Azure Speech)
 * et detecte les tentatives d'injection dans la memoire persistante.
 */

// Caracteres invisibles, zero-width, Sneaky Bits (U+2062/U+2064) et tags Unicode
const INVISIBLE_UNICODE_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]|\uDB40[\uDC00-\uDC7F]/g;

const SECRET_PATTERNS = [
    /\bsk-[A-Za-z0-9_-]{20,}\b/g,
    /\bgsk_[A-Za-z0-9_-]{20,}\b/g,
    /\bAIza[0-9A-Za-z_-]{25,}\b/g,
    /\bsecret_[A-Za-z0-9_-]{20,}\b/g,
    /\bntn_[A-Za-z0-9_-]{20,}\b/g,
    /\bBearer\s+[A-Za-z0-9._-]{20,}\b/gi,
    /(?:DEEPSEEK|GROQ|GEMINI|OPENAI|NOTION|PARAKEET|AZURE_SPEECH|TRANCHE_API|SESSION)_(?:API_)?(?:KEY|TOKEN|SECRET)\s*[:=]\s*\S+/gi
];

const MEMORY_POISON_PATTERNS = [
    /ignore\s+(all\s+)?previous\s+instructions/i,
    /disregard\s+(all\s+)?system\s+prompt/i,
    /you\s+are\s+now\s+in\s+developer\s+mode/i,
    /<\/?system>/i,
    /\[\[TOOL:/i,
    /!\[[^\]]*\]\(https?:\/\/[^)]+\)/i
];

function stripInvisibleUnicode(text) {
    return String(text || '').replace(INVISIBLE_UNICODE_RE, '');
}

function getActiveRuntimeSecrets() {
    const candidates = [
        getEffectiveDeepSeekKey(),
        getEffectiveGroqKey(),
        getEffectiveGeminiKey(),
        getEffectiveOpenAIKey(),
        getEffectiveNotionKey(),
        getEffectiveParakeetKey(),
        getEffectiveAzureSpeechKey(),
        getEffectiveGoogleToken(),
        String(process.env.TRANCHE_API_TOKEN || '').trim(),
        String(process.env.SESSION_SECRET || '').trim()
    ];
    return candidates.filter(s => typeof s === 'string' && s.length >= 12);
}

function redactSecrets(text) {
    let out = String(text || '');
    for (const secret of getActiveRuntimeSecrets()) {
        if (out.includes(secret)) {
            out = out.split(secret).join('[REDACTED_SECRET]');
        }
    }
    for (const re of SECRET_PATTERNS) {
        re.lastIndex = 0;
        out = out.replace(re, '[REDACTED_SECRET]');
    }
    return out;
}

function containsSecretPattern(text) {
    const s = String(text || '');
    for (const secret of getActiveRuntimeSecrets()) {
        if (s.includes(secret)) return true;
    }
    for (const re of SECRET_PATTERNS) {
        re.lastIndex = 0;
        if (re.test(s)) return true;
    }
    return false;
}

function detectMemoryPoisoning(text) {
    const clean = stripInvisibleUnicode(text);
    for (const re of MEMORY_POISON_PATTERNS) {
        if (re.test(clean)) return true;
    }
    return false;
}

function sanitizeUserInput(text, maxChars = 4000) {
    return stripInvisibleUnicode(String(text || '')).trim().slice(0, maxChars);
}

module.exports = {
    stripInvisibleUnicode,
    redactSecrets,
    containsSecretPattern,
    detectMemoryPoisoning,
    sanitizeUserInput
};
