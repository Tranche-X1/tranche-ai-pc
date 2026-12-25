const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');
const { chatMessages } = require('../core/llmClient');
const { createApprovalRequest } = require('../autonomous/approvalQueue');

/**
 * Skill Majordome Shopping & Recommandations (Phase 6).
 * Compare et recommande des produits via liens marchands officiels HTTPS.
 * Verrou absolu : aucun paiement automatique, approbation humaine obligatoire.
 */

const ALLOWED_MERCHANT_HOSTS = new Set([
    'www.amazon.fr',
    'www.amazon.com',
    'www.fnac.com',
    'www.ldlc.com',
    'www.boulanger.com'
]);

function validateMerchantUrl(rawUrl) {
    let parsed;
    try {
        parsed = new URL(String(rawUrl || '').trim());
    } catch (_) {
        throw new Error('URL marchande invalide.');
    }
    if (parsed.protocol !== 'https:') {
        throw new Error('HTTPS obligatoire pour toute URL marchande.');
    }
    const host = parsed.hostname.toLowerCase();
    if (!ALLOWED_MERCHANT_HOSTS.has(host)) {
        throw new Error(`Marchand non autorise : ${host}`);
    }
    return parsed.toString();
}

function buildOfficialSearchLinks(query) {
    const clean = sanitizeUserInput(query, 140);
    if (!clean) throw new Error('Recherche produit vide.');
    const q = encodeURIComponent(clean);
    return [
        { merchant: 'Amazon.fr', url: `https://www.amazon.fr/s?k=${q}` },
        { merchant: 'Fnac', url: `https://www.fnac.com/SearchResult/ResultList.aspx?Search=${q}` },
        { merchant: 'LDLC', url: `https://www.ldlc.com/recherche/${q}/` }
    ];
}

async function recommendProducts({ query, maxBudgetEur = null, preferences = '' } = {}) {
    const cleanQuery = sanitizeUserInput(query, 200);
    if (!cleanQuery) throw new Error('Besoin produit vide.');
    const budget = maxBudgetEur !== null && Number.isFinite(Number(maxBudgetEur)) && Number(maxBudgetEur) > 0
        ? `${Math.round(Number(maxBudgetEur))} EUR`
        : 'non precise';
    const cleanPref = sanitizeUserInput(preferences, 300);
    const links = buildOfficialSearchLinks(cleanQuery);

    const advice = await chatMessages({
        system: 'Tu es le conseiller shopping de Tranche AI. Donne 3 recommandations claires (meilleur rapport qualite/prix, haut de gamme, option budget) avec les criteres a verifier. Ne valide jamais de paiement.',
        messages: [{
            role: 'user',
            content: `Produit recherche : ${cleanQuery}\nBudget max : ${budget}\nPreferences : ${cleanPref || 'aucune'}`
        }],
        taskMode: 'auto',
        maxTokens: 900
    });

    return {
        query: cleanQuery,
        advice: redactSecrets(advice),
        searchLinks: links
    };
}

function prepareOrderIntent({ itemTitle, priceEur, merchantUrl, quantity = 1 } = {}) {
    const cleanTitle = sanitizeUserInput(itemTitle, 160);
    if (!cleanTitle) throw new Error('Nom du produit requis.');
    const price = Number(priceEur);
    if (!Number.isFinite(price) || price <= 0 || price > 25000) {
        throw new Error('Prix invalide (doit etre compris entre 0 et 25000 EUR).');
    }
    const qty = Math.max(1, Math.min(10, Math.floor(Number(quantity) || 1)));
    const safeUrl = validateMerchantUrl(merchantUrl);
    const totalEur = Math.round(price * qty * 100) / 100;

    // Verrou absolu : toute intention de commande passe toujours par approbation humaine
    const approval = createApprovalRequest({
        action: `shopping_order:${cleanTitle}`,
        reason: `Valider la commande de ${qty}x "${cleanTitle}" (${totalEur} EUR) ? Paiement manuel final sur le site marchand.`
    });

    return {
        status: 'awaiting_human_payment_approval',
        approvalId: approval.id,
        order: {
            itemTitle: cleanTitle,
            quantity: qty,
            totalEur,
            merchantUrl: safeUrl
        }
    };
}

module.exports = {
    ALLOWED_MERCHANT_HOSTS,
    validateMerchantUrl,
    buildOfficialSearchLinks,
    recommendProducts,
    prepareOrderIntent
};
