const fs = require('fs');
const path = require('path');
const { stripInvisibleUnicode, redactSecrets } = require('../core/promptGuard');

/**
 * Bac a sable local Tranche AI (Phase 4).
 * Confine strictement les operations locales au dossier SANDBOX_DIR (workspace/).
 * Aucune execution shell, aucun acces hors sandbox, blocage des fichiers sensibles.
 */

const MAX_READ_BYTES = 256 * 1024;
const MAX_DIR_ENTRIES = 100;
const BLOCKED_NAME_RE = /(^\.env(\.|$)|\.pem$|\.key$|\.p12$|\.pfx$|id_rsa|id_ed25519|credentials|secrets?\.json|^\.git$)/i;

function getSandboxRoot() {
    const dir = path.resolve(__dirname, '..', '..', process.env.SANDBOX_DIR || 'workspace');
    fs.mkdirSync(dir, { recursive: true });
    return fs.realpathSync(dir);
}

function resolveSandboxedPath(relativePath = '.') {
    const raw = String(relativePath || '.').trim();
    if (!raw || raw.includes('\0')) {
        throw new Error('Chemin sandbox invalide.');
    }
    if (path.isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || /^(\\\\|\/\/)/.test(raw)) {
        throw new Error('Chemin absolu ou UNC interdit dans le bac a sable.');
    }
    const root = getSandboxRoot();
    const candidate = path.resolve(root, raw);
    if (candidate !== root && !candidate.startsWith(root + path.sep)) {
        throw new Error('Evasion du bac a sable bloquee.');
    }

    const segments = path.relative(root, candidate).split(path.sep).filter(Boolean);
    for (const seg of segments) {
        const normalizedSeg = seg.replace(/[. ]+$/g, '');
        if (BLOCKED_NAME_RE.test(seg) || BLOCKED_NAME_RE.test(normalizedSeg)) {
            throw new Error(`Acces interdit au fichier sensible : ${seg}`);
        }
    }

    if (fs.existsSync(candidate)) {
        const real = fs.realpathSync(candidate);
        if (real !== root && !real.startsWith(root + path.sep)) {
            throw new Error('Lien symbolique hors bac a sable bloque.');
        }
        return real;
    }
    return candidate;
}

function listSandboxDir(relativePath = '.') {
    const target = resolveSandboxedPath(relativePath);
    if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
        throw new Error('Dossier sandbox introuvable.');
    }
    const entries = fs.readdirSync(target, { withFileTypes: true });
    const result = [];
    for (const entry of entries) {
        if (BLOCKED_NAME_RE.test(entry.name)) continue;
        result.push({
            name: entry.name,
            type: entry.isDirectory() ? 'dir' : 'file'
        });
        if (result.length >= MAX_DIR_ENTRIES) break;
    }
    return result;
}

function readSandboxFile(relativePath) {
    const target = resolveSandboxedPath(relativePath);
    if (!fs.existsSync(target)) {
        throw new Error('Fichier sandbox introuvable.');
    }
    const stat = fs.statSync(target);
    if (!stat.isFile()) {
        throw new Error('La cible n est pas un fichier.');
    }
    if (stat.size > MAX_READ_BYTES) {
        throw new Error('Fichier trop volumineux pour le bac a sable (max 256 Ko).');
    }
    const raw = fs.readFileSync(target, 'utf8');
    return redactSecrets(stripInvisibleUnicode(raw));
}

module.exports = {
    MAX_READ_BYTES,
    getSandboxRoot,
    resolveSandboxedPath,
    listSandboxDir,
    readSandboxFile
};
