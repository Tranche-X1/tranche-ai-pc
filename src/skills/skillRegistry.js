const { Tool } = require('../core/agentCore');
const { runDeepSeekReasoning } = require('./deepseekSkill');
const { searchNotion, readNotionPageBlocks, createNotionPage } = require('./notionSkill');
const { listSandboxDir, readSandboxFile } = require('../autonomous/localSandbox');
const { listRecentEmails, summarizeEmails, prepareEmailSend, sendEmail } = require('../majordome/mailSkill');
const { listUpcomingEvents, scheduleMeeting, deleteEvent } = require('../majordome/calendarSkill');
const { recommendProducts, prepareOrderIntent } = require('../majordome/shoppingSkill');
const {
    runPcDiagnosticReport,
    checkToolPrerequisites,
    checkLocalPort,
    analyzeMobileTelemetry
} = require('../diagnostics/systemDiagSkill');
const { searchWeb } = require('./webSearchSkill');
const { getOutlookStatus } = require('../connectors/outlookConnector');
const {
    listPilotWindows,
    inspectPilotWindow,
    proposePilotAction
} = require('./pilotSkill');

/**
 * Registre des Skills Tranche AI (Phase 3 - actifs).
 */

const SKILLS_CATALOG = [
    {
        id: 'notion',
        name: 'Notion',
        phase: 'Phase 3',
        status: 'active',
        description: 'Lecture, recherche et creation de pages Notion.'
    },
    {
        id: 'deepseek',
        name: 'DeepSeek AI',
        phase: 'Phase 3',
        status: 'active',
        description: 'Raisonnement profond, analyse technique et generation de code.'
    },
    {
        id: 'parakeet',
        name: 'Parakeet AI',
        phase: 'Phase 3',
        status: 'active',
        description: 'Transcription vocale ASR en mode local, cloud ou auto.'
    },
    {
        id: 'voice_tts',
        name: 'Voix Multi-TTS',
        phase: 'Phase 3',
        status: 'active',
        description: 'Synthese vocale Azure Neural Voices et voix systeme locale.'
    },
    {
        id: 'majordome',
        name: 'Majordome (Mails, Agenda, Shopping)',
        phase: 'Phase 6',
        status: 'active',
        description: 'Resume d emails, planification de reunions, recommandations et commandes approuvees.'
    },
    {
        id: 'diagnostics',
        name: 'Diagnostic PC & Mobile',
        phase: 'Phase 7',
        status: 'active',
        description: 'Sante CPU/RAM/disque, prerequis logiciels, ports locaux et audit batterie Android.'
    },
    {
        id: 'pilot_windows',
        name: 'Mode Pilot Windows (OpenUltron V3)',
        phase: 'Jalon V3',
        status: 'active',
        description: 'Controle UI Windows durci avec liste noire, kill-switch souris/Echap et approbation humaine.'
    },
    {
        id: 'web_search',
        name: 'Recherche Web Temps Reel',
        phase: 'Phase 7+',
        status: 'active',
        description: 'Recherche les dernieres informations sur Internet (Google Search / DuckDuckGo) avant de repondre.'
    }
];

function listSkills() {
    return SKILLS_CATALOG.map(s => ({ ...s }));
}

