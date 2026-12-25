const {
    getEffectiveGeminiKey,
    getEffectiveAzureSpeechKey,
    getEffectiveAzureSpeechRegion
} = require('../core/requestContext');
const { stripInvisibleUnicode } = require('../core/promptGuard');

/**
 * Module Voix & TTS Multi-Voix Tranche AI.
 * Supporte :
 * 1. Gemini TTS natif (gemini-3.8-flash-tts) avec la cle GEMINI_API_KEY
 * 2. Azure Speech Neural Voices avec echappement XML/SSML strict
 * 3. Repli voix systeme locale du navigateur
 */

const AZURE_REGION_RE = /^[a-z0-9]{2,32}$/;

const VOICE_CATALOG = [
    { id: 'gemini:Kore', geminiVoice: 'Kore', label: 'Kore (Gemini - Naturelle et douce)', lang: 'fr-FR', provider: 'gemini' },
    { id: 'gemini:Puck', geminiVoice: 'Puck', label: 'Puck (Gemini - Dynamique)', lang: 'fr-FR', provider: 'gemini' },
    { id: 'gemini:Aoede', geminiVoice: 'Aoede', label: 'Aoede (Gemini - Chaleureuse)', lang: 'fr-FR', provider: 'gemini' },
    { id: 'gemini:Zephyr', geminiVoice: 'Zephyr', label: 'Zephyr (Gemini - Fluide)', lang: 'fr-FR', provider: 'gemini' },
    { id: 'gemini:Charon', geminiVoice: 'Charon', label: 'Charon (Gemini - Grave et pose)', lang: 'fr-FR', provider: 'gemini' },
    { id: 'gemini:Leda', geminiVoice: 'Leda', label: 'Leda (Gemini - Calme et claire)', lang: 'fr-FR', provider: 'gemini' },
    { id: 'gemini:Fenrir', geminiVoice: 'Fenrir', label: 'Fenrir (Gemini - Expressif)', lang: 'fr-FR', provider: 'gemini' },
    { id: 'en-US-AvaMultilingualNeural', label: 'Ava (Azure - Multilingue)', lang: 'fr-FR', provider: 'azure' },
    { id: 'browser-default', label: 'Voix systeme locale (Gratuite)', lang: 'fr-FR', provider: 'browser' }
];

const ALLOWED_VOICE_IDS = new Set(VOICE_CATALOG.map(v => v.id));

function escapeXml(str) {
    return String(str || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function formatFrenchSsmlText(cleanText, lang) {
    const escaped = escapeXml(cleanText);
    if (lang !== 'fr-FR') return escaped;
    return escaped.replace(/\bAI\b/g, '<lang xml:lang="en-US">A.I.</lang>');
}

function validateAzureRegion(region) {
    const clean = String(region || 'francecentral').trim().toLowerCase();
    if (!AZURE_REGION_RE.test(clean)) {
        throw new Error('Region Azure Speech invalide.');
    }
    return clean;
}

function listVoices() {
    const geminiReady = Boolean(getEffectiveGeminiKey());
    const azureReady = Boolean(getEffectiveAzureSpeechKey());
    return {
        geminiConfigured: geminiReady,
        azureConfigured: azureReady,
        voices: VOICE_CATALOG.map(v => ({
            id: v.id,
            label: v.label,
            lang: v.lang,
            provider: v.provider,
            available: v.provider === 'browser' ? true : v.provider === 'gemini' ? geminiReady : azureReady
        }))
    };
}

function extractGeminiAudioBase64(data) {
    if (data && data.output_audio && data.output_audio.data) {
        return data.output_audio.data;
    }
    const steps = Array.isArray(data?.steps) ? data.steps : [];
    for (let i = steps.length - 1; i >= 0; i--) {
        const step = steps[i];
        if (step?.type !== 'model_output' || !Array.isArray(step.content)) continue;
        for (let j = step.content.length - 1; j >= 0; j--) {
            const item = step.content[j];
            if (item?.type === 'audio' && item.data) return item.data;
        }
    }
    const outputs = Array.isArray(data?.outputs) ? data.outputs : [];
    for (let i = outputs.length - 1; i >= 0; i--) {
        const item = outputs[i];
        if (item?.type === 'audio' && item.data) return item.data;
    }
    return null;
}

async function synthesizeGeminiSpeech({ text, voice }) {
    const apiKey = getEffectiveGeminiKey();
    if (!apiKey) {
        throw new Error('Cle GEMINI_API_KEY manquante pour Gemini TTS.');
    }
    const model = process.env.GEMINI_TTS_MODEL || 'gemini-3.8-flash-tts';
    const rawText = stripInvisibleUnicode(String(text || '')).trim().slice(0, 1500);
    if (!rawText) throw new Error('Texte TTS vide.');
    const cleanText = rawText.replace(/\bAI\b/g, 'A.I.');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20000);
    try {
        const res = await fetch('https://generativelanguage.googleapis.com/v1beta/interactions', {
            method: 'POST',
            headers: {
                'x-goog-api-key': apiKey,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                model,
                input: [{
                    type: 'user_input',
                    content: [{
                        type: 'text',
                        text: cleanText,
                        annotations: [{
                            type: 'speech_metadata',
                            style: 'warm, natural, clear French personal assistant, always pronouncing "A.I." in English as "Ay-Eye"'
                        }]
                    }]
                }],
                response_format: { type: 'audio' },
                generation_config: {
                    speech_config: [{ voice: voice.geminiVoice || 'Kore' }]
                }
            }),
            signal: controller.signal
        });

        if (!res.ok) {
            throw new Error(`Erreur Gemini TTS HTTP ${res.status}.`);
        }
        const data = await res.json();
        const audioBase64 = extractGeminiAudioBase64(data);
        if (!audioBase64) {
            throw new Error('Audio Gemini TTS introuvable dans la reponse.');
        }
        return {
            audioBase64,
            mimeType: 'audio/wav',
            voiceId: voice.id,
            provider: 'gemini'
        };
    } finally {
        clearTimeout(timer);
    }
}

