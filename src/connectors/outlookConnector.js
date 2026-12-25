const crypto = require('crypto');
const { getVaultSecret, getVaultPrefs, updateVault } = require('../core/keyVault');
const { sanitizeUserInput, stripInvisibleUnicode, redactSecrets } = require('../core/promptGuard');

/**
 * Connecteur natif Microsoft Outlook / Graph API (PC + Android APK).
 * - Authentification OAuth2 Device Code Flow (aucune redirection complexe requise)
 * - Rafraichissement automatique du jeton via refresh_token
 * - Stockage chiffre AES-256-GCM dans keyVault.js
 * - Liste blanche stricte d'hotes HTTPS (anti-SSRF)
 */

const ALLOWED_MS_HOSTS = new Set([
    'login.microsoftonline.com',
    'graph.microsoft.com'
]);

const MS_SCOPES = 'offline_access User.Read Calendars.ReadWrite Mail.Read Mail.Send';
const CLIENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_MICROSOFT_CLIENT_ID = '6bd560b8-2c7b-40bd-9419-873a06e2eb51';
const PKCE_REDIRECT_URI = 'http://127.0.0.1:3020/api/connectors/outlook/callback';
const pkceStates = new Map();

function base64Url(buf) {
    return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function startOutlookPkceLogin(explicitClientId = '') {
    const clientId = getEffectiveClientId(explicitClientId);
    if (!clientId) {
        throw new Error('Client ID Microsoft manquant.');
    }
    if (explicitClientId) updateVault({ secrets: { msClientId: clientId } });

    const now = Date.now();
    for (const [k, v] of pkceStates.entries()) {
        if (v.expiresAt <= now) pkceStates.delete(k);
    }

    const state = base64Url(crypto.randomBytes(24));
    const codeVerifier = base64Url(crypto.randomBytes(32));
    const codeChallenge = base64Url(crypto.createHash('sha256').update(codeVerifier).digest());

    pkceStates.set(state, {
        clientId,
        codeVerifier,
        expiresAt: now + 10 * 60 * 1000
    });

    const params = new URLSearchParams({
        client_id: clientId,
        response_type: 'code',
        redirect_uri: PKCE_REDIRECT_URI,
        response_mode: 'query',
        scope: MS_SCOPES,
        state,
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
        prompt: 'select_account'
    });
    return {
        authUrl: `https://login.microsoftonline.com/common/oauth2/v2.0/authorize?${params.toString()}`
    };
}

async function completeOutlookPkceCallback({ code, state } = {}) {
    const cleanState = String(state || '').trim();
    const cleanCode = String(code || '').trim();
    const entry = pkceStates.get(cleanState);
    if (!entry || entry.expiresAt <= Date.now()) {
        pkceStates.delete(cleanState);
        throw new Error('Session OAuth expiree ou invalide.');
    }
    pkceStates.delete(cleanState);
    if (!cleanCode) throw new Error('Code OAuth manquant.');

    const body = new URLSearchParams({
        client_id: entry.clientId,
        scope: MS_SCOPES,
        code: cleanCode,
        redirect_uri: PKCE_REDIRECT_URI,
        grant_type: 'authorization_code',
        code_verifier: entry.codeVerifier
    }).toString();

    const { ok, data } = await msFetchJson(
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body
        }
    );

    if (!ok || !data.access_token) {
        const msg = data.error_description || data.error || 'Echec echange jeton Microsoft.';
        throw new Error(String(msg).slice(0, 180));
    }

    const expiresAt = Date.now() + (Number(data.expires_in || 3600) * 1000);
    updateVault({
        secrets: {
            msAccessToken: String(data.access_token),
            ...(data.refresh_token ? { msRefreshToken: String(data.refresh_token) } : {})
        },
        prefs: { msTokenExpiresAt: String(expiresAt) }
    });

    const email = await fetchAndStoreMicrosoftProfile(data.access_token);
    return { connected: true, email };
}

function assertAllowedMsUrl(rawUrl) {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || !ALLOWED_MS_HOSTS.has(parsed.hostname)) {
        throw new Error(`Hote Microsoft non autorise: ${parsed.hostname}`);
    }
    return parsed.toString();
}

function getEffectiveClientId(explicitClientId = '') {
    const candidate = String(explicitClientId || '').trim();
    if (candidate) {
        if (!CLIENT_ID_RE.test(candidate)) {
            throw new Error('Client ID Microsoft invalide (format UUID attendu).');
        }
        return candidate;
    }
    const stored = String(getVaultSecret('msClientId') || process.env.MICROSOFT_CLIENT_ID || DEFAULT_MICROSOFT_CLIENT_ID).trim();
    return CLIENT_ID_RE.test(stored) ? stored : '';
}