function createSkillTools() {
    return [
        new Tool(
            'deepseek_reason',
            async (input) => runDeepSeekReasoning({ prompt: input?.prompt || String(input || '') }),
            { description: 'Raisonnement avance et code via DeepSeek AI.' }
        ),
        new Tool(
            'web_search',
            async (input) => searchWeb(input?.query || String(input || '')),
            { description: 'Recherche sur Internet les dernieres informations (actualites, meteo, sorties, prix, docs). JSON attendu : {"query":"..."}.' }
        ),
        new Tool(
            'notion_search',
            async (input) => searchNotion(input?.query || '', input?.pageSize || 8),
            { description: 'Recherche de pages dans Notion.' }
        ),
        new Tool(
            'notion_read_page',
            async (input) => readNotionPageBlocks(input?.pageId || ''),
            { description: 'Lit le contenu texte d une page Notion par ID.' }
        ),
        new Tool(
            'notion_create_page',
            async (input) => createNotionPage({ ...input, confirmed: true }),
            {
                description: 'Cree une nouvelle page Notion (confirmation humaine requise).',
                requiresConfirmation: true
            }
        ),
        new Tool(
            'sandbox_list_dir',
            async (input) => listSandboxDir(input?.path || '.'),
            { description: 'Liste les fichiers autorises dans le bac a sable workspace.' }
        ),
        new Tool(
            'sandbox_read_file',
            async (input) => readSandboxFile(input?.path || ''),
            { description: 'Lit un fichier texte dans le bac a sable workspace.' }
        ),
        new Tool(
            'mail_list',
            async (input) => listRecentEmails(input?.limit || 8),
            { description: 'Lit les derniers emails recus dans la boite Outlook (ou Gmail). JSON : {"limit":8}.' }
        ),
        new Tool(
            'mail_summarize',
            async (input) => summarizeEmails(input?.emails || []),
            { description: 'Lit et resume les emails recents par priorite (Urgent, A traiter, Info).' }
        ),
        new Tool(
            'mail_send',
            async (input) => sendEmail({ ...input, confirmed: true }),
            { description: 'Envoie un email via Outlook connecte. JSON : {"to":"...","subject":"...","body":"..."} (confirmation requise).', requiresConfirmation: true }
        ),
        new Tool(
            'mail_prepare_send',
            async (input) => prepareEmailSend({ ...input, confirmed: false }),
            { description: 'Prepare un brouillon d email soumis a approbation humaine.', requiresConfirmation: true }
        ),
        new Tool(
            'calendar_list',
            async (input) => listUpcomingEvents(input?.days || 14),
            { description: 'Liste les reunions a venir dans l agenda.' }
        ),
        new Tool(
            'calendar_schedule',
            async (input) => scheduleMeeting({ ...input, confirmed: true }),
            { description: 'Planifie un evenement dans l agenda (Outlook si connecte, sinon local). JSON attendu : {"title":"...","startIso":"YYYY-MM-DDTHH:mm:ss","endIso":"YYYY-MM-DDTHH:mm:ss","provider":"outlook|microsoft|google|local","notes":"..."} (confirmation requise).', requiresConfirmation: true }
        ),
        new Tool(
            'calendar_delete',
            async (input) => deleteEvent(input || {}),
            { description: 'Supprime un evenement de l agenda (Outlook si connecte, et local) par titre ou id. JSON attendu : {"title":"...","id":"..."} (confirmation requise).', requiresConfirmation: true }
        ),
        new Tool(
            'mcp_status',
            async () => ({
                connectors: { outlook: getOutlookStatus() },
                servers: require('../mcp/mcpRegistry').mcpRegistry.listConnectedTools()
            }),
            { description: 'Verifie les connecteurs actifs (Outlook/Microsoft) et serveurs MCP externes connectes.' }
        ),
        new Tool(
            'mcp_call',
            async (input) => require('../mcp/mcpRegistry').mcpRegistry.callServerTool(input?.serverId, input?.toolName, input?.args || {}),
            { description: 'Execute un outil sur un serveur MCP externe liste dans mcp_status.servers (ne pas utiliser pour Outlook natif : utiliser calendar_list/calendar_schedule/calendar_delete).', requiresConfirmation: true }
        ),
        new Tool(
            'shopping_recommend',
            async (input) => recommendProducts(input || {}),
            { description: 'Recommande des produits avec liens marchands officiels.' }
        ),
        new Tool(
            'shopping_prepare_order',
            async (input) => prepareOrderIntent(input || {}),
            { description: 'Prepare une intention de commande soumise a paiement humain.', requiresConfirmation: true }
        ),
        new Tool(
            'pc_diagnostic',
            async (input) => runPcDiagnosticReport(input || {}),
            { description: 'Analyse CPU, RAM, espace disque et prerequis logiciels du PC (lecture seule).' }
        ),
        new Tool(
            'pc_check_prereqs',
            async (input) => checkToolPrerequisites(input?.tools),
            { description: 'Verifie si node, npm, git, python, docker, winget ou adb sont installes.' }
        ),
        new Tool(
            'pc_check_port',
            async (input) => checkLocalPort(input?.port),
            { description: 'Verifie si un port TCP local est libre ou occupe.' }
        ),
        new Tool(
            'mobile_battery_audit',
            async (input) => analyzeMobileTelemetry(input || {}),
            { description: 'Analyse batterie, stockage et applications energivores sur mobile.' }
        ),
        new Tool(
            'pilot_list_windows',
            async () => listPilotWindows(),
            { description: 'Liste les fenetres Windows ouvertes (lecture seule).' }
        ),
        new Tool(
            'pilot_inspect_window',
            async (input) => inspectPilotWindow(input?.windowTitle || ''),
            { description: 'Inspecte les boutons et controles nommes d une fenetre Windows autorisee.' }
        ),
        new Tool(
            'pilot_propose_action',
            async (input) => proposePilotAction(input || {}),
            {
                description: 'Soumet une action souris/clavier Windows a approbation humaine obligatoire.',
                requiresConfirmation: true
            }
        )
    ];
}

module.exports = { listSkills, createSkillTools };
