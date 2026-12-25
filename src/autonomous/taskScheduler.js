const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');
const { pushNotification, createApprovalRequest } = require('./approvalQueue');

/**
 * Ordonnanceur de taches persistantes en arriere-plan (Dots / Muse).
 * Inclut un verrou de concurrence par tache (anti race-condition)
 * et des bornes strictes (min 60s, max 30 taches).
 */

const TASK_ID_RE = /^tsk_[a-f0-9]{16}$/;
const MAX_TASKS = 30;
const MIN_INTERVAL_SEC = 60;
const MAX_INTERVAL_SEC = 86400;
const ALLOWED_MODES = new Set(['auto', 'fast', 'reasoning', 'local']);

let tasksCache = null;
const runningTaskIds = new Set();
let tickerHandle = null;

function tasksFilePath() {
    const dir = path.resolve(__dirname, '..', '..', process.env.DATA_DIR || 'data');
    return path.join(dir, 'tasks.json');
}

function loadTasks() {
    if (tasksCache) return tasksCache;
    try {
        const raw = fs.readFileSync(tasksFilePath(), 'utf8');
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
            tasksCache = parsed;
            return tasksCache;
        }
    } catch (_) { /* premier demarrage */ }
    tasksCache = [];
    return tasksCache;
}

function saveTasks() {
    if (!tasksCache) return;
    try {
        const file = tasksFilePath();
        fs.mkdirSync(path.dirname(file), { recursive: true });
        const tmp = `${file}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(tasksCache, null, 2), 'utf8');
        fs.renameSync(tmp, file);
    } catch (_) { /* ignore si disque lecture seule */ }
}

function createScheduledTask({ title, prompt, intervalSec = 0, taskMode = 'auto', requiresApproval = false, maxRuns = 10 } = {}) {
    const list = loadTasks();
    if (list.length >= MAX_TASKS) {
        throw new Error(`Limite maximale de ${MAX_TASKS} taches persistantes atteinte.`);
    }
    const cleanTitle = sanitizeUserInput(title, 100);
    const cleanPrompt = sanitizeUserInput(prompt, 2000);
    if (!cleanTitle || !cleanPrompt) {
        throw new Error('Titre et prompt de tache requis.');
    }
    const numericInterval = Number(intervalSec) || 0;
    if (numericInterval !== 0 && (numericInterval < MIN_INTERVAL_SEC || numericInterval > MAX_INTERVAL_SEC)) {
        throw new Error(`Intervalle invalide : 0 (ponctuel) ou entre ${MIN_INTERVAL_SEC}s et ${MAX_INTERVAL_SEC}s.`);
    }
    const mode = ALLOWED_MODES.has(String(taskMode).toLowerCase()) ? String(taskMode).toLowerCase() : 'auto';
    const cappedMaxRuns = Math.max(1, Math.min(100, Number(maxRuns) || 10));
    const now = Date.now();

    const task = {
        id: `tsk_${crypto.randomBytes(8).toString('hex')}`,
        title: cleanTitle,
        prompt: cleanPrompt,
        taskMode: mode,
        intervalSec: numericInterval,
        requiresApproval: Boolean(requiresApproval),
        status: requiresApproval ? 'awaiting_approval' : 'active',
        maxRuns: numericInterval === 0 ? 1 : cappedMaxRuns,
        runCount: 0,
        nextRunAt: numericInterval > 0 ? now + numericInterval * 1000 : now,
        lastRunAt: null,
        lastResult: '',
        createdAt: new Date(now).toISOString()
    };

    list.unshift(task);
    saveTasks();

    if (task.requiresApproval) {
        createApprovalRequest({
            taskId: task.id,
            action: `tache_autonome:${task.title}`,
            reason: `Autoriser l execution autonome de "${task.title}" ?`
        });
    }
    return { ...task };
}

function listScheduledTasks() {
    return loadTasks().map(t => ({ ...t }));
}

function updateTaskStatus(id, status) {
    if (!TASK_ID_RE.test(String(id || ''))) {
        throw new Error('Identifiant de tache invalide.');
    }
    if (!['active', 'paused'].includes(status)) {
        throw new Error('Statut autorise : active ou paused.');
    }
    const list = loadTasks();
    const task = list.find(t => t.id === id);
    if (!task) throw new Error('Tache introuvable.');
    if (task.status === 'awaiting_approval' && status === 'active') {
        throw new Error('Cette tache attend une approbation humaine via /api/approvals.');
    }
    task.status = status;
    saveTasks();
    return { ...task };
}

function unlockApprovedTask(taskId) {
    if (!TASK_ID_RE.test(String(taskId || ''))) return false;
    const list = loadTasks();
    const task = list.find(t => t.id === taskId);
    if (!task || task.status !== 'awaiting_approval') return false;
    task.status = 'active';
    task.requiresApproval = false;
    task.nextRunAt = Date.now();
    saveTasks();
    return true;
}

function rejectApprovedTask(taskId) {
    if (!TASK_ID_RE.test(String(taskId || ''))) return false;
    const list = loadTasks();
    const task = list.find(t => t.id === taskId);
    if (!task || task.status !== 'awaiting_approval') return false;
    task.status = 'paused';
    task.nextRunAt = null;
    saveTasks();
    return true;
}

function deleteScheduledTask(id) {
    if (!TASK_ID_RE.test(String(id || ''))) return false;
    const list = loadTasks();
    const idx = list.findIndex(t => t.id === id);
    if (idx === -1) return false;
    list.splice(idx, 1);
    saveTasks();
    return true;
}

async function runTaskNow(id, executorFn) {
    if (!TASK_ID_RE.test(String(id || ''))) {
        throw new Error('Identifiant de tache invalide.');
    }
    const list = loadTasks();
    const task = list.find(t => t.id === id);
    if (!task) throw new Error('Tache introuvable.');
    if (task.status === 'awaiting_approval') {
        throw new Error('Execution bloquee : approbation humaine requise.');
    }
    if (runningTaskIds.has(task.id)) {
        throw new Error('Cette tache est deja en cours d execution.');
    }

    runningTaskIds.add(task.id);
    try {
        const result = await executorFn(task);
        const text = redactSecrets(String(result?.reply || result || '')).slice(0, 2000);
        task.runCount += 1;
        task.lastRunAt = new Date().toISOString();
        task.lastResult = text;

        if (task.intervalSec === 0 || task.runCount >= task.maxRuns) {
            task.status = 'completed';
            task.nextRunAt = null;
        } else {
            task.nextRunAt = Date.now() + task.intervalSec * 1000;
        }
        saveTasks();

        pushNotification({
            type: 'task_completed',
            title: `Tache terminee : ${task.title}`,
            message: text.slice(0, 300),
            taskId: task.id
        });
        return { ...task };
    } catch (err) {
        task.lastRunAt = new Date().toISOString();
        task.lastResult = redactSecrets(String(err.message || 'Erreur tache.')).slice(0, 300);
        task.status = 'error';
        saveTasks();
        throw err;
    } finally {
        runningTaskIds.delete(task.id);
    }
}

function startScheduler(executorFn, pollMs = 15000) {
    if (tickerHandle) return;
    tickerHandle = setInterval(async () => {
        const now = Date.now();
        const due = loadTasks().filter(
            t => t.status === 'active' && t.nextRunAt && t.nextRunAt <= now && !runningTaskIds.has(t.id)
        );
        for (const task of due) {
            try {
                await runTaskNow(task.id, executorFn);
            } catch (_) { /* deja enregistre sur la tache */ }
        }
    }, Math.max(5000, pollMs));
    if (typeof tickerHandle.unref === 'function') tickerHandle.unref();
}

function stopScheduler() {
    if (tickerHandle) {
        clearInterval(tickerHandle);
        tickerHandle = null;
    }
}

module.exports = {
    TASK_ID_RE,
    MAX_TASKS,
    MIN_INTERVAL_SEC,
    createScheduledTask,
    listScheduledTasks,
    updateTaskStatus,
    unlockApprovedTask,
    rejectApprovedTask,
    deleteScheduledTask,
    runTaskNow,
    startScheduler,
    stopScheduler
};