function isOutlookConnected() {
    return Boolean(getVaultSecret('msAccessToken') || getVaultSecret('msRefreshToken'));
}

function getOutlookStatus() {
    const prefs = getVaultPrefs();
    const clientId = getEffectiveClientId();
    return {
        configured: Boolean(clientId),
        connected: isOutlookConnected(),
        email: String(prefs.msUserEmail || '').trim(),
        expiresAt: Number(prefs.msTokenExpiresAt || 0)
    };
}

function disconnectOutlook() {
    updateVault({
        secrets: {
            msAccessToken: '__CLEAR__',
            msRefreshToken: '__CLEAR__'
        },
        prefs: {
            msTokenExpiresAt: '',
            msUserEmail: ''
        }
    });
    return getOutlookStatus();
}

async function msFetchJson(rawUrl, options = {}, timeoutMs = 12000) {
    const url = assertAllowedMsUrl(rawUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const res = await fetch(url, {
            ...options,
            redirect: 'manual',
            signal: controller.signal
        });
        const text = await res.text();
        let data = {};
        if (text) {
            try {
                data = JSON.parse(text);
            } catch (_) {
                data = { raw: text.slice(0, 300) };
            }
        }
        return { ok: res.ok, status: res.status, data };
    } finally {
        clearTimeout(timer);
    }
}

async function startOutlookDeviceLogin(explicitClientId = '') {
    const clientId = getEffectiveClientId(explicitClientId);
    if (!clientId) {
        throw new Error('Renseignez d abord votre Client ID Azure (App Microsoft) dans Connecteurs > Outlook.');
    }
    updateVault({ secrets: { msClientId: clientId } });

    const body = new URLSearchParams({
        client_id: clientId,
        scope: MS_SCOPES
    }).toString();

    const { ok, status, data } = await msFetchJson(
        'https://login.microsoftonline.com/common/oauth2/v2.0/devicecode',
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body
        }
    );

    if (!ok || !data.device_code || !data.user_code) {
        const msg = data.error_description || data.error || `HTTP ${status}`;
        throw new Error(`Echec initialisation connexion Microsoft : ${String(msg).slice(0, 180)}`);
    }

    return {
        deviceCode: String(data.device_code),
        userCode: String(data.user_code),
        verificationUri: String(data.verification_uri || 'https://microsoft.com/devicelogin'),
        expiresIn: Number(data.expires_in || 900),
        interval: Number(data.interval || 5),
        message: String(data.message || '')
    };
}

async function fetchAndStoreMicrosoftProfile(accessToken) {
    const { ok, data } = await msFetchJson('https://graph.microsoft.com/v1.0/me?$select=mail,userPrincipalName,displayName', {
        method: 'GET',
        headers: { Authorization: `Bearer ${accessToken}` }
    });
    if (!ok) return '';
    const email = String(data.mail || data.userPrincipalName || '').trim().slice(0, 160);
    if (email) {
        updateVault({ prefs: { msUserEmail: email } });
    }
    return email;
}

async function pollOutlookDeviceLogin(deviceCode, explicitClientId = '') {
    const clientId = getEffectiveClientId(explicitClientId);
    if (!clientId) throw new Error('Client ID Microsoft manquant.');
    const cleanCode = String(deviceCode || '').trim();
    if (!cleanCode) throw new Error('Code appareil manquant.');

    const body = new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        client_id: clientId,
        device_code: cleanCode
    }).toString();

    const { ok, data } = await msFetchJson(
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body
        }
    );

    if (!ok) {
        if (data.error === 'authorization_pending' || data.error === 'slow_down') {
            return { pending: true, connected: false };
        }
        if (data.error === 'expired_token') {
            throw new Error('Code expire. Relancez la connexion Outlook.');
        }
        throw new Error(data.error_description || data.error || 'Connexion Microsoft refusee.');
    }

    const expiresAt = Date.now() + (Number(data.expires_in || 3600) * 1000);
    updateVault({
        secrets: {
            msAccessToken: String(data.access_token || ''),
            ...(data.refresh_token ? { msRefreshToken: String(data.refresh_token) } : {})
        },
        prefs: {
            msTokenExpiresAt: String(expiresAt)
        }
    });

    const email = await fetchAndStoreMicrosoftProfile(data.access_token);
    return { pending: false, connected: true, email };
}

