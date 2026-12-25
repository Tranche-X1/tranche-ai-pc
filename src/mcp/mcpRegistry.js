const { McpClient } = require('./mcpClient');
const { EXPOSED_TOOLS } = require('./mcpServer');
const { validateServerId, validateStdioCommand, validateMcpHttpUrl } = require('./mcpSecurity');
const { resolveClaudeCodeSpawnSpec, INSTALL_HINT } = require('../connectors/claudeCodeConnector');

/**
 * Registre MCP Tranche AI (Phase 2).
 * Gere les serveurs MCP externes (Client) et les capacites exposees (Server).
 */

const MAX_REGISTERED_SERVERS = 20;

class McpRegistry {
    constructor() {
        this.servers = new Map();
        this.clients = new Map();
    }

    registerServer(config) {
        if (this.servers.size >= MAX_REGISTERED_SERVERS) {
            throw new Error('Limite maximale de serveurs MCP atteinte.');
        }
        const id = validateServerId(config?.id);
        const transport = String(config?.transport || '').trim().toLowerCase();
        let normalized;

        if (transport === 'stdio') {
            if (process.env.ALLOW_DYNAMIC_STDIO_MCP !== 'true') {
                throw new Error('Enregistrement stdio MCP dynamique desactive (definir ALLOW_DYNAMIC_STDIO_MCP=true).');
            }
            const safe = validateStdioCommand(config.command, config.args || []);
            normalized = {
                id,
                transport: 'stdio',
                command: safe.command,
                args: safe.args,
                enabled: config.enabled !== false,
                status: 'registered',
                tools: []
            };
        } else if (transport === 'http') {
            const safeUrl = validateMcpHttpUrl(config.url);
            normalized = {
                id,
                transport: 'http',
                url: safeUrl,
                enabled: config.enabled !== false,
                status: 'registered',
                tools: []
            };
        } else {
            throw new Error('Transport MCP doit etre stdio ou http.');
        }

        this.servers.set(id, normalized);
        return this._publicServerView(normalized);
    }

    removeServer(id) {
        const cleanId = validateServerId(id);
        const client = this.clients.get(cleanId);
        if (client) {
            client.disconnect();
            this.clients.delete(cleanId);
        }
        return this.servers.delete(cleanId);
    }

    async connectServer(id) {
        const cleanId = validateServerId(id);
        const cfg = this.servers.get(cleanId);
        if (!cfg) throw new Error(`Serveur MCP introuvable : ${cleanId}`);
        const client = new McpClient(cfg);
        await client.connect();
        const tools = await client.listTools();
        this.clients.set(cleanId, client);
        cfg.status = 'connected';
        cfg.tools = tools.map(t => ({ name: t.name, description: t.description }));
        return this._publicServerView(cfg);
    }

    async connectClaudeCodePreset() {
        const spec = resolveClaudeCodeSpawnSpec();
        if (!spec) {
            throw new Error(`Claude Code CLI non installe sur ce PC. ${INSTALL_HINT}`);
        }
        this.removeServer('claude-code');
        const cfg = {
            id: 'claude-code',
            transport: 'stdio',
            command: spec.command,
            args: [...spec.baseArgs, 'mcp', 'serve'],
            trustedPreset: true,
            enabled: true,
            status: 'registered',
            tools: []
        };
        this.servers.set('claude-code', cfg);
        try {
            return await this.connectServer('claude-code');
        } catch (err) {
            this.removeServer('claude-code');
            throw err;
        }
    }

    getClaudeCodeStatus() {
        const spec = resolveClaudeCodeSpawnSpec();
        const srv = this.servers.get('claude-code');
        return {
            installed: Boolean(spec),
            binaryKind: spec ? spec.kind : '',
            connected: Boolean(srv && srv.status === 'connected'),
            toolCount: srv && Array.isArray(srv.tools) ? srv.tools.length : 0,
            tools: srv && Array.isArray(srv.tools) ? srv.tools.map(t => t.name) : [],
            installHint: spec ? '' : INSTALL_HINT
        };
    }

    _publicServerView(s) {
        return {
            id: s.id,
            transport: s.transport,
            enabled: s.enabled,
            status: s.status,
            toolCount: Array.isArray(s.tools) ? s.tools.length : 0
        };
    }

    listServers() {
        return Array.from(this.servers.values()).map(s => this._publicServerView(s));
    }

    listConnectedTools() {
        const out = [];
        for (const s of this.servers.values()) {
            out.push({
                id: s.id,
                transport: s.transport,
                status: s.status,
                tools: Array.isArray(s.tools) ? s.tools : []
            });
        }
        return out;
    }

    findConnectedTool(keywords = []) {
        const terms = (Array.isArray(keywords) ? keywords : [keywords])
            .map(k => String(k || '').toLowerCase().trim())
            .filter(Boolean);
        for (const [id, s] of this.servers.entries()) {
            if (s.status !== 'connected') continue;
            const client = this.clients.get(id);
            if (!client) continue;
            const tools = Array.isArray(s.tools) ? s.tools : [];
            for (const t of tools) {
                const hay = `${id} ${t.name || ''} ${t.description || ''}`.toLowerCase();
                if (terms.length === 0 || terms.some(term => hay.includes(term))) {
                    return { serverId: id, toolName: t.name, client };
                }
            }
        }
        return null;
    }

    async callServerTool(serverId, toolName, args = {}) {
        const cleanId = validateServerId(serverId);
        const client = this.clients.get(cleanId);
        if (!client) {
            throw new Error(`Serveur MCP non connecte : ${cleanId}`);
        }
        return client.callTool(toolName, args);
    }

    getCapabilities() {
        return {
            protocol: 'MCP 2024-11-05',
            clientReady: true,
            serverReady: true,
            serverEndpoint: '/mcp',
            exposedTools: EXPOSED_TOOLS.map(t => t.name),
            registeredServers: this.listServers()
        };
    }
}

module.exports = { McpRegistry, mcpRegistry: new McpRegistry() };
