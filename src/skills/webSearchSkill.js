const { getEffectiveGeminiKey, getEffectiveGeminiModel } = require('../core/requestContext');
const { stripInvisibleUnicode, redactSecrets, sanitizeUserInput } = require('../core/promptGuard');

/**
 * Skill Recherche Web Temps Reel (Tranche AI).
 * - Priorite 1 : Google Search Grounding via Gemini API (si cle Gemini disponible).
 * - Priorite 2 : DuckDuckGo HTML/Lite via HTTPS avec hote strictement autorise (anti-SSRF).
 * - Toute donnee web retournee est nettoyee (anti-injection Unicode & secrets).
 */

const ALLOWED_SEARCH_HOSTS = new Set([
    'generativelanguage.googleapis.com',
    'html.duckduckgo.com',
    'api.duckduckgo.com'
]);

function assertAllowedUrl(rawUrl) {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_SEARCH_HOSTS.has(parsed.hostname)) {
        throw new Error(`Hote de recherche web non autorise: ${parsed.hostname}`);
    }
    return parsed.toString();
}

function cleanSnippet(text, maxLen = 1200) {
    return redactSecrets(stripInvisibleUnicode(String(text || '')))
        .replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, maxLen);
}

async function searchWithGeminiGrounding(query, timeoutMs = 12000) {
    const apiKey = getEffectiveGeminiKey();
    if (!apiKey) return null;

    const model = getEffectiveGeminiModel() || 'gemini-2.5-flash';
    const url = assertAllowedUrl(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`
    );

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-goog-api-key': apiKey
            },
            body: JSON.stringify({
                contents: [{
                    role: 'user',
                    parts: [{
                        text: `Recherche sur le web les informations les plus recentes et factuelles pour : "${query}". Reponds de facon concise avec dates et faits verifies.`
                    }]
                }],
                tools: [{ google_search: {} }],
                generationConfig: {
                    temperature: 0.2,
                    maxOutputTokens: 1024
                }
            }),
            signal: controller.signal
        });
        if (!res.ok) return null;
        const data = await res.json();
        const cand = data?.candidates?.[0];
        const summary = (cand?.content?.parts || [])
            .map(p => p?.text || '')
            .join('\n')
            .trim();
        if (!summary) return null;

        const chunks = cand?.groundingMetadata?.groundingChunks || [];
        const sources = [];
        for (const ch of chunks.slice(0, 5)) {
            const uri = ch?.web?.uri;
            const title = ch?.web?.title;
            if (uri && /^https?:\/\//i.test(uri)) {
                sources.push({
                    title: cleanSnippet(title || uri, 120),
                    url: String(uri).slice(0, 300)
                });
            }
        }
        return {
            engine: 'google-search-grounding',
            query,
            summary: cleanSnippet(summary, 2800),
            sources
        };
    } catch (_) {
        return null;
    } finally {
        clearTimeout(timer);
    }
}

async function searchWithDuckDuckGo(query, timeoutMs = 10000) {
    const url = assertAllowedUrl(
        `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            method: 'GET',
            headers: {
                'User-Agent': 'TrancheAI/1.0 (Local Assistant)',
                'Accept': 'text/html'
            },
            redirect: 'manual',
            signal: controller.signal
        });
        if (!res.ok) {
            throw new Error(`DuckDuckGo HTTP ${res.status}`);
        }
        const html = await res.text();
        const results = [];
        const linkRe = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
        const snippetRe = /<a[^>]+class="result__snippet"[^>]*>([\s\S]*?)<\/a>/gi;

        const links = [];
        let m;
        while ((m = linkRe.exec(html)) !== null && links.length < 6) {
            links.push({ url: m[1], title: cleanSnippet(m[2], 140) });
        }
        const snippets = [];
        while ((m = snippetRe.exec(html)) !== null && snippets.length < 6) {
            snippets.push(cleanSnippet(m[1], 320));
        }

        for (let i = 0; i < links.length; i++) {
            const rawHref = stripInvisibleUnicode(String(links[i].url || '')).trim();
            const safeHref = /^https?:\/\//i.test(rawHref) ? rawHref.slice(0, 300) : '';
            results.push({
                title: links[i].title,
                url: safeHref,
                snippet: snippets[i] || ''
            });
        }
        return {
            engine: 'duckduckgo-html',
            query,
            results
        };
    } finally {
        clearTimeout(timer);
    }
}

async function searchWeb(rawQuery) {
    const query = sanitizeUserInput(rawQuery, 300);
    if (!query) {
        throw new Error('Requete de recherche web vide.');
    }

    const googleRes = await searchWithGeminiGrounding(query);
    if (googleRes) return googleRes;

    return searchWithDuckDuckGo(query);
}

module.exports = {
    searchWeb
};
