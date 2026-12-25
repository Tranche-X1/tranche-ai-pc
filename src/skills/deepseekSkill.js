const { chatMessages, getLastUsedProvider } = require('../core/llmClient');
const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');

/**
 * Skill DeepSeek AI : raisonnement profond, analyse technique et generation de code.
 */

async function runDeepSeekReasoning({ prompt, mode = 'reasoning', systemHint = '' } = {}) {
    const cleanPrompt = sanitizeUserInput(prompt, 4000);
    if (!cleanPrompt) {
        throw new Error('Prompt DeepSeek vide.');
    }
    const cleanHint = sanitizeUserInput(systemHint, 600);
    const system = [
        'Tu es le module de raisonnement avance DeepSeek de Tranche AI.',
        'Fournis des reponses rigoureuses, structurees et orientees action.',
        cleanHint
    ].filter(Boolean).join('\n');

    const reply = await chatMessages({
        system,
        messages: [{ role: 'user', content: cleanPrompt }],
        taskMode: mode === 'fast' ? 'fast' : 'reasoning',
        temperature: 0.25,
        maxTokens: 2048
    });

    return {
        provider: getLastUsedProvider(),
        reply: redactSecrets(reply)
    };
}

module.exports = { runDeepSeekReasoning };
