const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');
const { validateEmailAddress } = require('./mailSkill');
const { createApprovalRequest } = require('../autonomous/approvalQueue');
const {
    isOutlookConnected,
    createOutlookEvent,
    listOutlookEvents,
    deleteOutlookEvent
} = require('../connectors/outlookConnector');

/**
 * Skill Agenda et Planification de Reunions (Phase 6 - Majordome).
 * Stockage local atomique (DATA_DIR/calendar.json), borne a 200 evenements.
 * Toute invitation avec participants externes requiert une approbation humaine.
 */

const MAX_EVENTS = 200;
const EVENT_ID_RE = /^evt_[a-f0-9]{16}$/;
let eventsCache = null;

function calendarPath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    return path.join(dir, 'calendar.json');
}

function loadEvents() {
    if (eventsCache) return eventsCache;
    try {
        const raw = fs.readFileSync(calendarPath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            eventsCache = parsed;
            return eventsCache;
        }
    } catch (_) { /* premier demarrage */ }
    eventsCache = [];
    return eventsCache;
}

function saveEvents() {
    if (!eventsCache) return;
    try {
        const file = calendarPath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(eventsCache, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (_) { /* ignore si disque lecture seule */ }
}

function parseIsoDate(raw, label) {
    const d = new Date(String(raw || ''));
    if (Number.isNaN(d.getTime())) {
        throw new Error(`Date ${label} invalide (format ISO 8601 requis).`);
    }
    return d;
}

async function listUpcomingEvents(days = 14) {
    const windowDays = Math.max(1, Math.min(90, Number(days) || 14));
    const now = Date.now();
    const limit = now + windowDays * 86400000;
    const localEvents = loadEvents()
        .filter(e => {
            const t = new Date(e.startIso).getTime();
            return t >= now - 3600000 && t <= limit;
        })
        .sort((a, b) => new Date(a.startIso).getTime() - new Date(b.startIso).getTime())
        .map(e => ({ ...e, source: e.target || 'local' }));

    if (isOutlookConnected()) {
        try {
            const outlookEvents = await listOutlookEvents(windowDays);
            return [...outlookEvents, ...localEvents]
                .sort((a, b) => new Date(a.startIso).getTime() - new Date(b.startIso).getTime());
        } catch (_) {
            /* conserve les evenements locaux si Outlook est temporairement injoignable */
        }
    }
    return localEvents;
}

function normalizeFlexibleDateInput(raw) {
    const s = String(raw || '').trim();
    if (!s) return '';
    // Ex: "13h", "13h30", "13:00" -> aujourd'hui a cette heure
    const timeOnly = s.match(/^(\d{1,2})\s*[h:]\s*(\d{2})?$/i);
    if (timeOnly) {
        const now = new Date();
        const hh = Math.min(23, Math.max(0, Number(timeOnly[1])));
        const mm = Math.min(59, Math.max(0, Number(timeOnly[2] || 0)));
        now.setHours(hh, mm, 0, 0);
        return now.toISOString();
    }
    return s.replace(/(\d{4}-\d{2}-\d{2})[ T](\d{1,2})\s*h\s*(\d{2})?/i, (_, d, h, m) => {
        return `${d}T${String(h).padStart(2, '0')}:${String(m || '00').padStart(2, '0')}:00`;
    });
}

async function scheduleMeeting(input = {}) {
    const {
        title,
        startIso,
        start: startAlias,
        startTime,
        start_time,
        startDate,
        datetime,
        date,
        endIso,
        end: endAlias,
        endTime,
        end_time,
        endDate,
        attendees = [],
        notes = '',
        confirmed = false
    } = input;
    const list = loadEvents();
    if (list.length >= MAX_EVENTS) {
        throw new Error(`Limite maximale de ${MAX_EVENTS} evenements atteinte.`);
    }
    const cleanTitle = sanitizeUserInput(title || input.event || input.summary, 140);
    if (!cleanTitle) throw new Error('Titre de reunion requis.');

    const rawStart = normalizeFlexibleDateInput(startIso || startAlias || startTime || start_time || startDate || datetime || date);
    const start = parseIsoDate(rawStart, 'debut');
    const rawEnd = normalizeFlexibleDateInput(endIso || endAlias || endTime || end_time || endDate);
    const end = rawEnd ? parseIsoDate(rawEnd, 'fin') : new Date(start.getTime() + 3600000);
    if (end.getTime() <= start.getTime()) {
        throw new Error('La date de fin doit etre posterieure au debut.');
    }

    const rawAttendees = Array.isArray(attendees) ? attendees.slice(0, 20) : [];
    const cleanAttendees = rawAttendees.map(validateEmailAddress);
    const cleanNotes = redactSecrets(sanitizeUserInput(notes, 1000));

    if (cleanAttendees.length > 0 && confirmed !== true) {
        const approval = createApprovalRequest({
            action: `calendar_invite:${cleanTitle}`,
            reason: `Confirmer la planification de "${cleanTitle}" avec ${cleanAttendees.length} participant(s) ?`
        });
        return {
            status: 'awaiting_approval',
            approvalId: approval.id,
            draft: {
                title: cleanTitle,
                startIso: start.toISOString(),
                endIso: end.toISOString(),
                attendees: cleanAttendees
            }
        };
    }

    const provider = String(input.provider || input.target || input.service || '').trim().toLowerCase();
    const isExternalProvider = Boolean(provider && provider !== 'local');
    const wantsOutlook = !provider || provider === 'outlook' || provider === 'microsoft' || provider === 'office365';

    if (wantsOutlook && isOutlookConnected()) {
        const outlookRes = await createOutlookEvent({
            title: cleanTitle,
            startIso: start.toISOString(),
            endIso: end.toISOString(),
            notes: cleanNotes,
            attendees: cleanAttendees
        });
        const event = {
            id: `evt_${crypto.randomBytes(8).toString('hex')}`,
            title: cleanTitle,
            startIso: start.toISOString(),
            endIso: end.toISOString(),
            attendees: cleanAttendees,
            notes: cleanNotes,
            target: 'outlook',
            outlookEventId: outlookRes.outlookEventId,
            webLink: outlookRes.webLink,
            createdAt: new Date().toISOString()
        };
        list.push(event);
        saveEvents();
        return {
            status: 'scheduled',
            target: 'outlook',
            syncedViaOutlook: true,
            webLink: outlookRes.webLink,
            event: { ...event }
        };
    }

    const { mcpRegistry } = require('../mcp/mcpRegistry');
    const mcpMatch = provider !== 'local'
        ? mcpRegistry.findConnectedTool(isExternalProvider ? [provider, 'calendar', 'event', 'schedule'] : ['outlook', 'microsoft', 'google', 'calendar'])
        : null;

    if (isExternalProvider && !mcpMatch) {
        return {
            status: 'mcp_connection_required',
            requestedService: provider,
            localSaved: false,
            message: `Aucune connexion active vers "${provider}". Ouvre Parametres > Connecteurs (Outlook / MCP) pour connecter ton compte, puis redemande-moi de planifier.`
        };
    }

    let mcpResult = null;
    if (mcpMatch) {
        mcpResult = await mcpMatch.client.callTool(mcpMatch.toolName, {
            title: cleanTitle,
            startIso: start.toISOString(),
            endIso: end.toISOString(),
            attendees: cleanAttendees,
            notes: cleanNotes
        });
    }

    const event = {
        id: `evt_${crypto.randomBytes(8).toString('hex')}`,
        title: cleanTitle,
        startIso: start.toISOString(),
        endIso: end.toISOString(),
        attendees: cleanAttendees,
        notes: cleanNotes,
        target: mcpMatch ? mcpMatch.serverId : 'local',
        createdAt: new Date().toISOString()
    };
    list.push(event);
    saveEvents();
    return {
        status: 'scheduled',
        target: mcpMatch ? mcpMatch.serverId : 'local',
        syncedViaMcp: Boolean(mcpMatch),
        mcpTool: mcpMatch ? mcpMatch.toolName : null,
        mcpResult,
        event: { ...event }
    };
}

async function deleteEvent(idOrInput) {
    const rawId = typeof idOrInput === 'object' && idOrInput ? String(idOrInput.id || idOrInput.eventId || '').trim() : String(idOrInput || '').trim();
    const rawTitle = typeof idOrInput === 'object' && idOrInput ? String(idOrInput.title || idOrInput.query || '').trim() : '';

    const list = loadEvents();
    let localDeleted = false;
    let outlookId = rawId && !EVENT_ID_RE.test(rawId) ? rawId : '';
    let matchTitle = rawTitle;

    if (EVENT_ID_RE.test(rawId)) {
        const idx = list.findIndex(e => e.id === rawId);
        if (idx !== -1) {
            outlookId = list[idx].outlookEventId || '';
            matchTitle = matchTitle || list[idx].title;
            list.splice(idx, 1);
            saveEvents();
            localDeleted = true;
        }
    } else if (rawTitle) {
        const needle = rawTitle.toLowerCase();
        const idx = list.findIndex(e => String(e.title || '').toLowerCase().includes(needle));
        if (idx !== -1) {
            outlookId = outlookId || list[idx].outlookEventId || '';
            list.splice(idx, 1);
            saveEvents();
            localDeleted = true;
        }
    }

    if (isOutlookConnected() && (outlookId || matchTitle)) {
        const outRes = await deleteOutlookEvent({ eventId: outlookId, title: matchTitle });
        return { deleted: true, target: 'outlook', localDeleted, ...outRes };
    }

    if (localDeleted) {
        return { deleted: true, target: 'local' };
    }
    throw new Error('Aucun evenement correspondant trouve.');
}

module.exports = {
    EVENT_ID_RE,
    listUpcomingEvents,
    scheduleMeeting,
    deleteEvent
};
