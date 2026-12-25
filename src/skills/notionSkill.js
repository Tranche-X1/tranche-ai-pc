const { getEffectiveNotionKey } = require('../core/requestContext');
const { stripInvisibleUnicode, redactSecrets } = require('../core/promptGuard');

/**
 * Skill Notion officiel (API HTTPS stricte https://api.notion.com/v1).
 * Protege contre SSRF, path injection et indirect prompt injection.
 */

const NOTION_API_BASE = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const NOTION_ID_RE = /^[a-f0-9-]{32,36}$/i;
const TIMEOUT_MS = 12000;

function requireNotionKey() {
    const key = getEffectiveNotionKey();
    if (!key) {
        throw new Error('Cle NOTION_API_KEY manquante (.env ou en-tete session).');
    }
    return key;
}

async function notionFetch(endpointPath, method = 'GET', body = null) {
    if (!endpointPath.startsWith('/')) {
        throw new Error('Chemin Notion invalide.');
    }
    const key = requireNotionKey();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
        const res = await fetch(`${NOTION_API_BASE}${endpointPath}`, {
            method,
            headers: {
                Authorization: `Bearer ${key}`,
                'Notion-Version': NOTION_VERSION,
                'Content-Type': 'application/json'
            },
            body: body ? JSON.stringify(body) : undefined,
            signal: controller.signal
        });
        if (!res.ok) {
            throw new Error(`Erreur API Notion HTTP ${res.status}.`);
        }
        return await res.json();
    } finally {
        clearTimeout(timer);
    }
}

function extractTitle(item) {
    const props = item?.properties || {};
    for (const p of Object.values(props)) {
        if (p?.type === 'title' && Array.isArray(p.title)) {
            return p.title.map(t => t.plain_text || '').join('').trim();
        }
    }
    if (Array.isArray(item?.title)) {
        return item.title.map(t => t.plain_text || '').join('').trim();
    }
    return 'Sans titre';
}

async function searchNotion(query = '', pageSize = 8) {
    const cleanQuery = stripInvisibleUnicode(String(query || '')).trim().slice(0, 200);
    const capped = Math.max(1, Math.min(20, Number(pageSize) || 8));
    const data = await notionFetch('/search', 'POST', {
        query: cleanQuery,
        page_size: capped
    });
    const results = Array.isArray(data?.results) ? data.results : [];
    return results.map(item => ({
        id: String(item.id || ''),
        object: String(item.object || ''),
        title: redactSecrets(stripInvisibleUnicode(extractTitle(item))).slice(0, 200),
        lastEditedTime: String(item.last_edited_time || '')
    }));
}

async function readNotionPageBlocks(pageId) {
    const cleanId = String(pageId || '').trim();
    if (!NOTION_ID_RE.test(cleanId)) {
        throw new Error('Identifiant de page Notion invalide.');
    }
    const data = await notionFetch(`/blocks/${encodeURIComponent(cleanId)}/children?page_size=40`, 'GET');
    const blocks = Array.isArray(data?.results) ? data.results : [];
    const lines = [];
    for (const b of blocks) {
        const payload = b?.[b.type];
        const rich = Array.isArray(payload?.rich_text) ? payload.rich_text : [];
        const text = rich.map(r => r.plain_text || '').join('').trim();
        if (text) lines.push(text);
    }
    return redactSecrets(stripInvisibleUnicode(lines.join('\n'))).slice(0, 6000);
}

async function createNotionPage({ parentPageId, title, content = '', confirmed = false } = {}) {
    if (confirmed !== true) {
        throw new Error('Confirmation explicite (confirmed=true) requise pour creer une page Notion.');
    }
    const cleanParent = String(parentPageId || '').trim();
    if (!NOTION_ID_RE.test(cleanParent)) {
        throw new Error('Identifiant parent Notion invalide.');
    }
    const cleanTitle = stripInvisibleUnicode(String(title || '')).trim().slice(0, 200);
    if (!cleanTitle) throw new Error('Titre de page Notion vide.');
    const cleanContent = stripInvisibleUnicode(String(content || '')).trim().slice(0, 1800);

    const children = cleanContent
        ? [{
            object: 'block',
            type: 'paragraph',
            paragraph: {
                rich_text: [{ type: 'text', text: { content: cleanContent } }]
            }
        }]
        : [];

    const created = await notionFetch('/pages', 'POST', {
        parent: { page_id: cleanParent },
        properties: {
            title: { title: [{ text: { content: cleanTitle } }] }
        },
        children
    });

    return {
        id: String(created.id || ''),
        title: cleanTitle
    };
}

module.exports = {
    NOTION_ID_RE,
    searchNotion,
    readNotionPageBlocks,
    createNotionPage
};