async function synthesizeAzureSpeech({ text, voiceId = 'fr-FR-DeniseNeural' } = {}) {
    const key = getEffectiveAzureSpeechKey();
    if (!key) {
        throw new Error('Cle AZURE_SPEECH_KEY manquante.');
    }
    if (!ALLOWED_VOICE_IDS.has(voiceId) || voiceId === 'browser-default') {
        throw new Error('Voix Azure non autorisee.');
    }
    const voice = VOICE_CATALOG.find(v => v.id === voiceId && v.provider === 'azure');
    if (!voice) throw new Error('Voix Azure introuvable.');

    const region = validateAzureRegion(getEffectiveAzureSpeechRegion());
    const cleanText = stripInvisibleUnicode(String(text || '')).trim().slice(0, 1500);
    if (!cleanText) throw new Error('Texte TTS vide.');

    const ssmlBody = formatFrenchSsmlText(cleanText, voice.lang);
    const ssml = `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${voice.lang}"><voice name="${voice.id}">${ssmlBody}</voice></speak>`;
    const url = `https://${region}.tts.speech.microsoft.com/cognitiveservices/v1`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Ocp-Apim-Subscription-Key': key,
                'Content-Type': 'application/ssml+xml',
                'X-Microsoft-OutputFormat': 'audio-24khz-48kbitrate-mono-mp3',
                'User-Agent': 'TrancheAI/1.0'
            },
            body: ssml,
            signal: controller.signal
        });
        if (!res.ok) {
            throw new Error(`Erreur Azure Speech TTS HTTP ${res.status}.`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        return {
            audioBase64: buf.toString('base64'),
            mimeType: 'audio/mpeg',
            voiceId: voice.id,
            provider: 'azure'
        };
    } finally {
        clearTimeout(timer);
    }
}

async function synthesizeSpeech({ text, voiceId = 'gemini:Kore' } = {}) {
    if (!ALLOWED_VOICE_IDS.has(voiceId) || voiceId === 'browser-default') {
        throw new Error('Voix TTS non autorisee.');
    }
    const voice = VOICE_CATALOG.find(v => v.id === voiceId);
    if (!voice) throw new Error('Voix TTS introuvable.');
    if (voice.provider === 'gemini') {
        return synthesizeGeminiSpeech({ text, voice });
    }
    return synthesizeAzureSpeech({ text, voiceId });
}

module.exports = {
    VOICE_CATALOG,
    ALLOWED_VOICE_IDS,
    escapeXml,
    validateAzureRegion,
    listVoices,
    synthesizeAzureSpeech,
    synthesizeSpeech
};
