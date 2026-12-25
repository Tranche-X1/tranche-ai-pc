const { getEffectiveParakeetKey, getEffectiveGroqKey } = require('../core/requestContext');
const { stripInvisibleUnicode, redactSecrets } = require('../core/promptGuard');
let sidecarBridge = null;
function getSidecarBridge() {
    if (!sidecarBridge) sidecarBridge = require('./voiceIdBridge');
    return sidecarBridge;
}

/**
 * Skill Parakeet AI (NVIDIA ASR STT) en mode local, cloud ou auto.
 * Mode local : serveur Parakeet OpenAI-compatible (127.0.0.1 / LAN).
 * Mode cloud : bascule Groq Whisper v3 turbo si cle Groq disponible.
 */

const ALLOWED_AUDIO_MIMES = new Set([
    'audio/wav',
    'audio/x-wav',
    'audio/mpeg',
    'audio/mp3',
    'audio/mp4',
    'audio/webm',
    'audio/ogg'
]);
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 30000;

function validateParakeetLocalUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || 'http://127.0.0.1:5092/v1/audio/transcriptions').trim());
    } catch (_) {
        throw new Error('URL Parakeet locale invalide.');
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        throw new Error('Protocole Parakeet non autorise.');
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const isLocalOrLan = host === '127.0.0.1' || host === 'localhost' || host === '::1'
        || /^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)
        || /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)
        || /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(host);
    if (!isLocalOrLan) {
        throw new Error('URL Parakeet locale doit cibler localhost ou le reseau local.');
    }
    return parsed.toString();
}

function decodeAndValidateAudio(audioBase64, mimeType) {
    const cleanMime = String(mimeType || '').split(';')[0].trim().toLowerCase();
    if (!ALLOWED_AUDIO_MIMES.has(cleanMime)) {
        throw new Error(`Format audio non autorise : ${cleanMime || 'inconnu'}.`);
    }
    const raw = String(audioBase64 || '').trim();
    if (!raw) throw new Error('Donnees audio vides.');
    const stripped = raw.replace(/^data:audio\/[a-z0-9.+-]+;base64,/i, '');
    if (!/^[A-Za-z0-9+/=\r\n]+$/.test(stripped)) {
        throw new Error('Encodage base64 audio invalide.');
    }
    const buffer = Buffer.from(stripped, 'base64');
    if (buffer.length === 0 || buffer.length > MAX_AUDIO_BYTES) {
        throw new Error('Taille audio invalide (max 10 Mo).');
    }
    return { buffer, mimeType: cleanMime };
}

async function postAudioForm(url, apiKey, buffer, mimeType, modelName, language = 'fr') {
    const ext = mimeType.includes('wav') ? 'wav' : mimeType.includes('ogg') ? 'ogg' : mimeType.includes('mpeg') || mimeType.includes('mp3') ? 'mp3' : 'webm';
    const form = new FormData();
    form.append('file', new Blob([buffer], { type: mimeType }), `audio.${ext}`);
    form.append('model', modelName);
    form.append('response_format', 'json');
    if (language) form.append('language', String(language).slice(0, 8));

    const headers = {};
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const res = await fetch(url, { method: 'POST', headers, body: form, signal: controller.signal });
        if (!res.ok) throw new Error(`Transcription HTTP ${res.status}.`);
        const data = await res.json();
        const text = redactSecrets(stripInvisibleUnicode(String(data?.text || ''))).trim();
        if (!text) throw new Error('Transcription vide.');
        return text;
    } finally {
        clearTimeout(timer);
    }
}

async function transcribeWithParakeet({ audioBase64, mimeType, language = 'fr', mode } = {}) {
    const { buffer, mimeType: cleanMime } = decodeAndValidateAudio(audioBase64, mimeType);
    const activeMode = String(mode || process.env.PARAKEET_MODE || 'auto').toLowerCase();

    if (activeMode === 'local' || activeMode === 'auto') {
        // Priorite 1 (Jalon V1 OpenUltron) : Sidecar faster-whisper VRAM-aware + Voice ID
        try {
            const bridge = getSidecarBridge();
            const status = await bridge.getVoiceSidecarStatus();
            if (status.online && status.faster_whisper_installed) {
                return await bridge.transcribeWithSidecarV1({ audioBase64, mimeType: cleanMime, language });
            }
        } catch (err) {
            if (err && err.isVoiceIdRejected) throw err;
        }

        // Priorite 2 : Serveur Parakeet local compatible OpenAI
        try {
            const localUrl = validateParakeetLocalUrl(process.env.PARAKEET_API_URL);
            const text = await postAudioForm(
                localUrl,
                getEffectiveParakeetKey(),
                buffer,
                cleanMime,
                process.env.PARAKEET_MODEL || 'nvidia/parakeet-tdt-0.6b-v3',
                language
            );
            return { text, engine: 'parakeet-local' };
        } catch (err) {
            if (activeMode === 'local') throw err;
        }
    }

    const groqKey = getEffectiveGroqKey();
    if (!groqKey) {
        throw new Error('Parakeet local indisponible et aucune cle Groq cloud configuree.');
    }
    const text = await postAudioForm(
        'https://api.groq.com/openai/v1/audio/transcriptions',
        groqKey,
        buffer,
        cleanMime,
        'whisper-large-v3-turbo',
        language
    );
    return { text, engine: 'groq-whisper-cloud' };
}

module.exports = {
    ALLOWED_AUDIO_MIMES,
    MAX_AUDIO_BYTES,
    validateParakeetLocalUrl,
    decodeAndValidateAudio,
    transcribeWithParakeet
};
