const fs = require('fs');
const path = require('path');
const {
    stripInvisibleUnicode,
    containsSecretPattern,
    detectMemoryPoisoning
} = require('./promptGuard');

/**
 * Gestionnaire de memoire Markdown Hermes (SOUL.md, MEMORY.md, SKILLS.md).
 * Protege contre la traversee de chemin, la fuite de secrets et
 * l'empoisonnement de memoire (OWASP ASI06).
 */

const ALLOWED_MEMORY_FILES = new Set(['SOUL.md', 'MEMORY.md', 'SKILLS.md']);
const WRITABLE_MEMORY_FILES = new Set(['MEMORY.md', 'SKILLS.md']);
const MAX_MEMORY_BYTES = 32 * 1024;

function resolveMemoryDir() {
    return path.resolve(__dirname, '..', '..', process.env.MEMORY_DIR || 'memory');
}

function resolveSafeMemoryPath(filename) {
    if (!ALLOWED_MEMORY_FILES.has(filename)) {
        throw new Error(`Fichier memoire non autorise : ${filename}`);
    }
    const baseDir = resolveMemoryDir();
    const target = path.resolve(baseDir, filename);
    if (!target.startsWith(baseDir + path.sep)) {
        throw new Error('Chemin memoire invalide.');
    }
    return target;
}

function readMemoryFile(filename) {
    const target = resolveSafeMemoryPath(filename);
    try {
        return fs.readFileSync(target, 'utf8');
    } catch (_) {
        return '';
    }
}

function writeMemoryFile(filename, content) {
    if (!WRITABLE_MEMORY_FILES.has(filename)) {
        throw new Error(`Modification directe interdite pour ${filename}.`);
    }
    const cleaned = stripInvisibleUnicode(String(content || ''));
    if (Buffer.byteLength(cleaned, 'utf8') > MAX_MEMORY_BYTES) {
        throw new Error('Taille maximale memoire depassee (32 Ko).');
    }
    if (containsSecretPattern(cleaned)) {
        throw new Error('Ecriture bloquee : motif de secret detecte dans la memoire.');
    }
    if (detectMemoryPoisoning(cleaned)) {
        throw new Error('Ecriture bloquee : motif d injection ou balise interdite detecte.');
    }
    const target = resolveSafeMemoryPath(filename);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const tmp = `${target}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, cleaned, 'utf8');
    fs.renameSync(tmp, target);
    return cleaned;
}

function appendMemoryEntry(filename, note) {
    const cleanNote = stripInvisibleUnicode(String(note || '')).trim().slice(0, 600);
    if (!cleanNote) throw new Error('Note memoire vide.');
    const current = readMemoryFile(filename).trimEnd();
    const stamp = new Date().toISOString().slice(0, 10);
    const next = `${current}\n- [${stamp}] ${cleanNote}\n`;
    return writeMemoryFile(filename, next);
}

function loadMemoryContext() {
    return {
        soul: readMemoryFile('SOUL.md'),
        memory: readMemoryFile('MEMORY.md'),
        skills: readMemoryFile('SKILLS.md')
    };
}

module.exports = {
    ALLOWED_MEMORY_FILES,
    WRITABLE_MEMORY_FILES,
    MAX_MEMORY_BYTES,
    readMemoryFile,
    writeMemoryFile,
    appendMemoryEntry,
    loadMemoryContext
};
