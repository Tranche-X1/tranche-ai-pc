const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

/**
 * Coffre-fort local chiffre AES-256-GCM pour les cles API et preferences utilisateur.
 * Persiste les cles localement sur le PC sans jamais les exposer en clair au navigateur.
 */

const SECRET_FIELDS = [
    'deepseekKey',
    'groqKey',
    'geminiKey',
    'openaiKey',
    'anthropicKey',
    'notionKey',
    'parakeetKey',
    'azureSpeechKey',
    'googleToken',
    'voiceIdEmbedding',
    'msClientId',
    'msAccessToken',
    'msRefreshToken'
];

const PREF_FIELDS = [
    'azureSpeechRegion',
    'voiceId',
    'autoSpeak',
    'wakeWord',
    'sfxEnabled',
    'provider',
    'taskMode',
    'voiceIdEnforce',
    'voiceIdThreshold',
    'msTokenExpiresAt',
    'msUserEmail'
];

let vaultCache = null;
let masterKeyCache = null;

function dataDirPath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
}

function vaultFilePath() {
    return path.join(dataDirPath(), 'vault.enc.json');
}

function masterKeyFilePath() {
    return path.join(dataDirPath(), '.vault.key');
}

function getMasterKey() {
    if (masterKeyCache) return masterKeyCache;
    const envSecret = String(process.env.SESSION_SECRET || '').trim();
    if (envSecret.length >= 32) {
        masterKeyCache = crypto.createHash('sha256').update(envSecret, 'utf8').digest();
        return masterKeyCache;
    }
    const keyFile = masterKeyFilePath();
    try {
        const rawHex = fs.readFileSync(keyFile, 'utf8').trim();
        if (/^[a-f0-9]{64}$/i.test(rawHex)) {
            masterKeyCache = Buffer.from(rawHex, 'hex');
            return masterKeyCache;
        }
    } catch (_) { /* genere nouvelle cle locale */ }
    const generated = crypto.randomBytes(32);
    fs.writeFileSync(keyFile, generated.toString('hex'), { encoding: 'utf8', mode: 0o600 });
    masterKeyCache = generated;
    return masterKeyCache;
}

function encryptObject(obj) {
    const key = getMasterKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
        v: 1,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        data: encrypted.toString('base64')
    };
}

function decryptObject(payload) {
    if (!payload || payload.v !== 1 || !payload.iv || !payload.tag || !payload.data) {
        return null;
    }
    const key = getMasterKey();
    const decipher = crypto.createDecipheriv(
        'aes-256-gcm',
        key,
        Buffer.from(payload.iv, 'base64')
    );
    decipher.setAuthTag(Buffer.from(payload.tag, 'base64'));
    const decrypted = Buffer.concat([
        decipher.update(Buffer.from(payload.data, 'base64')),
        decipher.final()
    ]);
    return JSON.parse(decrypted.toString('utf8'));
}

function loadVault() {
    if (vaultCache) return vaultCache;
    const empty = { secrets: {}, prefs: {} };
    try {
        const raw = fs.readFileSync(vaultFilePath(), 'utf8');
        const parsed = decryptObject(JSON.parse(raw));
        if (parsed && typeof parsed === 'object') {
            vaultCache = {
                secrets: parsed.secrets && typeof parsed.secrets === 'object' ? parsed.secrets : {},
                prefs: parsed.prefs && typeof parsed.prefs === 'object' ? parsed.prefs : {}
            };
            return vaultCache;
        }
    } catch (_) { /* premier demarrage ou cle regeneree */ }
    vaultCache = empty;
    return vaultCache;
}

function saveVault() {
    const current = loadVault();
    const encrypted = encryptObject(current);
    const file = vaultFilePath();
    const tmp = `${file}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify(encrypted, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
}

function getVaultSecret(field) {
    if (!SECRET_FIELDS.includes(field)) return '';
    const v = loadVault();
    return String(v.secrets[field] || '').trim();
}

function getVaultPrefs() {
    const v = loadVault();
    return { ...v.prefs };
}

function getVaultPublicSummary() {
    const v = loadVault();
    const configured = {};
    for (const field of SECRET_FIELDS) {
        configured[field] = Boolean(String(v.secrets[field] || '').trim());
    }
    return {
        configured,
        prefs: { ...v.prefs }
    };
}

function updateVault({ secrets = {}, prefs = {} } = {}) {
    const v = loadVault();
    if (secrets && typeof secrets === 'object') {
        for (const field of SECRET_FIELDS) {
            if (!Object.prototype.hasOwnProperty.call(secrets, field)) continue;
            const raw = String(secrets[field] ?? '').trim();
            const maxLen = field === 'voiceIdEmbedding' ? 16384 : 512;
            if (raw === '__CLEAR__') {
                delete v.secrets[field];
            } else if (raw.length > 0 && raw.length <= maxLen) {
                v.secrets[field] = raw;
            }
        }
    }
    if (prefs && typeof prefs === 'object') {
        for (const field of PREF_FIELDS) {
            if (!Object.prototype.hasOwnProperty.call(prefs, field)) continue;
            const val = String(prefs[field] ?? '').trim().slice(0, 120);
            v.prefs[field] = val;
        }
    }
    saveVault();
    return getVaultPublicSummary();
}

module.exports = {
    SECRET_FIELDS,
    PREF_FIELDS,
    getVaultSecret,
    getVaultPrefs,
    getVaultPublicSummary,
    updateVault
};
