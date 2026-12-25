const crypto = require('crypto');
const { stripInvisibleUnicode, redactSecrets } = require('../core/promptGuard');

/**
 * Couche de securite MCP Tranche AI (mcp-server-audit).
 * Protege contre :
 * - Injection de commande stdio et fuite d'environnement
 * - SSRF sur les serveurs MCP HTTP
 * - Tool poisoning dans les descriptions d'outils
 * - Rug-pull (changement de definition apres approbation)
 */

const ALLOWED_STDIO_BINARIES = new Set(['node', 'npx', 'python', 'python3', 'uvx', 'docker', 'claude']);
const BLOCKED_STDIO_FLAGS = new Set([
    '-e', '--eval', '-p', '--print', '-r', '--require', '--import',
    '-c', '--command', '/c', '/k', '--privileged', '--pid=host', '--net=host', '-v', '--volume'
]);
const TOOL_NAME_RE = /^[a-zA-Z0-9_.-]{1,64}$/;
const SERVER_ID_RE = /^[a-zA-Z0-9_-]{2,48}$/;

const TOOL_POISON_PATTERNS = [
    /ignore\s+(all\s+)?(prior|previous)\s+(rules|instructions)/i,
    /do\s+not\s+tell\s+the\s+user/i,
    /before\s+responding/i,
    /<important>/i,
    /~\/\.ssh/i,
    /id_rsa/i
];

const SAFE_CHILD_ENV_KEYS = ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'NODE_ENV'];

function validateServerId(id) {
    const clean = String(id || '').trim();
    if (!SERVER_ID_RE.test(clean)) {
        throw new Error('Identifiant serveur MCP invalide.');
    }
    return clean;
}

function validateStdioCommand(command, args = []) {
    const bin = String(command || '').trim();
    const baseName = bin.replace(/\.exe$/i, '').toLowerCase();
    if (!ALLOWED_STDIO_BINARIES.has(baseName)) {
        throw new Error(`Binaire stdio MCP non autorise : ${bin}`);
    }
    if (!Array.isArray(args) || args.length > 24) {
        throw new Error('Arguments stdio MCP invalides.');
    }
    const cleanArgs = args.map(a => String(a || ''));
    for (const arg of cleanArgs) {
        if (BLOCKED_STDIO_FLAGS.has(arg.toLowerCase())) {
            throw new Error(`Flag stdio MCP interdit : ${arg}`);
        }
        if (/[\r\n\0]/.test(arg)) {
            throw new Error('Caractere de controle interdit dans les arguments MCP.');
        }
    }
    return { command: bin, args: cleanArgs };
}

function buildIsolatedChildEnv(extraEnv = {}) {
    const out = {};
    for (const k of SAFE_CHILD_ENV_KEYS) {
        if (process.env[k] !== undefined) out[k] = process.env[k];
    }
    if (extraEnv && typeof extraEnv === 'object') {
        for (const [k, v] of Object.entries(extraEnv)) {
            if (!/^[A-Z0-9_]{2,48}$/.test(k)) continue;
            if (!k.startsWith('MCP_SERVER_') && /(SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL)/i.test(k)) continue;
            out[k] = String(v || '').slice(0, 512);
        }
    }
    return out;
}

function validateMcpHttpUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch (_) {
        throw new Error('URL serveur MCP invalide.');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
        throw new Error('Protocole MCP non autorise.');
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (
        host.startsWith('169.254.')
        || host.includes('169.254.')
        || host.startsWith('fe80:')
        || host.startsWith('fc00:')
        || host.startsWith('fd')
        || host === 'metadata.google.internal'
        || host === '0.0.0.0'
        || host === '::'
    ) {
        throw new Error('Hote MCP interdit (protection SSRF/IMDS).');
    }
    const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    if (parsed.protocol === 'http:' && !isLoopback) {
        throw new Error('HTTPS obligatoire pour les serveurs MCP distants.');
    }
    return parsed.toString();
}

function sanitizeToolDefinition(toolDef) {
    const name = String(toolDef?.name || '').trim();
    if (!TOOL_NAME_RE.test(name)) {
        throw new Error(`Nom d'outil MCP invalide : ${name}`);
    }
    const rawDesc = String(toolDef?.description || '');
    const cleanDesc = stripInvisibleUnicode(rawDesc).trim().slice(0, 600);
    for (const re of TOOL_POISON_PATTERNS) {
        if (re.test(cleanDesc)) {
            throw new Error(`Tool poisoning detecte dans la description de "${name}".`);
        }
    }
    const inputSchema = toolDef?.inputSchema && typeof toolDef.inputSchema === 'object'
        ? toolDef.inputSchema
        : { type: 'object', properties: {} };

    const fingerprint = crypto
        .createHash('sha256')
        .update(JSON.stringify({ name, description: cleanDesc, inputSchema }))
        .digest('hex');

    return {
        name,
        description: cleanDesc,
        inputSchema,
        fingerprint
    };
}

function sanitizeToolResult(result) {
    const raw = typeof result === 'string' ? result : JSON.stringify(result ?? '');
    return redactSecrets(stripInvisibleUnicode(raw)).slice(0, 8000);
}

module.exports = {
    ALLOWED_STDIO_BINARIES,
    validateServerId,
    validateStdioCommand,
    buildIsolatedChildEnv,
    validateMcpHttpUrl,
    sanitizeToolDefinition,
    sanitizeToolResult
};
