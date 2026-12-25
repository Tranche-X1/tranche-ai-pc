const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { getVaultSecret, getVaultPrefs, updateVault } = require('../core/keyVault');
const { stripInvisibleUnicode, redactSecrets } = require('../core/promptGuard');
const { decodeAndValidateAudio } = require('./parakeetSkill');

/**
 * Pont Node.js <-> Python Sidecar Vocal Jalon V1 (adapte d'OpenUltron Apache-2.0).
 * - Jeton interne ephemere CSPRNG (jamais sur disque)
 * - Ecoute loopback stricte 127.0.0.1:5095
 * - Empreinte vocale biometrique chiffree AES-256-GCM dans keyVault.js
 * - Sonde VRAM RTX 3060 12 Go avant faster-whisper
 */

const SIDECAR_PORT = Number(process.env.TRANCHE_SIDECAR_PORT) || 5095;
const SIDECAR_BASE_URL = `http://127.0.0.1:${SIDECAR_PORT}`;
const SIDECAR_TOKEN = crypto.randomBytes(24).toString('hex');
const SAFE_ENV_KEYS = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'USERPROFILE', 'HOME', 'TEMP', 'TMP'];

let sidecarProc = null;

function resolvePythonExecutable() {
    const sidecarDir = path.resolve(__dirname, '..', '..', 'python_sidecar');
    const venvWin = path.join(sidecarDir, '.venv', 'Scripts', 'python.exe');
    const venvPosix = path.join(sidecarDir, '.venv', 'bin', 'python');
    if (fs.existsSync(venvWin)) return { cmd: venvWin, prefixArgs: [] };
    if (fs.existsSync(venvPosix)) return { cmd: venvPosix, prefixArgs: [] };
    if (process.platform === 'win32') return { cmd: 'py', prefixArgs: ['-3'] };
    return { cmd: 'python3', prefixArgs: [] };
}

function buildSidecarEnv() {
    const env = {};
    for (const k of SAFE_ENV_KEYS) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    env.TRANCHE_SIDECAR_PORT = String(SIDECAR_PORT);
    env.TRANCHE_SIDECAR_TOKEN = SIDECAR_TOKEN;
    env.TRANCHE_WHISPER_MODEL = String(process.env.TRANCHE_WHISPER_MODEL || 'small').slice(0, 32);
    return env;
}

function startVoiceSidecar() {
    if (sidecarProc && !sidecarProc.killed) return true;
    const scriptPath = path.resolve(__dirname, '..', '..', 'python_sidecar', 'voice_sidecar.py');
    if (!fs.existsSync(scriptPath)) return false;

    const py = resolvePythonExecutable();
    try {
        sidecarProc = spawn(py.cmd, [...py.prefixArgs, scriptPath], {
            shell: false,
            env: buildSidecarEnv(),
            windowsHide: true,
            stdio: ['ignore', 'ignore', 'ignore']
        });
        sidecarProc.on('exit', () => {
            sidecarProc = null;
        });
        if (typeof sidecarProc.unref === 'function') sidecarProc.unref();
        return true;
    } catch (_) {
        sidecarProc = null;
        return false;
    }
}

function stopVoiceSidecar() {
    if (sidecarProc && !sidecarProc.killed) {
        sidecarProc.kill();
    }
    sidecarProc = null;
}

async function sidecarRequest(endpoint, method = 'GET', body = null, timeoutMs = 20000) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(`${SIDECAR_BASE_URL}${endpoint}`, {
            method,
            headers: {
                'X-Sidecar-Token': SIDECAR_TOKEN,
                ...(body ? { 'Content-Type': 'application/json' } : {})
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: controller.signal
        });
        const data = await res.json();
        if (!res.ok || !data.ok) {
            throw new Error(data?.error || `Sidecar HTTP ${res.status}`);
        }
        return data;
    } finally {
        clearTimeout(timer);
    }
}

function getStoredOwnerEmbedding() {
    const raw = getVaultSecret('voiceIdEmbedding');
    if (!raw) return null;
    try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length >= 64 && parsed.length <= 1024 && parsed.every(x => typeof x === 'number')) {
            return parsed;
        }
    } catch (_) { /* ignore */ }
    return null;
}