async function getValidAccessToken() {
    const access = getVaultSecret('msAccessToken');
    const refresh = getVaultSecret('msRefreshToken');
    const prefs = getVaultPrefs();
    const expiresAt = Number(prefs.msTokenExpiresAt || 0);

    if (access && expiresAt > Date.now() + 60000) {
        return access;
    }
    if (!refresh) {
        if (access) return access;
        throw new Error('Compte Microsoft Outlook non connecte.');
    }

    const clientId = getEffectiveClientId();
    if (!clientId) throw new Error('Client ID Microsoft manquant.');

    const body = new URLSearchParams({
        grant_type: 'refresh_token',
        client_id: clientId,
        refresh_token: refresh,
        scope: MS_SCOPES
    }).toString();

    const { ok, data } = await msFetchJson(
        'https://login.microsoftonline.com/common/oauth2/v2.0/token',
        {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body
        }
    );

    if (!ok || !data.access_token) {
        throw new Error('Session Outlook expiree. Reconnectez Microsoft Outlook dans les parametres.');
    }

    const newExpiresAt = Date.now() + (Number(data.expires_in || 3600) * 1000);
    updateVault({
        secrets: {
            msAccessToken: String(data.access_token),
            ...(data.refresh_token ? { msRefreshToken: String(data.refresh_token) } : {})
        },
        prefs: { msTokenExpiresAt: String(newExpiresAt) }
    });
    return String(data.access_token);
}

function getLocalTimeZone() {
    try {
        return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Europe/Paris';
    } catch (_) {
        return 'Europe/Paris';
    }
}

async function createOutlookEvent({ title, startIso, endIso, notes = '', attendees = [] }) {
    const token = await getValidAccessToken();
    const tz = getLocalTimeZone();
    const cleanTitle = sanitizeUserInput(title, 140);
    const cleanNotes = redactSecrets(sanitizeUserInput(notes, 1000));

    const payload = {
        subject: cleanTitle,
        start: { dateTime: new Date(startIso).toISOString(), timeZone: 'UTC' },
        end: { dateTime: new Date(endIso).toISOString(), timeZone: 'UTC' },
        isReminderOn: true,
        reminderMinutesBeforeStart: 15
    };
    if (cleanNotes) {
        payload.body = { contentType: 'Text', content: cleanNotes };
    }
    if (Array.isArray(attendees) && attendees.length > 0) {
        payload.attendees = attendees.slice(0, 20).map(email => ({
            emailAddress: { address: email },
            type: 'required'
        }));
    }

    const { ok, status, data } = await msFetchJson(
        'https://graph.microsoft.com/v1.0/me/events',
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json',
                Prefer: `outlook.timezone="${tz}"`
            },
            body: JSON.stringify(payload)
        }
    );

    if (!ok) {
        const msg = data?.error?.message || `HTTP ${status}`;
        throw new Error(`Erreur Microsoft Outlook : ${String(msg).slice(0, 180)}`);
    }

    return {
        outlookEventId: String(data.id || ''),
        webLink: String(data.webLink || ''),
        subject: String(data.subject || cleanTitle),
        start: data.start,
        end: data.end
    };
}

async function listOutlookEvents(days = 14) {
    const token = await getValidAccessToken();
    const start = new Date();
    const end = new Date(Date.now() + Math.max(1, Math.min(60, Number(days) || 14)) * 86400000);
    const url = `https://graph.microsoft.com/v1.0/me/calendarView?startDateTime=${encodeURIComponent(start.toISOString())}&endDateTime=${encodeURIComponent(end.toISOString())}&$top=20&$orderby=start/dateTime`;
    const { ok, status, data } = await msFetchJson(url, {
        method: 'GET',
        headers: {
            Authorization: `Bearer ${token}`,
            Prefer: `outlook.timezone="${getLocalTimeZone()}"`
        }
    });
    if (!ok) {
        throw new Error(`Erreur lecture agenda Outlook : HTTP ${status}`);
    }
    const items = Array.isArray(data.value) ? data.value : [];
    return items.map(ev => ({
        id: String(ev.id || '').slice(0, 512),
        title: redactSecrets(stripInvisibleUnicode(String(ev.subject || 'Sans titre'))).slice(0, 140),
        startIso: stripInvisibleUnicode(String(ev.start?.dateTime || '')).slice(0, 40),
        endIso: stripInvisibleUnicode(String(ev.end?.dateTime || '')).slice(0, 40),
        source: 'outlook'
    }));
}

