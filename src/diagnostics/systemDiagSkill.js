const os = require('os');
const fs = require('fs');
const net = require('net');
const { execFile } = require('child_process');
const { sanitizeUserInput, redactSecrets } = require('../core/promptGuard');

/**
 * Skill Diagnostic Systeme PC Windows et Mobile Android (Phase 7).
 * Strictement en lecture seule : execFile sans shell, liste blanche de binaires,
 * aucune fuite de variables d'environnement ou de secrets.
 */

const ALLOWED_PREREQ_BINS = {
    node: { cmd: 'node', args: ['-v'] },
    npm: { cmd: 'npm', args: ['-v'] },
    git: { cmd: 'git', args: ['--version'] },
    python: { cmd: 'python', args: ['--version'] },
    docker: { cmd: 'docker', args: ['--version'] },
    winget: { cmd: 'winget', args: ['--version'] },
    adb: { cmd: 'adb', args: ['version'] }
};

function getDiskSummary() {
    try {
        if (typeof fs.statfsSync === 'function') {
            const target = process.platform === 'win32' ? 'C:\\' : '/';
            const st = fs.statfsSync(target);
            const totalGb = Math.round(((st.blocks * st.bsize) / (1024 ** 3)) * 10) / 10;
            const freeGb = Math.round(((st.bavail * st.bsize) / (1024 ** 3)) * 10) / 10;
            return { mount: target, totalGb, freeGb, lowSpace: freeGb < 10 };
        }
    } catch (_) { /* ignore si non supporte */ }
    return null;
}

function getPcHealthSnapshot() {
    const totalMemGb = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
    const freeMemGb = Math.round((os.freemem() / (1024 ** 3)) * 10) / 10;
    const usedMemPct = Math.round(((os.totalmem() - os.freemem()) / os.totalmem()) * 100);
    const cpus = os.cpus() || [];
    const disk = getDiskSummary();

    const alerts = [];
    if (usedMemPct >= 85) alerts.push(`Memoire RAM elevee (${usedMemPct}% utilisee).`);
    if (disk && disk.lowSpace) alerts.push(`Espace disque faible sur ${disk.mount} (${disk.freeGb} Go libres).`);

    return {
        platform: os.platform(),
        arch: os.arch(),
        cpuCores: cpus.length,
        cpuModel: cpus[0]?.model ? String(cpus[0].model).slice(0, 80) : 'inconnu',
        totalMemGb,
        freeMemGb,
        usedMemPct,
        uptimeHours: Math.round((os.uptime() / 3600) * 10) / 10,
        disk,
        alerts
    };
}

function probeSingleBinary(key) {
    const cleanKey = String(key || '').trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(ALLOWED_PREREQ_BINS, cleanKey)) {
        throw new Error(`Outil de diagnostic non autorise : ${cleanKey}`);
    }
    const spec = ALLOWED_PREREQ_BINS[cleanKey];
    return new Promise((resolve) => {
        execFile(spec.cmd, spec.args, { shell: false, timeout: 3000, windowsHide: true }, (err, stdout) => {
            if (err) {
                resolve({ tool: cleanKey, installed: false, version: '' });
                return;
            }
            const firstLine = redactSecrets(String(stdout || '').split(/\r?\n/)[0] || '').trim().slice(0, 80);
            resolve({ tool: cleanKey, installed: true, version: firstLine });
        });
    });
}

async function checkToolPrerequisites(tools = ['node', 'npm', 'git', 'python', 'docker']) {
    const list = Array.isArray(tools) && tools.length > 0 ? tools.slice(0, 7) : ['node', 'npm', 'git'];
    const results = [];
    for (const t of list) {
        results.push(await probeSingleBinary(t));
    }
    return results;
}