async function getVoiceSidecarStatus() {
    const enrolled = Boolean(getStoredOwnerEmbedding());
    const prefs = getVaultPrefs();
    const enforce = prefs.voiceIdEnforce === 'on';
    const threshold = Math.max(0.30, Math.min(0.90, Number(prefs.voiceIdThreshold) || 0.45));

    try {
        const health = await sidecarRequest('/health', 'GET', null, 1800);
        return {
            online: true,
            enrolled,
            enforce,
            threshold,
            ...health
        };
    } catch (_) {
        return {
            online: false,
            enrolled,
            enforce,
            threshold
        };
    }
}

async function enrollOwnerVoice({ audioBase64, mimeType = 'audio/wav' } = {}) {
    const { buffer } = decodeAndValidateAudio(audioBase64, mimeType);
    startVoiceSidecar();
    const res = await sidecarRequest('/voice-id/extract', 'POST', {
        audioBase64: buffer.toString('base64')
    });
    const newEmb = res.embedding;
    if (!Array.isArray(newEmb) || newEmb.length < 64) {
        throw new Error('Empreinte vocale invalide retournee par le sidecar.');
    }

    // Moyenne glissante L2-normalisee si une empreinte existe deja (ameliore la robustesse)
    const existing = getStoredOwnerEmbedding();
    let merged = newEmb;
    if (existing && existing.length === newEmb.length) {
        const sum = existing.map((v, idx) => v * 0.5 + newEmb[idx] * 0.5);
        const norm = Math.hypot(...sum) || 1;
        merged = sum.map(v => Math.round((v / norm) * 1e6) / 1e6);
    }

    updateVault({
        secrets: { voiceIdEmbedding: JSON.stringify(merged) },
        prefs: { voiceIdEnforce: 'on' }
    });
    return { enrolled: true, dims: merged.length };
}

function clearOwnerVoice() {
    updateVault({
        secrets: { voiceIdEmbedding: '__CLEAR__' },
        prefs: { voiceIdEnforce: 'off' }
    });
    return { enrolled: false };
}

async function verifyOwnerVoice({ audioBase64, mimeType = 'audio/wav' } = {}) {
    const ownerEmbedding = getStoredOwnerEmbedding();
    if (!ownerEmbedding) {
        throw new Error('Aucune empreinte vocale proprietaire enregistree.');
    }
    const prefs = getVaultPrefs();
    const threshold = Math.max(0.30, Math.min(0.90, Number(prefs.voiceIdThreshold) || 0.45));
    const { buffer } = decodeAndValidateAudio(audioBase64, mimeType);
    return sidecarRequest('/voice-id/verify', 'POST', {
        audioBase64: buffer.toString('base64'),
        ownerEmbedding,
        threshold
    });
}

async function transcribeWithSidecarV1({ audioBase64, mimeType = 'audio/wav', language = 'fr' } = {}) {
    const { buffer } = decodeAndValidateAudio(audioBase64, mimeType);
    const prefs = getVaultPrefs();
    const ownerEmbedding = getStoredOwnerEmbedding();

    // Garde-fou Voice ID : bloque toute voix tierce si Voice ID est actif
    if (prefs.voiceIdEnforce === 'on' && ownerEmbedding) {
        const check = await sidecarRequest('/voice-id/verify', 'POST', {
            audioBase64: buffer.toString('base64'),
            ownerEmbedding,
            threshold: Math.max(0.30, Math.min(0.90, Number(prefs.voiceIdThreshold) || 0.45))
        });
        if (!check.verified) {
            const err = new Error(`Acces vocal refuse par Voice ID (score ${check.score} < ${check.threshold}).`);
            err.isVoiceIdRejected = true;
            throw err;
        }
    }

    const stt = await sidecarRequest('/stt/transcribe', 'POST', {
        audioBase64: buffer.toString('base64'),
        language: String(language || 'fr').slice(0, 5)
    }, 35000);

    const text = redactSecrets(stripInvisibleUnicode(String(stt.text || ''))).trim();
    if (!text) throw new Error('Transcription locale faster-whisper vide.');
    return { text, engine: stt.engine || 'faster-whisper-local' };
}

module.exports = {
    SIDECAR_PORT,
    startVoiceSidecar,
    stopVoiceSidecar,
    sidecarRequest,
    getStoredOwnerEmbedding,
    getVoiceSidecarStatus,
    enrollOwnerVoice,
    clearOwnerVoice,
    verifyOwnerVoice,
    transcribeWithSidecarV1
};