function normSearchText(s) {
    return String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function levenshtein(a, b) {
    const m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const dp = Array.from({ length: n + 1 }, (_, j) => j);
    for (let i = 1; i <= m; i++) {
        let prev = i - 1;
        dp[0] = i;
        for (let j = 1; j <= n; j++) {
            const tmp = dp[j];
            dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
            prev = tmp;
        }
    }
    return dp[n];
}

function findBestEventMatch(events, query) {
    const qNorm = normSearchText(query);
    if (!qNorm) return null;
    const qWords = qNorm.split(' ').filter(w => w.length >= 2);
    let best = null;
    let bestScore = 0;

    for (const ev of events) {
        const tNorm = normSearchText(ev.title);
        if (tNorm.includes(qNorm)) return ev;
        const tWords = tNorm.split(' ').filter(Boolean);
        let hits = 0;
        for (const qw of qWords) {
            const maxDist = qw.length >= 6 ? 2 : (qw.length >= 4 ? 1 : 0);
            const matched = tWords.some(tw => tw.includes(qw) || qw.includes(tw) || (maxDist > 0 && levenshtein(qw, tw) <= maxDist));
            if (matched) hits += 1;
        }
        const score = qWords.length > 0 ? hits / qWords.length : 0;
        if (score >= 0.6 && score > bestScore) {
            bestScore = score;
            best = ev;
        }
    }
    return best;
}

async function deleteOutlookEvent({ eventId = '', title = '' } = {}) {
    const token = await getValidAccessToken();
    let targetId = String(eventId || '').trim();
    let deletedTitle = sanitizeUserInput(title, 140);

    if (!targetId || targetId.startsWith('evt_')) {
        if (!deletedTitle) {
            throw new Error('Identifiant ou titre de l evenement Outlook requis.');
        }
        const events = await listOutlookEvents(30);
        const found = findBestEventMatch(events, deletedTitle);
        if (!found || !found.id) {
            throw new Error(`Aucun evenement Outlook trouve pour "${deletedTitle}".`);
        }
        targetId = found.id;
        deletedTitle = found.title;
    }

    const url = `https://graph.microsoft.com/v1.0/me/events/${encodeURIComponent(targetId)}`;
    const res = await fetch(assertAllowedMsUrl(url), {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'manual'
    });
    if (!res.ok && res.status !== 204) {
        let reason = `HTTP ${res.status}`;
        try {
            const txt = await res.text();
            const parsed = txt ? JSON.parse(txt) : null;
            if (parsed?.error?.message) reason = String(parsed.error.message).slice(0, 160);
        } catch (_) { /* ignore */ }
        throw new Error(`Erreur suppression Outlook : ${reason}`);
    }
    return { deleted: true, outlookEventId: targetId, title: deletedTitle };
}

async function listOutlookEmails(limit = 10) {
    const token = await getValidAccessToken();
    const capped = Math.max(1, Math.min(20, Number(limit) || 10));
    const url = `https://graph.microsoft.com/v1.0/me/mailFolders/inbox/messages?$top=${capped}&$select=id,subject,from,receivedDateTime,bodyPreview,isRead&$orderby=receivedDateTime desc`;
    const { ok, status, data } = await msFetchJson(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` }
    });
    if (!ok) {
        throw new Error(`Erreur lecture emails Outlook : HTTP ${status}`);
    }
    const items = Array.isArray(data.value) ? data.value : [];
    return items.map(m => {
        const fromName = String(m.from?.emailAddress?.name || '').trim();
        const fromAddr = String(m.from?.emailAddress?.address || '').trim();
        const fromLabel = fromName && fromAddr ? `${fromName} <${fromAddr}>` : (fromAddr || fromName || 'Inconnu');
        return {
            id: String(m.id || '').slice(0, 512),
            from: redactSecrets(stripInvisibleUnicode(fromLabel)).slice(0, 120),
            subject: redactSecrets(stripInvisibleUnicode(String(m.subject || '(Sans objet)'))).slice(0, 180),
            date: stripInvisibleUnicode(String(m.receivedDateTime || '')).slice(0, 40),
            isRead: Boolean(m.isRead),
            snippet: redactSecrets(stripInvisibleUnicode(String(m.bodyPreview || ''))).slice(0, 320),
            source: 'outlook'
        };
    });
}

async function sendOutlookEmail({ to, subject, body }) {
    const token = await getValidAccessToken();
    const payload = {
        message: {
            subject: String(subject || '').slice(0, 180),
            body: {
                contentType: 'Text',
                content: String(body || '').slice(0, 4000)
            },
            toRecipients: [{ emailAddress: { address: String(to || '').trim() } }]
        },
        saveToSentItems: true
    };
    const { ok, status, data } = await msFetchJson(
        'https://graph.microsoft.com/v1.0/me/sendMail',
        {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${token}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(payload)
        }
    );
    if (!ok && status !== 202) {
        const msg = data?.error?.message || `HTTP ${status}`;
        throw new Error(`Erreur envoi email Outlook : ${String(msg).slice(0, 180)}`);
    }
    return { sent: true, to, subject, provider: 'outlook' };
}

module.exports = {
    getOutlookStatus,
    isOutlookConnected,
    disconnectOutlook,
    startOutlookPkceLogin,
    completeOutlookPkceCallback,
    startOutlookDeviceLogin,
    pollOutlookDeviceLogin,
    createOutlookEvent,
    listOutlookEvents,
    deleteOutlookEvent,
    listOutlookEmails,
    sendOutlookEmail
};