function checkLocalPort(port) {
    const num = Number(port);
    if (!Number.isInteger(num) || num < 1 || num > 65535) {
        throw new Error('Port TCP invalide (1 a 65535).');
    }
    return new Promise((resolve) => {
        const socket = new net.Socket();
        let settled = false;
        const finish = (inUse) => {
            if (settled) return;
            settled = true;
            socket.destroy();
            resolve({ port: num, inUse, status: inUse ? 'occupe' : 'libre' });
        };
        socket.setTimeout(800);
        socket.once('connect', () => finish(true));
        socket.once('timeout', () => finish(false));
        socket.once('error', () => finish(false));
        socket.connect(num, '127.0.0.1');
    });
}

function analyzeMobileTelemetry({ batteryPct, charging = false, storageFreeGb = null, topApps = [] } = {}) {
    const bat = Number(batteryPct);
    const alerts = [];
    const recommendations = [];

    if (Number.isFinite(bat) && bat >= 0 && bat <= 100) {
        if (bat <= 20 && !charging) {
            alerts.push(`Batterie faible (${bat}%).`);
            recommendations.push('Activer le mode economie d energie.');
        }
    }
    if (storageFreeGb !== null && Number.isFinite(Number(storageFreeGb)) && Number(storageFreeGb) < 5) {
        alerts.push(`Stockage mobile presque plein (${Number(storageFreeGb)} Go libres).`);
        recommendations.push('Vider le cache des applications volumineuses.');
    }

    const heavyApps = [];
    if (Array.isArray(topApps)) {
        for (const app of topApps.slice(0, 20)) {
            const name = sanitizeUserInput(app?.name, 60);
            const drain = Number(app?.batteryPct || 0);
            if (name && Number.isFinite(drain) && drain >= 12) {
                heavyApps.push({ name, batteryPct: Math.min(100, Math.round(drain)) });
            }
        }
    }
    if (heavyApps.length > 0) {
        alerts.push(`${heavyApps.length} application(s) energivore(s) detectee(s).`);
        recommendations.push('Restreindre l activite en arriere-plan dans Parametres > Batterie.');
    }

    return {
        batteryPct: Number.isFinite(bat) ? Math.max(0, Math.min(100, bat)) : null,
        charging: Boolean(charging),
        heavyApps,
        alerts,
        recommendations
    };
}

function probeNvidiaVram() {
    return new Promise((resolve) => {
        execFile(
            'nvidia-smi',
            ['--query-gpu=name,memory.total,memory.free,memory.used', '--format=csv,noheader,nounits'],
            { shell: false, timeout: 2000, windowsHide: true },
            (err, stdout) => {
                if (err || !stdout) {
                    resolve({ available: false, name: '', totalMib: 0, freeMib: 0, usedMib: 0 });
                    return;
                }
                const first = String(stdout).trim().split(/\r?\n/)[0] || '';
                const parts = first.split(',').map(s => s.trim());
                if (parts.length < 4) {
                    resolve({ available: false, name: '', totalMib: 0, freeMib: 0, usedMib: 0 });
                    return;
                }
                const totalMib = parseInt(parts[1], 10) || 0;
                const freeMib = parseInt(parts[2], 10) || 0;
                const usedMib = parseInt(parts[3], 10) || 0;
                resolve({
                    available: totalMib > 0,
                    name: redactSecrets(parts[0]).slice(0, 80),
                    totalMib,
                    freeMib,
                    usedMib,
                    saturated: totalMib > 0 && freeMib < 2000
                });
            }
        );
    });
}

async function runPcDiagnosticReport({ tools = ['node', 'npm', 'git', 'docker'] } = {}) {
    const health = getPcHealthSnapshot();
    const [prereqs, gpu] = await Promise.all([
        checkToolPrerequisites(tools),
        probeNvidiaVram()
    ]);
    if (gpu.available && gpu.saturated) {
        health.alerts.push(`VRAM GPU presque pleine (${gpu.freeMib} MiB libres sur ${gpu.totalMib} MiB).`);
    }
    return { health, gpu, prereqs };
}

module.exports = {
    ALLOWED_PREREQ_BINS,
    getPcHealthSnapshot,
    probeNvidiaVram,
    checkToolPrerequisites,
    checkLocalPort,
    analyzeMobileTelemetry,
    runPcDiagnosticReport
};
