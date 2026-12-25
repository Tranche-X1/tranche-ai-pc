const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');
const { redactSecrets, stripInvisibleUnicode } = require('../core/promptGuard');

/**
 * Connecteur Claude Code PC pour Tranche AI :
 * - Detection securisee du binaire local (native .exe ou npm cli.js sans shell)
 * - Mode CLI headless (claude -p via stdin uniquement, zero injection d arguments)
 * - Mode Serveur MCP (claude mcp serve)
 */

const SAFE_ENV_KEYS = [
    'PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'COMSPEC', 'ComSpec',
    'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'NODE_ENV'
];

const INSTALL_HINT = 'Installez Claude Code sur ce PC : irm https://claude.ai/install.ps1 | iex (ou npm install -g @anthropic-ai/claude-code) puis lancez claude login.';

function buildSafeClaudeEnv(apiKey = '') {
    const env = {};
    for (const k of SAFE_ENV_KEYS) {
        if (process.env[k] !== undefined) env[k] = process.env[k];
    }
    const cleanKey = String(apiKey || '').trim();
    if (cleanKey) env.ANTHROPIC_API_KEY = cleanKey;
    return env;
}

function resolveClaudeCodeSpawnSpec() {
    const userProfile = process.env.USERPROFILE || process.env.HOME || '';
    const localAppData = process.env.LOCALAPPDATA || '';
    const appData = process.env.APPDATA || '';

    const nativeCandidates = [
        userProfile && path.join(userProfile, '.local', 'bin', 'claude.exe'),
        localAppData && path.join(localAppData, 'Programs', 'claude', 'claude.exe'),
        localAppData && path.join(localAppData, 'Anthropic', 'claude', 'claude.exe')
    ].filter(Boolean);

    for (const candidate of nativeCandidates) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return { command: candidate, baseArgs: [], kind: 'native-exe' };
            }
        } catch (_) { /* ignore */ }
    }

    const npmCliCandidates = [
        appData && path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
        '/usr/local/lib/node_modules/@anthropic-ai/claude-code/cli.js'
    ].filter(Boolean);

    for (const cliJs of npmCliCandidates) {
        try {
            if (fs.existsSync(cliJs) && fs.statSync(cliJs).isFile()) {
                return { command: process.execPath, baseArgs: [cliJs], kind: 'node-cli' };
            }
        } catch (_) { /* ignore */ }
    }

    // Fallback PATH uniquement si binaire direct (.exe sur Windows ou binaire POSIX)
    try {
        const lookupBin = process.platform === 'win32' ? 'where.exe' : 'which';
        const out = execFileSync(lookupBin, ['claude'], {
            encoding: 'utf8',
            timeout: 2500,
            windowsHide: true,
            stdio: ['ignore', 'pipe', 'ignore']
        });
        const lines = String(out || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        for (const p of lines) {
            if (process.platform === 'win32' && !p.toLowerCase().endsWith('.exe')) continue;
            if (fs.existsSync(p)) {
                return { command: p, baseArgs: [], kind: 'path-bin' };
            }
        }
    } catch (_) { /* non installe */ }

    return null;
}

function isClaudeCodeInstalled() {
    return Boolean(resolveClaudeCodeSpawnSpec());
}

function formatMessagesForCli(system, messages) {
    const parts = [];
    if (system) {
        parts.push(`[INSTRUCTIONS_SYSTEME]\n${String(system).slice(0, 6000)}\n[/INSTRUCTIONS_SYSTEME]`);
    }
    const list = Array.isArray(messages) ? messages.slice(-10) : [];
    for (const m of list) {
        if (!m || !m.content) continue;
        const role = m.role === 'assistant' ? 'Assistant' : 'Utilisateur';
        parts.push(`${role}: ${String(m.content).slice(0, 4000)}`);
    }
    return parts.join('\n\n');
}

function runClaudeCodePrompt({ system = '', messages = [], timeoutMs = 120000, apiKey = '' } = {}) {
    const spec = resolveClaudeCodeSpawnSpec();
    if (!spec) {
        return Promise.reject(new Error(`Claude Code CLI non installe sur ce PC. ${INSTALL_HINT}`));
    }

    const promptText = formatMessagesForCli(system, messages);
    if (!promptText.trim()) {
        return Promise.reject(new Error('Message utilisateur vide pour Claude Code CLI.'));
    }

    const args = [...spec.baseArgs, '-p', '--output-format', 'text'];
    const maxBytes = 256 * 1024;
    const delay = Math.min(Math.max(Number(timeoutMs) || 120000, 10000), 180000);

    return new Promise((resolve, reject) => {
        let settled = false;
        let stdout = '';
        let stderr = '';

        const child = spawn(spec.command, args, {
            shell: false,
            windowsHide: true,
            env: buildSafeClaudeEnv(apiKey),
            stdio: ['pipe', 'pipe', 'pipe']
        });

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try { child.kill(); } catch (_) { /* ignore */ }
            reject(new Error(`Delai depasse Claude Code CLI (${Math.round(delay / 1000)} s).`));
        }, delay);

        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');

        child.stdout.on('data', chunk => {
            if (stdout.length < maxBytes) stdout += chunk;
        });
        child.stderr.on('data', chunk => {
            if (stderr.length < 16384) stderr += chunk;
        });

        child.on('error', err => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(new Error(`Impossible de lancer Claude Code CLI : ${err.message}`));
        });

        child.on('close', code => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            const cleanOut = redactSecrets(stripInvisibleUnicode(stdout)).trim();
            if (code === 0 && cleanOut) {
                resolve(cleanOut);
                return;
            }
            const cleanErr = redactSecrets(stripInvisibleUnicode(stderr)).trim().slice(0, 220);
            reject(new Error(cleanErr ? `Claude Code CLI (${code}) : ${cleanErr}` : `Claude Code CLI a retourne le code ${code}.`));
        });

        try {
            child.stdin.write(promptText, 'utf8');
            child.stdin.end();
        } catch (err) {
            if (!settled) {
                settled = true;
                clearTimeout(timer);
                try { child.kill(); } catch (_) { /* ignore */ }
                reject(new Error(`Echec ecriture stdin Claude Code CLI : ${err.message}`));
            }
        }
    });
}

module.exports = {
    INSTALL_HINT,
    resolveClaudeCodeSpawnSpec,
    isClaudeCodeInstalled,
    runClaudeCodePrompt
};
