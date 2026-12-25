const { AsyncLocalStorage } = require('node:async_hooks');
const { getVaultSecret, getVaultPrefs } = require('./keyVault');

/**
 * Contexte par requete pour les cles API personnelles (BYOK + Coffre chiffre local + .env).
 * Ordre de priorite : En-tete session > Coffre chiffre local (vault.enc.json) > .env
 */
const als = new AsyncLocalStorage();

function runWithUserKeys(keys, fn) {
    return als.run(keys || {}, fn);
}

function getRequestKeys() {
    return als.getStore() || {};
}

function getEffectiveDeepSeekKey() {
    const req = getRequestKeys();
    return (req.deepseekKey || getVaultSecret('deepseekKey') || process.env.DEEPSEEK_API_KEY || '').trim();
}

function getEffectiveDeepSeekModel() {
    const req = getRequestKeys();
    return (req.deepseekModel || process.env.DEEPSEEK_MODEL || 'deepseek-chat').trim();
}

function getEffectiveGroqKey() {
    const req = getRequestKeys();
    return (req.groqKey || getVaultSecret('groqKey') || process.env.GROQ_API_KEY || '').trim();
}

function getEffectiveGroqModel() {
    const req = getRequestKeys();
    return (req.groqModel || process.env.GROQ_MODEL || 'llama-3.3-70b-versatile').trim();
}

function getEffectiveGeminiKey() {
    const req = getRequestKeys();
    return (req.geminiKey || getVaultSecret('geminiKey') || process.env.GEMINI_API_KEY || '').trim();
}

function getEffectiveGeminiModel() {
    const req = getRequestKeys();
    return (req.geminiModel || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite').trim();
}

function getEffectiveOpenAIKey() {
    const req = getRequestKeys();
    return (req.openaiKey || getVaultSecret('openaiKey') || process.env.OPENAI_API_KEY || '').trim();
}

function getEffectiveAnthropicKey() {
    const req = getRequestKeys();
    return (req.anthropicKey || getVaultSecret('anthropicKey') || process.env.ANTHROPIC_API_KEY || '').trim();
}

function getEffectiveAnthropicModel() {
    const req = getRequestKeys();
    return (req.anthropicModel || process.env.ANTHROPIC_MODEL || 'claude-sonnet-4-6').trim();
}

function getEffectiveNotionKey() {
    const req = getRequestKeys();
    return (req.notionKey || getVaultSecret('notionKey') || process.env.NOTION_API_KEY || '').trim();
}

function getEffectiveParakeetKey() {
    const req = getRequestKeys();
    return (req.parakeetKey || getVaultSecret('parakeetKey') || process.env.PARAKEET_API_KEY || '').trim();
}

function getEffectiveAzureSpeechKey() {
    const req = getRequestKeys();
    return (req.azureSpeechKey || getVaultSecret('azureSpeechKey') || process.env.AZURE_SPEECH_KEY || '').trim();
}

function getEffectiveAzureSpeechRegion() {
    const req = getRequestKeys();
    const prefs = getVaultPrefs();
    return (req.azureSpeechRegion || prefs.azureSpeechRegion || process.env.AZURE_SPEECH_REGION || 'francecentral').trim();
}

function getEffectiveGoogleToken() {
    const req = getRequestKeys();
    return (req.googleToken || getVaultSecret('googleToken') || process.env.GOOGLE_ACCESS_TOKEN || '').trim();
}

module.exports = {
    runWithUserKeys,
    getRequestKeys,
    getEffectiveDeepSeekKey,
    getEffectiveDeepSeekModel,
    getEffectiveGroqKey,
    getEffectiveGroqModel,
    getEffectiveGeminiKey,
    getEffectiveGeminiModel,
    getEffectiveOpenAIKey,
    getEffectiveAnthropicKey,
    getEffectiveAnthropicModel,
    getEffectiveNotionKey,
    getEffectiveParakeetKey,
    getEffectiveAzureSpeechKey,
    getEffectiveAzureSpeechRegion,
    getEffectiveGoogleToken
};
