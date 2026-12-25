const { spawn } = require('child_process');
const {
    validateStdioCommand,
    buildIsolatedChildEnv,
    validateMcpHttpUrl,
    sanitizeToolDefinition,
    sanitizeToolResult
} = require('./mcpSecurity');

/**
 * Client MCP JSON-RPC 2.0 (stdio et HTTP).
 * Supporte initialize, tools/list et tools/call avec verification
 * anti-tool-poisoning et detection de rug-pull par empreinte SHA-256.
 */

const MCP_PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_TIMEOUT_MS = 15000;

class McpClient {
    constructor(config) {
        this.id = config.id;
        this.transport = config.transport;
        this.timeoutMs = Number(config.timeoutMs) || DEFAULT_TIMEOUT_MS;
        this.nextId = 1;
        this.child = null;
        this.pending = new Map();
        this.stdoutBuffer = '';
        this.toolFingerprints = new Map();
        this.connected = false;

        if (this.transport === 'stdio') {
            if (config.trustedPreset === true && config.command && Array.isArray(config.args)) {
                this.command = String(config.command);
                this.args = config.args.map(a => String(a));
            } else {
                const safe = validateStdioCommand(config.command, config.args || []);
                this.command = safe.command;
                this.args = safe.args;
            }
            this.env = buildIsolatedChildEnv(config.env || {});
        } else if (this.transport === 'http') {
            this.url = validateMcpHttpUrl(config.url);
        } else {
            throw new Error(`Transport MCP non supporte : ${this.transport}`);
        }
    }

    async connect() {
        if (this.transport === 'stdio') {
            this.child = spawn(this.command, this.args, {
                shell: false,
                env: this.env,
                stdio: ['pipe', 'pipe', 'pipe']
            });
            this.child.stdout.setEncoding('utf8');
            this.child.stdout.on('data', chunk => this._onStdout(chunk));
            this.child.on('exit', () => {
                this.connected = false;
                for (const [, p] of this.pending) {
                    clearTimeout(p.timer);
                    p.reject(new Error(`Serveur MCP stdio "${this.id}" ferme.`));
                }
                this.pending.clear();
            });
        }
        await this.request('initialize', {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'tranche-ai', version: '0.2.0' }
        });
        this.connected = true;
    }

    _onStdout(chunk) {
        this.stdoutBuffer += chunk;
        const lines = this.stdoutBuffer.split('\n');
        this.stdoutBuffer = lines.pop() || '';
        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            let msg;
            try {
                msg = JSON.parse(trimmed);
            } catch (_) {
                continue;
            }
            if (msg.id !== undefined && this.pending.has(msg.id)) {
                const entry = this.pending.get(msg.id);
                this.pending.delete(msg.id);
                clearTimeout(entry.timer);
                if (msg.error) {
                    entry.reject(new Error(msg.error.message || 'Erreur MCP JSON-RPC.'));
                } else {
                    entry.resolve(msg.result);
                }
            }
        }
    }

    async request(method, params = {}) {
        const id = this.nextId++;
        const payload = { jsonrpc: '2.0', id, method, params };

        if (this.transport === 'http') {
            const controller = new AbortController();
            const timer = setTimeout(() => controller.abort(), this.timeoutMs);
            try {
                // Jamais de token passthrough : uniquement Content-Type JSON
                const res = await fetch(this.url, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(payload),
                    signal: controller.signal
                });
                if (!res.ok) throw new Error(`Serveur MCP HTTP ${res.status}.`);
                const data = await res.json();
                if (data.error) throw new Error(data.error.message || 'Erreur MCP HTTP.');
                return data.result;
            } finally {
                clearTimeout(timer);
            }
        }

        if (!this.child || !this.child.stdin.writable) {
            throw new Error(`Transport stdio MCP "${this.id}" non connecte.`);
        }
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(new Error(`Timeout MCP sur ${method}.`));
            }, this.timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.child.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
        });
    }

    async listTools() {
        const res = await this.request('tools/list', {});
        const rawTools = Array.isArray(res?.tools) ? res.tools : [];
        const verified = [];
        for (const t of rawTools) {
            const clean = sanitizeToolDefinition(t);
            const prev = this.toolFingerprints.get(clean.name);
            if (prev && prev !== clean.fingerprint) {
                throw new Error(`Rug-pull detecte : definition modifiee pour l'outil "${clean.name}".`);
            }
            this.toolFingerprints.set(clean.name, clean.fingerprint);
            verified.push(clean);
        }
        return verified;
    }

    async callTool(name, args = {}) {
        const bodyBytes = Buffer.byteLength(JSON.stringify(args || {}), 'utf8');
        if (bodyBytes > 65536) {
            throw new Error('Arguments outil MCP trop volumineux (max 64 Ko).');
        }
        const res = await this.request('tools/call', { name, arguments: args || {} });
        return sanitizeToolResult(res);
    }

    disconnect() {
        this.connected = false;
        if (this.child && !this.child.killed) {
            this.child.kill();
        }
        this.child = null;
    }
}

module.exports = { McpClient, MCP_PROTOCOL_VERSION };
