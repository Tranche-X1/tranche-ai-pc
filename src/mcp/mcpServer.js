const readline = require('readline');
const {
    ALLOWED_MEMORY_FILES,
    readMemoryFile,
    appendMemoryEntry
} = require('../core/memoryManager');
const { chatMessages } = require('../core/llmClient');
const { listSkills } = require('../skills/skillRegistry');
const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');

/**
 * Serveur MCP natif Tranche AI (JSON-RPC 2.0).
 * Utilisable en mode HTTP via POST /mcp ou en mode stdio :
 *   node src/mcp/mcpServer.js
 */

const MCP_SERVER_INFO = {
    name: 'tranche-ai-mcp',
    version: '0.2.0',
    protocolVersion: '2024-11-05'
};

const EXPOSED_TOOLS = [
    {
        name: 'tranche_memory_read',
        description: 'Lit un fichier memoire autorise de Tranche AI (SOUL.md, MEMORY.md ou SKILLS.md).',
        inputSchema: {
            type: 'object',
            properties: {
                file: { type: 'string', enum: ['SOUL.md', 'MEMORY.md', 'SKILLS.md'] }
            },
            required: ['file']
        }
    },
    {
        name: 'tranche_memory_append',
        description: 'Ajoute une note validee dans MEMORY.md ou SKILLS.md. Requiert confirmed=true.',
        inputSchema: {
            type: 'object',
            properties: {
                file: { type: 'string', enum: ['MEMORY.md', 'SKILLS.md'] },
                note: { type: 'string', maxLength: 600 },
                confirmed: { type: 'boolean' }
            },
            required: ['file', 'note', 'confirmed']
        }
    },
    {
        name: 'tranche_list_skills',
        description: 'Liste les skills disponibles et planifies dans Tranche AI.',
        inputSchema: {
            type: 'object',
            properties: {}
        }
    },
    {
        name: 'tranche_chat',
        description: 'Envoie une question au routeur LLM hybride de Tranche AI.',
        inputSchema: {
            type: 'object',
            properties: {
                message: { type: 'string', maxLength: 4000 },
                taskMode: { type: 'string', enum: ['auto', 'fast', 'reasoning', 'local'] }
            },
            required: ['message']
        }
    }
];

function jsonRpcError(id, code, message) {
    return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code, message: String(message || 'Erreur MCP.') }
    };
}

function jsonRpcResult(id, result) {
    return {
        jsonrpc: '2.0',
        id: id ?? null,
        result
    };
}

async function executeExposedTool(name, args = {}) {
    if (name === 'tranche_memory_read') {
        const file = String(args.file || '').trim();
        if (!ALLOWED_MEMORY_FILES.has(file)) {
            throw new Error('Fichier memoire non autorise.');
        }
        const content = redactSecrets(readMemoryFile(file));
        return { content: [{ type: 'text', text: content }] };
    }

    if (name === 'tranche_memory_append') {
        if (args.confirmed !== true) {
            throw new Error('Confirmation explicite (confirmed=true) requise pour modifier la memoire.');
        }
        const file = String(args.file || '').trim();
        const note = String(args.note || '');
        appendMemoryEntry(file, note);
        return { content: [{ type: 'text', text: `Note ajoutee dans ${file}.` }] };
    }

    if (name === 'tranche_list_skills') {
        return { content: [{ type: 'text', text: JSON.stringify(listSkills(), null, 2) }] };
    }

    if (name === 'tranche_chat') {
        const cleanMsg = sanitizeUserInput(args.message, 4000);
        if (!cleanMsg) throw new Error('Message vide.');
        const taskMode = ['auto', 'fast', 'reasoning', 'local'].includes(args.taskMode)
            ? args.taskMode
            : 'auto';
        const reply = await chatMessages({
            messages: [{ role: 'user', content: cleanMsg }],
            taskMode
        });
        return { content: [{ type: 'text', text: redactSecrets(reply) }] };
    }

    throw new Error(`Outil MCP inconnu : ${name}`);
}

async function handleMcpJsonRpc(payload) {
    if (!payload || typeof payload !== 'object' || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
        return jsonRpcError(payload?.id ?? null, -32600, 'Requete JSON-RPC 2.0 invalide.');
    }

    const { id, method, params = {} } = payload;

    if (method === 'initialize') {
        return jsonRpcResult(id, {
            protocolVersion: MCP_SERVER_INFO.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: MCP_SERVER_INFO.name, version: MCP_SERVER_INFO.version }
        });
    }

    if (method === 'ping') {
        return jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
        return jsonRpcResult(id, { tools: EXPOSED_TOOLS });
    }

    if (method === 'tools/call') {
        const toolName = String(params?.name || '').trim();
        const toolArgs = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
        try {
            const result = await executeExposedTool(toolName, toolArgs);
            return jsonRpcResult(id, result);
        } catch (err) {
            return jsonRpcError(id, -32602, err.message);
        }
    }

    return jsonRpcError(id, -32601, `Methode MCP non supportee : ${method}`);
}

function startStdioMcpServer() {
    const rl = readline.createInterface({ input: process.stdin, terminal: false });
    rl.on('line', async (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let msg;
        try {
            msg = JSON.parse(trimmed);
        } catch (_) {
            process.stdout.write(`${JSON.stringify(jsonRpcError(null, -32700, 'JSON invalide.'))}\n`);
            return;
        }
        const response = await handleMcpJsonRpc(msg);
        if (msg.id !== undefined) {
            process.stdout.write(`${JSON.stringify(response)}\n`);
        }
    });
}

if (require.main === module) {
    startStdioMcpServer();
}

module.exports = {
    MCP_SERVER_INFO,
    EXPOSED_TOOLS,
    handleMcpJsonRpc,
    startStdioMcpServer
};
