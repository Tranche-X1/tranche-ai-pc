const state = {
    listening: false,
    wakeEnabled: false,
    awakeUntil: 0,
    wakeRecognition: null,
    currentAudio: null,
    ttsRunId: 0,
    audioUnlocked: false,
    sessionId: '',
    history: [],
    recognition: null,
    pendingAttachments: []
};

const WAKE_WORD_RE = /(?:\b(?:hey|he|eh|et|est|ai|aie|ei|re|ok|okay|au\s+quai|dis|dit|salut|hello|allo)\s+(?:tranche|tranches|tronche|tranch|trench|trans|strange|french|trent|tronc|france|trange|tranc)\b|^(?:tranche|tronche|hey\s*tranche)\b)[\s,.:!?-]*/i;

function normalizeWakeText(raw) {
    return String(raw || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();
}

function playWakeChime() {
    if (window.TrancheSFX) window.TrancheSFX.playChime();
}

const OVERLAY_IDLE_MS = 16000;
let overlayLastActivity = Date.now();
let overlayLeaving = false;

function bumpOverlayActivity() {
    overlayLastActivity = Date.now();
}

function leaveOverlayCalmly(immediate = false) {
    if (overlayLeaving) return;
    overlayLeaving = true;
    document.documentElement.classList.add('overlay-leaving');
    setTimeout(() => window.close(), immediate ? 700 : 1050);
}

function initOverlayAutoLeave() {
    ['pointermove', 'pointerdown', 'keydown'].forEach(evt => {
        window.addEventListener(evt, bumpOverlayActivity, { passive: true });
    });
    setInterval(() => {
        if (overlayLeaving) return;
        const horizon = document.getElementById('voiceHorizon');
        const busy = horizon && (
            horizon.classList.contains('listening')
            || HUD_CLASSES.some(c => horizon.classList.contains(c))
        );
        if (busy || state.listening) {
            bumpOverlayActivity();
            return;
        }
        if (Date.now() - overlayLastActivity > OVERLAY_IDLE_MS) {
            leaveOverlayCalmly(false);
        }
    }, 1000);
}

const HUD_CLASSES = ['hud-wake', 'hud-thinking', 'hud-thinking-hard', 'hud-tool-lock'];
let hudResetTimer = null;

function setHudState(mode = 'idle', autoResetMs = 0) {
    const horizon = document.getElementById('voiceHorizon');
    if (!horizon) return;
    clearTimeout(hudResetTimer);
    horizon.classList.remove(...HUD_CLASSES);
    if (mode && mode !== 'idle') {
        horizon.classList.add(`hud-${mode}`);
        if (autoResetMs > 0) {
            hudResetTimer = setTimeout(() => {
                horizon.classList.remove(`hud-${mode}`);
            }, autoResetMs);
        }
    }
}

function updateOfflineIndicator() {
    const pill = document.getElementById('statusPill');
    const statusText = document.getElementById('statusText');
    const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false;
    if (pill) pill.classList.toggle('offline-mode', isOffline);
    if (statusText && isOffline) {
        statusText.textContent = 'Mode hors ligne';
    } else if (statusText && statusText.textContent === 'Mode hors ligne') {
        statusText.textContent = state.wakeEnabled ? 'Veille : Hey Tranche' : 'Prêt';
    }
}

function setWakeUiIndicator(active) {
    const pill = document.getElementById('statusPill');
    const statusText = document.getElementById('statusText');
    if (pill) pill.classList.toggle('wake-active', Boolean(active));
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        updateOfflineIndicator();
        return;
    }
    if (active && statusText) {
        statusText.textContent = 'Veille : Hey Tranche';
    }
}

let offlineWakeCtx = null;

function stopOfflineWakeListener() {
    if (offlineWakeCtx) {
        try { offlineWakeCtx.proc.disconnect(); } catch (_) {}
        try { offlineWakeCtx.src.disconnect(); } catch (_) {}
        try { offlineWakeCtx.stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        try { offlineWakeCtx.ctx.close(); } catch (_) {}
        offlineWakeCtx = null;
    }
}

async function startOfflineWakeListener() {
    if (offlineWakeCtx || !state.wakeEnabled || state.listening) return;
    if (!navigator.mediaDevices?.getUserMedia) return;
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        if (!state.wakeEnabled) {
            stream.getTracks().forEach(t => t.stop());
            return;
        }
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctx();
        const src = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const maxSamples = Math.floor(ctx.sampleRate * 1.8);
        let ring = [];
        let ringLen = 0;
        let lastProbe = 0;
        let busy = false;

        proc.onaudioprocess = async (e) => {
            if (!state.wakeEnabled || state.listening || state.currentAudio) return;
            const ch = new Float32Array(e.inputBuffer.getChannelData(0));
            ring.push(ch);
            ringLen += ch.length;
            while (ringLen > maxSamples && ring.length > 1) {
                ringLen -= ring[0].length;
                ring.shift();
            }
            let sumSq = 0;
            for (let i = 0; i < ch.length; i++) sumSq += ch[i] * ch[i];
            const rms = Math.sqrt(sumSq / ch.length);
            const now = Date.now();
            if (rms > 0.025 && !busy && now - lastProbe > 1800 && ringLen >= ctx.sampleRate) {
                busy = true;
                lastProbe = now;
                const merged = new Float32Array(ringLen);
                let p = 0;
                for (const c of ring) { merged.set(c, p); p += c.length; }
                const wavB64 = encodeWavMono16k(merged, ctx.sampleRate);
                try {
                    const res = await fetch('/api/voice/wake-check', {
                        method: 'POST',
                        headers: buildAuthHeaders(),
                        body: JSON.stringify({ audioBase64: wavB64 })
                    });
                    const data = await res.json();
                    if (data.success && data.detected) {
                        ring = [];
                        ringLen = 0;
                        playWakeChime();
                        setHudState('wake', 1100);
                        summonNinja(false);
                        const cmd = normalizeWakeText(data.transcript || '').replace(WAKE_WORD_RE, '').trim();
                        if (cmd.length >= 2) {
                            sendMessage(cmd);
                        } else {
                            showNinjaToast('Je t\'écoute...');
                            stopOfflineWakeListener();
                            toggleVoice();
                        }
                    }
                } catch (_) { /* ignore */ }
                busy = false;
            }
        };
        src.connect(proc);
        proc.connect(ctx.destination);
        offlineWakeCtx = { stream, ctx, src, proc };
        setWakeUiIndicator(true);
    } catch (_) { /* ignore */ }
}

let nativeSpeechMode = 'none';
let nativeSpeechInit = false;
let nativeWakeRestartTimer = null;
let nativeDictateResumeWake = false;

function getNativeSpeechPlugin() {
    return window.TrancheMobile?.isNative?.() ? (window.Capacitor?.Plugins?.TrancheSpeech || null) : null;
}

function ensureNativeSpeechListeners() {
    const speech = getNativeSpeechPlugin();
    if (!speech || nativeSpeechInit) return;
    nativeSpeechInit = true;

    speech.addListener('speechPartial', (ev) => {
        const rawText = String(ev?.text || '').trim();
        if (!rawText) return;
        if (nativeSpeechMode === 'wake') {
            const normalized = normalizeWakeText(rawText);
            const now = Date.now();
            if (WAKE_WORD_RE.test(normalized) && state.awakeUntil <= now) {
                state.awakeUntil = now + 9000;
                playWakeChime();
                setHudState('wake', 1100);
                summonNinja(false);
                const horizon = document.getElementById('voiceHorizon');
                if (horizon) horizon.classList.add('listening');
                showNinjaToast('Je t\'écoute...');
            }
        }
    });

    speech.addListener('speechResult', (ev) => {
        const rawText = String(ev?.text || '').trim();
        const horizon = document.getElementById('voiceHorizon');
        const btn = document.getElementById('micOrbBtn');

        if (nativeSpeechMode === 'dictate') {
            nativeSpeechMode = 'none';
            state.listening = false;
            if (horizon) horizon.classList.remove('listening');
            if (btn) btn.setAttribute('aria-pressed', 'false');
            stopWaveVisualizer();
            if (rawText) {
                sendMessage(rawText);
            } else {
                showNinjaToast('Je n\'ai rien entendu.');
            }
            if (nativeDictateResumeWake) {
                nativeDictateResumeWake = false;
                setTimeout(() => startWakeWordListener(), 450);
            }
            return;
        }

        if (nativeSpeechMode === 'wake') {
            nativeSpeechMode = 'none';
            const normalized = normalizeWakeText(rawText);
            const now = Date.now();
            if (rawText && WAKE_WORD_RE.test(normalized)) {
                const command = normalized.replace(WAKE_WORD_RE, '').trim();
                if (state.awakeUntil <= now) {
                    playWakeChime();
                    setHudState('wake', 1100);
                    summonNinja(false);
                }
                if (command.length >= 2) {
                    state.awakeUntil = 0;
                    if (horizon) horizon.classList.remove('listening');
                    showNinjaToast('Hey Tranche détecté !');
                    sendMessage(command);
                } else {
                    state.awakeUntil = 0;
                    toggleNativeVoice(horizon, btn);
                    return;
                }
            } else if (rawText && state.awakeUntil > now) {
                state.awakeUntil = 0;
                if (horizon) horizon.classList.remove('listening');
                sendMessage(rawText);
            }
            scheduleNativeWakeRestart(450);
        }
    });

    speech.addListener('speechError', (ev) => {
        const code = Number(ev?.code || 0);
        const msg = String(ev?.message || '');
        const horizon = document.getElementById('voiceHorizon');
        const btn = document.getElementById('micOrbBtn');

        if (nativeSpeechMode === 'dictate') {
            nativeSpeechMode = 'none';
            state.listening = false;
            if (horizon) horizon.classList.remove('listening');
            if (btn) btn.setAttribute('aria-pressed', 'false');
            stopWaveVisualizer();
            if (msg === 'permission') {
                showNinjaToast('Autorisez le micro dans les paramètres Android.');
            } else if (msg === 'no_match' || msg === 'timeout') {
                showNinjaToast('Aucune parole détectée.');
            } else if (msg !== 'client') {
                showNinjaToast(`Micro indisponible (${msg || code}).`);
            }
            if (nativeDictateResumeWake) {
                nativeDictateResumeWake = false;
                setTimeout(() => startWakeWordListener(), 550);
            }
            return;
        }

        if (nativeSpeechMode === 'wake') {
            nativeSpeechMode = 'none';
            if (msg === 'permission') {
                stopWakeWordListener();
                showNinjaToast('Autorisez le micro dans les paramètres Android.');
                return;
            }
            const delay = (msg === 'busy' || msg === 'audio') ? 2200 : 750;
            scheduleNativeWakeRestart(delay);
        }
    });
}

function scheduleNativeWakeRestart(delayMs = 500) {
    if (nativeWakeRestartTimer) clearTimeout(nativeWakeRestartTimer);
    nativeWakeRestartTimer = setTimeout(() => {
        nativeWakeRestartTimer = null;
        if (state.wakeEnabled && !state.listening && !state.currentAudio && !document.hidden) {
            startNativeWakeLoop();
        }
    }, delayMs);
}

async function startNativeWakeLoop() {
    const speech = getNativeSpeechPlugin();
    if (!speech || !state.wakeEnabled || state.listening || nativeSpeechMode !== 'none') return;
    ensureNativeSpeechListeners();
    try {
        nativeSpeechMode = 'wake';
        await speech.startListening({ lang: 'fr-FR' });
        setWakeUiIndicator(true);
    } catch (_) {
        nativeSpeechMode = 'none';
        scheduleNativeWakeRestart(2500);
    }
}

async function toggleNativeVoice(horizon, btn) {
    const speech = getNativeSpeechPlugin();
    if (!speech) return false;
    ensureNativeSpeechListeners();

    if (state.listening && nativeSpeechMode === 'dictate') {
        try { await speech.stopListening(); } catch (_) {}
        return true;
    }

    nativeDictateResumeWake = state.wakeEnabled;
    if (nativeWakeRestartTimer) { clearTimeout(nativeWakeRestartTimer); nativeWakeRestartTimer = null; }
    if (nativeSpeechMode === 'wake') {
        nativeSpeechMode = 'none';
        state.wakeEnabled = false;
        try { await speech.cancelListening(); } catch (_) {}
    }

    try {
        nativeSpeechMode = 'dictate';
        state.listening = true;
        if (horizon) horizon.classList.add('listening');
        if (btn) btn.setAttribute('aria-pressed', 'true');
        startMicWaveVisualizer(true);
        showNinjaToast('Parle maintenant...');
        await speech.startListening({ lang: 'fr-FR' });
    } catch (err) {
        nativeSpeechMode = 'none';
        state.listening = false;
        if (horizon) horizon.classList.remove('listening');
        if (btn) btn.setAttribute('aria-pressed', 'false');
        stopWaveVisualizer();
        showNinjaToast('Autorisez le micro dans les paramètres Android.');
        if (nativeDictateResumeWake) {
            nativeDictateResumeWake = false;
            setTimeout(() => startWakeWordListener(), 500);
        }
    }
    return true;
}

function stopWakeWordListener() {
    state.wakeEnabled = false;
    state.awakeUntil = 0;
    setWakeUiIndicator(false);
    stopOfflineWakeListener();
    if (nativeWakeRestartTimer) { clearTimeout(nativeWakeRestartTimer); nativeWakeRestartTimer = null; }
    if (nativeSpeechMode === 'wake') {
        nativeSpeechMode = 'none';
        try { getNativeSpeechPlugin()?.cancelListening(); } catch (_) {}
    }
    if (state.wakeRecognition) {
        try { state.wakeRecognition.stop(); } catch (_) { /* ignore */ }
        state.wakeRecognition = null;
    }
}

function startWakeWordListener() {
    if (getNativeSpeechPlugin()) {
        state.wakeEnabled = true;
        setWakeUiIndicator(true);
        startNativeWakeLoop();
        return;
    }
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SpeechRec || (typeof navigator !== 'undefined' && navigator.onLine === false)) {
        state.wakeEnabled = true;
        startOfflineWakeListener();
        return;
    }
    if (state.wakeRecognition) return;

    state.wakeEnabled = true;
    const horizon = document.getElementById('voiceHorizon');

    const rec = new SpeechRec();
    rec.lang = 'fr-FR';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 3;

    let lastWakeErr = '';
    rec.onresult = (event) => {
        const last = event.results[event.results.length - 1];
        if (!last) return;
        let rawText = String(last[0]?.transcript || '').trim();
        let normalized = normalizeWakeText(rawText);
        let matchedWake = WAKE_WORD_RE.test(normalized);
        if (!matchedWake && last.length > 1) {
            for (let a = 1; a < last.length; a++) {
                const altRaw = String(last[a]?.transcript || '').trim();
                const altNorm = normalizeWakeText(altRaw);
                if (WAKE_WORD_RE.test(altNorm)) {
                    rawText = altRaw;
                    normalized = altNorm;
                    matchedWake = true;
                    break;
                }
            }
        }
        if (!rawText) return;
        const now = Date.now();

        // Reveil instantane des que "Hey Tranche" / "Ok Tranche" est prononce (meme en interim)
        if (!last.isFinal) {
            if (matchedWake && state.awakeUntil <= now) {
                state.awakeUntil = now + 9000;
                playWakeChime();
                setHudState('wake', 1100);
                summonNinja(false);
                if (horizon) horizon.classList.add('listening');
                showNinjaToast('Je t\'écoute...');
            }
            return;
        }

        if (matchedWake) {
            const command = normalized.replace(WAKE_WORD_RE, '').trim();
            if (state.awakeUntil <= now) {
                playWakeChime();
                setHudState('wake', 1100);
                summonNinja(false);
            }
            if (command.length >= 2) {
                state.awakeUntil = 0;
                if (horizon) horizon.classList.remove('listening');
                showNinjaToast('Hey Tranche détecté !');
                sendMessage(command);
            } else {
                state.awakeUntil = now + 9000;
                if (horizon) horizon.classList.add('listening');
                showNinjaToast('Je t\'écoute...');
                setTimeout(() => {
                    if (Date.now() >= state.awakeUntil && horizon && !state.listening) {
                        horizon.classList.remove('listening');
                    }
                }, 9200);
            }
            return;
        }

        if (state.awakeUntil > now) {
            state.awakeUntil = 0;
            if (horizon) horizon.classList.remove('listening');
            sendMessage(rawText);
        }
    };

    rec.onstart = () => {
        setWakeUiIndicator(true);
    };

    rec.onerror = (e) => {
        lastWakeErr = String(e.error || '');
        if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
            stopWakeWordListener();
            showNinjaToast('Autorisez le micro dans les paramètres.');
        } else if (e.error === 'audio-capture') {
            stopWakeWordListener();
            showNinjaToast('Aucun micro détecté.');
        } else if (e.error === 'network') {
            setWakeUiIndicator(false);
        }
    };

    rec.onend = () => {
        state.wakeRecognition = null;
        if (state.wakeEnabled) {
            if (lastWakeErr === 'network') {
                startOfflineWakeListener();
                return;
            }
            setTimeout(() => {
                if (state.wakeEnabled && !state.listening) startWakeWordListener();
            }, 350);
        }
    };

    state.wakeRecognition = rec;
    try {
        rec.start();
    } catch (_) {
        state.wakeRecognition = null;
    }
}

function getSessionKey(name) {
    return sessionStorage.getItem(`tranche_${name}`)
        || (window.TrancheMobile?.isNative?.() ? (localStorage.getItem(`tranche_${name}`) || '') : '');
}

function setSessionKey(name, val) {
    let clean = String(val || '').trim();
    if (['deepseek', 'groq', 'gemini', 'notion', 'azure_speech'].includes(name)) {
        clean = clean.replace(/[\s"'\u200B-\u200D\uFEFF]/g, '');
    }
    if (clean) {
        sessionStorage.setItem(`tranche_${name}`, clean);
        if (window.TrancheMobile?.isNative?.()) localStorage.setItem(`tranche_${name}`, clean);
    } else {
        sessionStorage.removeItem(`tranche_${name}`);
        if (window.TrancheMobile?.isNative?.()) localStorage.removeItem(`tranche_${name}`);
    }
}

function buildAuthHeaders() {
    const headers = { 'Content-Type': 'application/json' };
    const gwToken = getSessionKey('gateway_token');
    if (gwToken) {
        headers.Authorization = `Bearer ${gwToken}`;
    }
    const map = [
        ['deepseek', 'x-user-deepseek-key'],
        ['groq', 'x-user-groq-key'],
        ['gemini', 'x-user-gemini-key'],
        ['anthropic', 'x-user-anthropic-key'],
        ['notion', 'x-user-notion-key'],
        ['azure_speech', 'x-user-azure-speech-key'],
        ['azure_region', 'x-user-azure-speech-region']
    ];
    for (const [k, h] of map) {
        const v = getSessionKey(k);
        if (v) headers[h] = v;
    }
    const provider = document.getElementById('providerSelect')?.value || '';
    if (provider) headers['x-user-llm-provider'] = provider;
    return headers;
}

const serverVaultState = {
    configured: {},
    prefs: {}
};

async function loadServerSettings() {
    try {
        const res = await fetch('/api/settings', { headers: buildAuthHeaders() });
        if (!res.ok) return;
        const data = await res.json();
        if (!data.success) return;
        serverVaultState.configured = data.configured || {};
        serverVaultState.prefs = data.prefs || {};

        const p = serverVaultState.prefs;
        if (p.provider && !getSessionKey('provider')) setSessionKey('provider', p.provider);
        if (p.voiceId) setSessionKey('voice_id', p.voiceId);
        if (p.autoSpeak) setSessionKey('auto_speak', p.autoSpeak);
        if (p.wakeWord) setSessionKey('wake_word', p.wakeWord);
        if (p.sfxEnabled) setSessionKey('sfx_enabled', p.sfxEnabled);
        if (p.voiceIdEnforce) setSessionKey('voice_id_enforce', p.voiceIdEnforce);
        if (p.azureSpeechRegion && !getSessionKey('azure_region')) {
            setSessionKey('azure_region', p.azureSpeechRegion);
        }
        const localUrlEl = document.getElementById('localLlmUrlInput');
        if (localUrlEl && p.localLlmUrl) {
            localUrlEl.value = p.localLlmUrl;
        }

        const placeholders = [
            ['keyDeepSeek', 'deepseekKey', 'sk-...'],
            ['keyGroq', 'groqKey', 'gsk_...'],
            ['keyGemini', 'geminiKey', 'AIza...'],
            ['keyAnthropic', 'anthropicKey', 'sk-ant-...'],
            ['keyNotion', 'notionKey', 'ntn_... ou secret_...'],
            ['keyAzureSpeech', 'azureSpeechKey', 'Cle Azure Speech']
        ];
        for (const [elId, field, fallback] of placeholders) {
            const el = document.getElementById(elId);
            if (!el) continue;
            el.placeholder = serverVaultState.configured[field]
                ? 'Enregistree dans le coffre PC (laisser vide pour garder)'
                : fallback;
        }
        restoreKeyInputs();
    } catch (_) { /* ignore */ }
}

async function persistServerPrefs(partialPrefs = {}, partialSecrets = {}) {
    try {
        const res = await fetch('/api/settings', {
            method: 'POST',
            headers: buildAuthHeaders(),
            body: JSON.stringify({ prefs: partialPrefs, secrets: partialSecrets })
        });
        if (!res.ok) return false;
        const data = await res.json();
        if (data.success) {
            serverVaultState.configured = data.configured || {};
            serverVaultState.prefs = data.prefs || {};
            return true;
        }
    } catch (_) { /* ignore */ }
    return false;
}

async function loadVoices() {
    const select = document.getElementById('voiceSelect');
    if (!select) return;
    try {
        let data = null;
        if (window.TrancheMobile?.isNative?.()) {
            data = { success: true, voices: window.TrancheMobile.getMobileVoices() };
        } else {
            const res = await fetch('/api/voice/voices', { headers: buildAuthHeaders() });
            data = await res.json();
        }
        if (!data || !data.success || !Array.isArray(data.voices)) return;

        let targetVoice = getSessionKey('voice_id') || serverVaultState.prefs.voiceId || '';
        const humanVoices = data.voices.filter(v => v.provider !== 'browser' && v.available);
        const targetObj = data.voices.find(v => v.id === targetVoice);

        if ((!targetVoice || targetVoice === 'browser-default' || (targetObj && !targetObj.available)) && humanVoices.length > 0) {
            const preferredHuman = data.voices.find(v => v.id === 'gemini:Kore' && v.available) || humanVoices[0];
            targetVoice = preferredHuman.id;
            setSessionKey('voice_id', targetVoice);
        }
        if (!targetVoice) targetVoice = 'browser-default';

        select.textContent = '';
        for (const v of data.voices) {
            const opt = document.createElement('option');
            opt.value = v.id;
            const reqLabel = v.provider === 'gemini' ? 'Cle Gemini requise' : 'Cle Azure requise';
            opt.textContent = v.available ? v.label : `${v.label} [${reqLabel}]`;
            select.appendChild(opt);
        }
        select.value = targetVoice;

        // Si une voix humaine est prete et qu aucun choix explicite n a encore ete fait, active la lecture vocale
        if (humanVoices.length > 0 && !getSessionKey('auto_speak') && !serverVaultState.prefs.autoSpeak) {
            setSessionKey('auto_speak', 'on');
            const autoSpeakEl = document.getElementById('autoSpeakSelect');
            if (autoSpeakEl) autoSpeakEl.value = 'on';
        }
    } catch (_) { /* ignore */ }
}

function unlockAudioPlayback() {
    if (state.audioUnlocked) return;
    state.audioUnlocked = true;
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx) {
            const ctx = new Ctx();
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
        }
    } catch (_) { /* ignore */ }
}

function cleanTextForSpeech(text) {
    return String(text || '')
        .replace(/```[\s\S]*?```/g, ' Bloc de code. ')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/[*_~#>]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

function splitSpeechChunks(text, maxChunkLen = 360, firstMaxLen = 120) {
    const clean = cleanTextForSpeech(text).slice(0, 1400);
    if (!clean) return [];
    if (clean.length <= firstMaxLen) return [clean];

    const sentences = clean.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || [clean];
    const chunks = [];
    let current = '';
    for (const s of sentences) {
        const part = s.trim();
        if (!part) continue;
        const limit = chunks.length === 0 ? firstMaxLen : maxChunkLen;
        if (current && (current.length + part.length + 1) > limit) {
            chunks.push(current);
            current = part;
        } else {
            current = current ? `${current} ${part}` : part;
            if (chunks.length === 0 && current.length >= 40) {
                chunks.push(current);
                current = '';
            }
        }
    }
    if (current) chunks.push(current);
    return chunks.slice(0, 5);
}

async function fetchTtsDataUrl(text, voiceId) {
    if (window.TrancheMobile?.isNative?.()) {
        return window.TrancheMobile.synthesizeTts(text, voiceId);
    }
    const res = await fetch('/api/voice/tts', {
        method: 'POST',
        headers: buildAuthHeaders(),
        body: JSON.stringify({ text, voiceId })
    });
    const data = await res.json();
    if (data.success && data.audioBase64) {
        return `data:${data.mimeType};base64,${data.audioBase64}`;
    }
    if (!data.success && data.error) {
        showNinjaToast(data.error);
    }
    return null;
}

function playDataUrlAndWait(dataUrl, runId) {
    return new Promise((resolve) => {
        if (runId !== state.ttsRunId) return resolve(false);
        const audio = new Audio(dataUrl);
        state.currentAudio = audio;
        const done = (ok) => {
            if (state.currentAudio === audio) state.currentAudio = null;
            resolve(ok);
        };
        audio.addEventListener('ended', () => {
            if (!state.listening) stopWaveVisualizer();
            done(true);
        }, { once: true });
        audio.addEventListener('error', () => {
            if (!state.listening) stopWaveVisualizer();
            done(false);
        }, { once: true });
        startElementWaveVisualizer(audio);
        audio.play().catch(() => {
            if (!state.listening) stopWaveVisualizer();
            done(false);
        });
    });
}

async function playTtsAudio(text, voiceId) {
    const chunks = splitSpeechChunks(text, 900);
    if (chunks.length === 0) return false;

    const runId = ++state.ttsRunId;
    if (state.currentAudio) {
        try { state.currentAudio.pause(); } catch (_) { /* ignore */ }
        state.currentAudio = null;
    }

    if (voiceId !== 'browser-default') {
        try {
            const promises = chunks.map(c => fetchTtsDataUrl(c, voiceId).catch(() => null));
            for (let i = 0; i < promises.length; i++) {
                if (runId !== state.ttsRunId) return false;
                const dataUrl = await promises[i];
                if (runId !== state.ttsRunId) return false;
                if (!dataUrl) break;
                const played = await playDataUrlAndWait(dataUrl, runId);
                if (!played) break;
            }
            if (runId === state.ttsRunId) return true;
        } catch (_) { /* repli navigateur */ }
    }

    if (runId === state.ttsRunId && window.speechSynthesis) {
        const u = new SpeechSynthesisUtterance(chunks.join(' '));
        u.lang = voiceId.startsWith('en-') ? 'en-US' : 'fr-FR';
        window.speechSynthesis.cancel();
        window.speechSynthesis.speak(u);
        return true;
    }
    return false;
}

async function speakReply(text) {
    if (document.getElementById('autoSpeakSelect')?.value !== 'on') return;
    const voiceId = document.getElementById('voiceSelect')?.value || 'browser-default';
    await playTtsAudio(text, voiceId);
}

async function previewSelectedVoice(voiceId) {
    const sample = String(voiceId || '').startsWith('en-')
        ? 'Hello! I am Tranche AI.'
        : 'Bonjour, je suis Tranche AI !';
    showNinjaToast('Aperçu de la voix...');
    await playTtsAudio(sample, voiceId);
}

function scrollStreamSmooth() {
    const stream = document.getElementById('transcriptStream');
    if (!stream) return;
    stream.scrollTo({ top: stream.scrollHeight, behavior: 'smooth' });
}

function markStageActive() {
    const stage = document.querySelector('.stage');
    if (stage) stage.classList.add('has-messages');
}

async function copyTextToClipboard(text) {
    const val = String(text || '');
    if (!val) return false;
    try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            await navigator.clipboard.writeText(val);
            showNinjaToast('Copié dans le presse-papiers !');
            return true;
        }
    } catch (_) { /* fallback */ }
    try {
        const ta = document.createElement('textarea');
        ta.value = val;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        ta.remove();
        showNinjaToast('Copié dans le presse-papiers !');
        return true;
    } catch (_) {
        showNinjaToast('Impossible de copier.');
        return false;
    }
}

let activeCtxMenu = null;
function closeMessageContextMenu() {
    if (activeCtxMenu) {
        activeCtxMenu.remove();
        activeCtxMenu = null;
    }
}
document.addEventListener('click', closeMessageContextMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMessageContextMenu(); });

function openMessageContextMenu(e, { role, getText, entryEl, userPrompt }) {
    e.preventDefault();
    closeMessageContextMenu();
    const menu = document.createElement('div');
    menu.className = 'tranche-ctx-menu';
    const sel = String(window.getSelection?.()?.toString() || '').trim();
    const fullText = String(getText() || '').trim();

    const addItem = (label, onClick) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'tranche-ctx-item';
        btn.textContent = label;
        btn.addEventListener('click', () => {
            closeMessageContextMenu();
            onClick();
        });
        menu.appendChild(btn);
    };

    if (sel) addItem('Copier la sélection', () => copyTextToClipboard(sel));
    addItem('Copier le message', () => copyTextToClipboard(fullText));
    if (role === 'assistant') {
        addItem('Lire à voix haute', () => speakReply(fullText));
        if (userPrompt) {
            addItem('Régénérer la réponse', () => sendMessage(userPrompt));
        }
    } else {
        addItem('Éditer et renvoyer', () => {
            const inp = document.getElementById('chatInput');
            if (inp) {
                inp.value = fullText;
                inp.focus();
            }
        });
    }
    addItem('Supprimer', () => entryEl.remove());

    document.body.appendChild(menu);
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = menu.getBoundingClientRect();
    const x = Math.min(e.clientX, Math.max(8, vw - rect.width - 8));
    const y = Math.min(e.clientY, Math.max(8, vh - rect.height - 8));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    activeCtxMenu = menu;
}

function makeActionBtn(title, svgPath, onClick) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'msg-act-btn';
    btn.title = title;
    btn.setAttribute('aria-label', title);
    btn.innerHTML = `<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${svgPath}</svg>`;
    btn.addEventListener('click', onClick);
    return btn;
}

const ICON_COPY = '<rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path>';
const ICON_EDIT = '<path d="M12 20h9"></path><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"></path>';
const ICON_TRASH = '<polyline points="3 6 5 6 21 6"></polyline><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"></path><path d="M10 11v6"></path><path d="M14 11v6"></path>';
const ICON_REGEN = '<polyline points="23 4 23 10 17 10"></polyline><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"></path>';
const ICON_SPEAK = '<polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"></polygon><path d="M15.54 8.46a5 5 0 0 1 0 7.07"></path>';

function attachMessageFooter(entryEl, { role, getText, userPrompt = '', metrics = null }) {
    const oldFooter = entryEl.querySelector('.msg-footer-wrap');
    if (oldFooter) oldFooter.remove();
    const wrap = document.createElement('div');
    wrap.className = 'msg-footer-wrap';
    wrap.style.display = 'flex';
    wrap.style.flexDirection = 'column';
    wrap.style.gap = '4px';

    if (role === 'assistant' && metrics) {
        if (metrics.model) {
            const oldModel = entryEl.querySelector('.msg-model-label');
            if (oldModel) oldModel.remove();
            const modelLbl = document.createElement('div');
            modelLbl.className = 'msg-model-label';
            modelLbl.textContent = metrics.model;
            entryEl.insertBefore(modelLbl, entryEl.firstChild);
        }
        if (metrics.thought) {
            const oldThought = entryEl.querySelector('.msg-thought');
            if (oldThought) oldThought.remove();
            const det = document.createElement('details');
            det.className = 'msg-thought';
            const sum = document.createElement('summary');
            const sec = metrics.durationMs ? (metrics.durationMs / 1000).toFixed(2) : '';
            sum.textContent = sec ? `Réflexion (${sec} s)` : 'Réflexion';
            const body = document.createElement('div');
            body.className = 'msg-thought-body';
            body.textContent = metrics.thought;
            det.appendChild(sum);
            det.appendChild(body);
            const bubble = entryEl.querySelector('.msg-bubble');
            if (bubble) entryEl.insertBefore(det, bubble);
        }
        const pills = document.createElement('div');
        pills.className = 'msg-metrics';
        const addPill = (txt) => {
            const sp = document.createElement('span');
            sp.className = 'msg-metric-pill';
            sp.textContent = txt;
            pills.appendChild(sp);
        };
        if (metrics.tokPerSec > 0) addPill(`${Number(metrics.tokPerSec).toFixed(2)} tok/s`);
        if (metrics.tokens > 0) addPill(`${metrics.tokens} tokens`);
        if (metrics.durationMs > 0) addPill(`${(metrics.durationMs / 1000).toFixed(2)} s`);
        if (metrics.stopReason) addPill(`Stop: ${metrics.stopReason}`);
        if (pills.childNodes.length > 0) wrap.appendChild(pills);
    }

    const actions = document.createElement('div');
    actions.className = 'msg-actions';
    if (role === 'assistant') {
        if (userPrompt) {
            actions.appendChild(makeActionBtn('Régénérer', ICON_REGEN, () => sendMessage(userPrompt)));
        }
        actions.appendChild(makeActionBtn('Lire à voix haute', ICON_SPEAK, () => speakReply(getText())));
        actions.appendChild(makeActionBtn('Copier', ICON_COPY, () => copyTextToClipboard(getText())));
        actions.appendChild(makeActionBtn('Supprimer', ICON_TRASH, () => entryEl.remove()));
    } else {
        actions.appendChild(makeActionBtn('Copier', ICON_COPY, () => copyTextToClipboard(getText())));
        actions.appendChild(makeActionBtn('Éditer et renvoyer', ICON_EDIT, () => {
            const inp = document.getElementById('chatInput');
            if (inp) {
                inp.value = getText();
                inp.focus();
            }
        }));
        actions.appendChild(makeActionBtn('Supprimer', ICON_TRASH, () => entryEl.remove()));
    }
    wrap.appendChild(actions);
    entryEl.appendChild(wrap);
}

function appendMessage(role, text, attachments = []) {
    markStageActive();
    bumpOverlayActivity();
    const stream = document.getElementById('transcriptStream');
    const entry = document.createElement('div');
    entry.className = `msg-entry ${role === 'user' ? 'msg-entry-user' : 'msg-entry-assistant'}`;
    const div = document.createElement('div');
    div.className = `msg-bubble ${role === 'user' ? 'msg-user' : 'msg-assistant'}`;
    if (Array.isArray(attachments) && attachments.length > 0) {
        const mediaWrap = document.createElement('div');
        mediaWrap.className = 'msg-attachments';
        for (const att of attachments) {
            if (att.kind === 'media' && String(att.mimeType || '').startsWith('image/') && att.dataBase64) {
                const img = document.createElement('img');
                img.className = 'msg-attachment-img';
                img.src = `data:${att.mimeType};base64,${att.dataBase64}`;
                img.alt = att.name || 'image';
                img.addEventListener('click', () => openImageLightbox(img.src, img.alt));
                mediaWrap.appendChild(img);
            } else {
                const tag = document.createElement('span');
                tag.className = 'msg-attachment-file';
                tag.textContent = att.name || 'document';
                mediaWrap.appendChild(tag);
            }
        }
        div.appendChild(mediaWrap);
    }
    const cleanTxt = String(text || '').trim();
    if (cleanTxt) {
        const p = document.createElement('span');
        p.textContent = cleanTxt;
        div.appendChild(p);
    }
    entry.appendChild(div);
    const getText = () => cleanTxt;
    div.addEventListener('contextmenu', (e) => openMessageContextMenu(e, { role, getText, entryEl: entry }));
    attachMessageFooter(entry, { role, getText });
    stream.appendChild(entry);
    scrollStreamSmooth();
    return div;
}

function appendTypingBubble() {
    markStageActive();
    const stream = document.getElementById('transcriptStream');
    const entry = document.createElement('div');
    entry.className = 'msg-entry msg-entry-assistant';
    const div = document.createElement('div');
    div.className = 'msg-bubble msg-assistant';
    const dots = document.createElement('span');
    dots.className = 'typing-dots';
    for (let i = 0; i < 3; i++) {
        dots.appendChild(document.createElement('span'));
    }
    div.appendChild(dots);
    entry.appendChild(div);
    stream.appendChild(entry);
    scrollStreamSmooth();
    return div;
}

function renderInlineMarkdown(parent, rawText) {
    const normalized = String(rawText || '').replace(/<br\s*\/?>/gi, '\n');
    const segments = normalized.split('\n');
    const tokenRe = /(\*\*[^*]+\*\*|\*[^*\n]+\*|`[^`]+`)/g;
    segments.forEach((seg, sIdx) => {
        if (sIdx > 0) parent.appendChild(document.createElement('br'));
        let lastIdx = 0;
        let match;
        tokenRe.lastIndex = 0;
        while ((match = tokenRe.exec(seg)) !== null) {
            if (match.index > lastIdx) {
                parent.appendChild(document.createTextNode(seg.slice(lastIdx, match.index)));
            }
            const tok = match[0];
            if (tok.startsWith('**') && tok.endsWith('**')) {
                const strong = document.createElement('strong');
                strong.textContent = tok.slice(2, -2);
                parent.appendChild(strong);
            } else if (tok.startsWith('*') && tok.endsWith('*')) {
                const em = document.createElement('em');
                em.textContent = tok.slice(1, -1);
                parent.appendChild(em);
            } else if (tok.startsWith('`') && tok.endsWith('`')) {
                const code = document.createElement('code');
                code.className = 'md-inline-code';
                code.textContent = tok.slice(1, -1);
                parent.appendChild(code);
            }
            lastIdx = tokenRe.lastIndex;
        }
        if (lastIdx < seg.length) {
            parent.appendChild(document.createTextNode(seg.slice(lastIdx)));
        }
    });
}

function parseTableRow(line) {
    return String(line || '')
        .trim()
        .replace(/^\|/, '')
        .replace(/\|$/, '')
        .split('|')
        .map(c => c.trim());
}

function isTableSeparatorLine(line) {
    const trimmed = String(line || '').trim();
    return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function renderSafeMarkdown(container, rawText) {
    container.textContent = '';
    const lines = String(rawText || '').replace(/\r\n/g, '\n').split('\n');
    let i = 0;
    let paraLines = [];

    const flushPara = () => {
        if (paraLines.length === 0) return;
        const p = document.createElement('div');
        p.className = 'md-para';
        renderInlineMarkdown(p, paraLines.join('\n').replace(/^\s*[-*]\s+/gm, '• '));
        container.appendChild(p);
        paraLines = [];
    };

    while (i < lines.length) {
        const line = lines[i];
        const trimmed = line.trim();

        // Bloc de code ```
        if (trimmed.startsWith('```')) {
            flushPara();
            const codeLines = [];
            i++;
            while (i < lines.length && !lines[i].trim().startsWith('```')) {
                codeLines.push(lines[i]);
                i++;
            }
            i++;
            const pre = document.createElement('pre');
            pre.className = 'md-code-block';
            const code = document.createElement('code');
            code.textContent = codeLines.join('\n');
            pre.appendChild(code);
            container.appendChild(pre);
            continue;
        }

        // Tableau Markdown (ligne avec | suivie d'un separateur |---|)
        if (trimmed.includes('|') && i + 1 < lines.length && isTableSeparatorLine(lines[i + 1])) {
            flushPara();
            const headers = parseTableRow(line);
            i += 2;
            const rows = [];
            while (i < lines.length && lines[i].trim().includes('|') && !lines[i].trim().startsWith('```')) {
                const rowCells = parseTableRow(lines[i]);
                if (rowCells.some(Boolean)) rows.push(rowCells);
                i++;
            }
            const wrap = document.createElement('div');
            wrap.className = 'md-table-wrap';
            const table = document.createElement('table');
            table.className = 'md-table';
            const thead = document.createElement('thead');
            const trH = document.createElement('tr');
            for (const h of headers) {
                const th = document.createElement('th');
                renderInlineMarkdown(th, h);
                trH.appendChild(th);
            }
            thead.appendChild(trH);
            table.appendChild(thead);

            const tbody = document.createElement('tbody');
            for (const r of rows) {
                const tr = document.createElement('tr');
                for (let c = 0; c < headers.length; c++) {
                    const td = document.createElement('td');
                    renderInlineMarkdown(td, r[c] || '');
                    tr.appendChild(td);
                }
                tbody.appendChild(tr);
            }
            table.appendChild(tbody);
            wrap.appendChild(table);
            container.appendChild(wrap);
            continue;
        }

        // Titres Markdown (#, ##, ###)
        const hMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
        if (hMatch) {
            flushPara();
            const hEl = document.createElement('div');
            hEl.className = `md-heading md-h${hMatch[1].length}`;
            renderInlineMarkdown(hEl, hMatch[2]);
            container.appendChild(hEl);
            i++;
            continue;
        }

        if (!trimmed) {
            flushPara();
            i++;
            continue;
        }

        paraLines.push(line);
        i++;
    }
    flushPara();
}

function revealTextSmoothly(bubble, fullText) {
    const text = String(fullText || '');
    bubble.textContent = '';
    if (text.length <= 24) {
        renderSafeMarkdown(bubble, text);
        scrollStreamSmooth();
        return;
    }
    let idx = 0;
    const step = Math.max(3, Math.ceil(text.length / 45));
    const tick = () => {
        idx = Math.min(text.length, idx + step);
        if (idx >= text.length) {
            renderSafeMarkdown(bubble, text);
        } else {
            bubble.textContent = text.slice(0, idx).replace(/^\s*\*\s+/gm, '• ').replace(/\*/g, '');
        }
        scrollStreamSmooth();
        if (idx < text.length) {
            window.requestAnimationFrame(tick);
        }
    };
    window.requestAnimationFrame(tick);
}

async function loadHealth() {
    const statusText = document.getElementById('statusText');
    const mcpList = document.getElementById('mcpList');
    const skillsList = document.getElementById('skillsList');
    const providerSelect = document.getElementById('providerSelect');

    if (window.TrancheMobile?.isNative?.()) {
        const localSt = await window.TrancheMobile.getLocalModelStatus();
        const isOff = typeof navigator !== 'undefined' && navigator.onLine === false;
        if (statusText) {
            statusText.textContent = isOff
                ? 'Mode hors ligne'
                : (localSt.ready ? 'Autonome · IA locale prête' : 'Autonome (En ligne)');
        }
        if (providerSelect) providerSelect.value = getSessionKey('provider') || 'auto';
        const modeSelect = document.getElementById('taskModeSelect');
        if (modeSelect) modeSelect.value = getSessionKey('task_mode') || 'auto';
        if (mcpList) {
            mcpList.textContent = '';
            const li = document.createElement('li');
            li.textContent = localSt.ready
                ? `IA Embarquée : ${localSt.modelName}`
                : 'IA Embarquée : prête au premier usage hors ligne';
            mcpList.appendChild(li);
        }
        if (skillsList) {
            skillsList.textContent = '';
            ['Recherche Web', 'Analyse Photos & PDF', 'Voix Gemini'].forEach(label => {
                const li = document.createElement('li');
                li.textContent = `Skill : ${label}`;
                skillsList.appendChild(li);
            });
        }
        return;
    }

    try {
        const res = await fetch('/api/health');
        const data = await res.json();
        if (!data.success) {
            statusText.textContent = 'Hors ligne';
            return;
        }
        const savedProvider = getSessionKey('provider');
        const localOnline = Boolean(data.llm?.localStatus?.online);
        const localModel = data.llm?.localStatus?.model || '';
        const localTag = localOnline ? ' · IA locale active' : '';
        statusText.textContent = `${data.phase} - ${savedProvider || data.llm.requestedProvider}${localTag}`;
        if (providerSelect) {
            providerSelect.value = savedProvider || data.llm.requestedProvider || 'auto';
        }

        mcpList.textContent = '';
        if (data.gpu?.available) {
            const gpuItem = document.createElement('li');
            gpuItem.textContent = `GPU : ${data.gpu.name} (${data.gpu.freeMib} / ${data.gpu.totalMib} MiB libres)`;
            mcpList.appendChild(gpuItem);
        }
        const localItem = document.createElement('li');
        localItem.textContent = localOnline
            ? `IA Locale : Active (${localModel || 'LM Studio'})`
            : 'IA Locale : Hors ligne (LM Studio non detecte)';
        mcpList.appendChild(localItem);

        const vid = data.voice?.voiceId || {};
        const vidItem = document.createElement('li');
        vidItem.textContent = `Voice ID V1 : ${vid.enrolled ? 'Empreinte chiffree OK' : 'Non enrole'} (${vid.sidecarOnline ? 'Sidecar actif' : 'Sidecar Python a installer'})`;
        mcpList.appendChild(vidItem);

        const mcpItem = document.createElement('li');
        mcpItem.textContent = `MCP : ${data.mcp?.protocol || 'Actif'} (${(data.mcp?.exposedTools || []).length} outils)`;
        mcpList.appendChild(mcpItem);

        const voiceItem = document.createElement('li');
        voiceItem.textContent = `Azure Speech : ${data.voice?.azureSpeechConfigured ? 'Configure' : 'Cle manquante'}`;
        mcpList.appendChild(voiceItem);

        const autoItem = document.createElement('li');
        autoItem.textContent = `Mode autonome : ${data.autonomous?.activeTasks || 0} taches actives, ${data.autonomous?.pendingApprovals || 0} approbations`;
        mcpList.appendChild(autoItem);

        skillsList.textContent = '';
        for (const s of data.skills || []) {
            const li = document.createElement('li');
            li.textContent = `${s.name} (${s.phase}) : ${s.status}`;
            skillsList.appendChild(li);
        }
    } catch (_) {
        statusText.textContent = 'Gateway indisponible';
    }
}

const ninjaState = {
    present: false,
    isLog: false,
    x: 0,
    y: 0,
    dragging: false,
    dragMoved: false,
    clickCount: 0,
    clickTimer: null,
    toastTimer: null,
    shadowTimer: null,
    idleTimer: null,
    peekTimer: null,
    roamTimer: null
};

const IDLE_KAWARIMI_MS = 35000;

function getRoamBounds() {
    const wrap = document.getElementById('avatarWrap');
    const arena = document.getElementById('avatarArena');
    if (!wrap || !arena) return { minX: -120, maxX: 120, minY: -40, maxY: 120 };
    const aRect = arena.getBoundingClientRect();
    const w = wrap.offsetWidth || 140;
    const h = wrap.offsetHeight || 140;
    const centerX = aRect.left + aRect.width / 2;
    const centerY = aRect.top + aRect.height / 2;
    const marginX = w / 2 + 20;
    const marginTop = h / 2 + 64;
    const marginBottom = h / 2 + 88;
    return {
        minX: marginX - centerX,
        maxX: window.innerWidth - marginX - centerX,
        minY: marginTop - centerY,
        maxY: window.innerHeight - marginBottom - centerY
    };
}

function setNinjaPosition(x, y, instant = false) {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    const b = getRoamBounds();
    const clampedX = Math.max(b.minX, Math.min(b.maxX, x));
    const clampedY = Math.max(b.minY, Math.min(b.maxY, y));
    ninjaState.x = clampedX;
    ninjaState.y = clampedY;
    if (instant) {
        wrap.classList.add('teleport-snap');
        wrap.style.setProperty('--nx', `${Math.round(clampedX)}px`);
        wrap.style.setProperty('--ny', `${Math.round(clampedY)}px`);
        void wrap.offsetWidth;
        wrap.classList.remove('teleport-snap');
    } else {
        wrap.style.setProperty('--nx', `${Math.round(clampedX)}px`);
        wrap.style.setProperty('--ny', `${Math.round(clampedY)}px`);
    }
}

function stopNinjaRoam() {
    clearTimeout(ninjaState.roamTimer);
    ninjaState.roamTimer = null;
}

function scheduleNextRoam() {
    stopNinjaRoam();
    if (!ninjaState.present || ninjaState.isLog || ninjaState.dragging) return;
    const delay = 4500 + Math.floor(Math.random() * 3500);
    ninjaState.roamTimer = setTimeout(() => {
        if (!ninjaState.present || ninjaState.isLog || ninjaState.dragging || state.listening) {
            scheduleNextRoam();
            return;
        }
        const b = getRoamBounds();
        const targetX = b.minX + Math.random() * Math.max(10, b.maxX - b.minX);
        const targetY = b.minY + Math.random() * Math.max(10, Math.min(b.maxY - b.minY, 220));
        if (Math.random() < 0.25) {
            triggerNinjutsuVanish();
            setTimeout(() => {
                setNinjaPosition(targetX, targetY, true);
                triggerNinjutsuAppear();
                scheduleNextRoam();
            }, 460);
        } else {
            setNinjaPosition(targetX, targetY, false);
            scheduleNextRoam();
        }
    }, delay);
}

function triggerNinjaDizzy() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    if (!ninjaState.present || ninjaState.isLog) {
        summonNinja(false);
    }
    if (wrap.classList.contains('dizzy-mode')) return;
    stopNinjaRoam();
    wrap.classList.remove('charging', 'vanishing', 'reappearing', 'spin-jutsu');
    wrap.classList.add('dizzy-mode');
    const lines = [
        'Oula... j ai le tournis !',
        'Doucement, mon chapeau tourne !',
        'Malaise ninja...'
    ];
    showNinjaToast(lines[Math.floor(Math.random() * lines.length)]);
    setTimeout(() => {
        wrap.classList.remove('dizzy-mode');
        triggerNinjutsuAppear();
        showNinjaToast('Ca va mieux !');
        resetIdleKawarimiTimer();
        scheduleNextRoam();
    }, 3200);
}

const ninjaPhysics = {
    active: false,
    vx: 0,
    vy: 0,
    gx: 0,
    gy: 0.55,
    angle: 0,
    angularVel: 0,
    curveAccel: 0,
    rafId: null,
    bonkCooldown: 0,
    calmFrames: 0
};

function setNinjaSpinAngle(deg) {
    ninjaPhysics.angle = deg;
    const img = document.getElementById('ninjaAvatar');
    if (img) {
        img.style.transform = Math.abs(deg) > 0.1 ? `rotate(${deg.toFixed(1)}deg)` : '';
    }
}

function triggerBonkEffect() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    const now = Date.now();
    if (now - ninjaPhysics.bonkCooldown < 380) return;
    ninjaPhysics.bonkCooldown = now;
    if (window.TrancheSFX) window.TrancheSFX.playBonk();
    wrap.classList.remove('bonk-impact');
    void wrap.offsetWidth;
    wrap.classList.add('bonk-impact');
    setTimeout(() => wrap.classList.remove('bonk-impact'), 340);
    const lines = ['Bonk !', 'Aie ! L ecran !', 'Ouch, le bord !', 'Mon chapeau !'];
    showNinjaToast(lines[Math.floor(Math.random() * lines.length)]);
}

function stopPhysicsFall(recover = true) {
    ninjaPhysics.active = false;
    ninjaPhysics.curveAccel = 0;
    ninjaPhysics.angularVel = 0;
    if (ninjaPhysics.rafId) {
        cancelAnimationFrame(ninjaPhysics.rafId);
        ninjaPhysics.rafId = null;
    }
    const wrap = document.getElementById('avatarWrap');
    if (wrap) {
        wrap.classList.remove('physics-fall', 'dizzy-mode', 'curve-flight', 'curve-charging');
    }
    const img = document.getElementById('ninjaAvatar');
    if (img) {
        img.style.transition = 'transform 0.35s ease-out';
        setNinjaSpinAngle(0);
        setTimeout(() => { if (img) img.style.transition = ''; }, 360);
    }
    if (recover) {
        triggerNinjutsuAppear();
        showNinjaToast('Pfiou... ca va !');
        resetIdleKawarimiTimer();
        scheduleNextRoam();
    }
}

function startPhysicsFall(impulseX = 0, impulseY = 6, curveSpin = 0, initialAngularVel = null) {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    if (!ninjaState.present || ninjaState.isLog) {
        summonNinja(false);
    }
    stopNinjaRoam();
    wrap.classList.remove('charging', 'vanishing', 'reappearing', 'spin-jutsu', 'curve-charging', 'curve-flight');
    wrap.classList.add('physics-fall', 'dizzy-mode');

    const img = document.getElementById('ninjaAvatar');
    if (img) img.style.transition = '';

    ninjaPhysics.vx = Math.max(-34, Math.min(34, impulseX));
    ninjaPhysics.vy = Math.max(-34, Math.min(34, impulseY));
    ninjaPhysics.curveAccel = Math.max(-0.55, Math.min(0.55, curveSpin));
    if (typeof initialAngularVel === 'number' && !Number.isNaN(initialAngularVel)) {
        ninjaPhysics.angularVel = Math.max(-42, Math.min(42, initialAngularVel));
    } else if (Math.abs(curveSpin) > 0.05) {
        ninjaPhysics.angularVel = Math.sign(curveSpin) * Math.min(34, 14 + Math.abs(curveSpin) * 35);
    } else if (Math.abs(ninjaPhysics.angularVel) < 0.5) {
        ninjaPhysics.angularVel = Math.max(-18, Math.min(18, ninjaPhysics.vx * 0.65));
    }
    ninjaPhysics.calmFrames = 0;

    if (ninjaPhysics.active) return;
    ninjaPhysics.active = true;

    const step = () => {
        if (!ninjaPhysics.active || ninjaState.dragging) {
            ninjaPhysics.rafId = null;
            return;
        }
        const b = getRoamBounds();
        // Effet Magnus proportionnel a la vitesse de rotation
        const magnus = Math.max(-0.48, Math.min(0.48, ninjaPhysics.angularVel * 0.014));
        ninjaPhysics.vx = (ninjaPhysics.vx + ninjaPhysics.gx + ninjaPhysics.curveAccel + magnus) * 0.986;
        ninjaPhysics.vy = (ninjaPhysics.vy + ninjaPhysics.gy) * 0.986;
        ninjaPhysics.curveAccel *= 0.975;
        ninjaPhysics.angularVel *= 0.992;

        let nx = ninjaState.x + ninjaPhysics.vx;
        let ny = ninjaState.y + ninjaPhysics.vy;
        let hitWall = false;

        if (nx <= b.minX) {
            nx = b.minX;
            if (Math.abs(ninjaPhysics.vx) > 3.5) hitWall = true;
            ninjaPhysics.vx = Math.abs(ninjaPhysics.vx) * 0.62;
            ninjaPhysics.vy += ninjaPhysics.angularVel * 0.14;
            ninjaPhysics.angularVel *= -0.78;
            ninjaPhysics.curveAccel *= -0.5;
        } else if (nx >= b.maxX) {
            nx = b.maxX;
            if (Math.abs(ninjaPhysics.vx) > 3.5) hitWall = true;
            ninjaPhysics.vx = -Math.abs(ninjaPhysics.vx) * 0.62;
            ninjaPhysics.vy -= ninjaPhysics.angularVel * 0.14;
            ninjaPhysics.angularVel *= -0.78;
            ninjaPhysics.curveAccel *= -0.5;
        }

        if (ny <= b.minY) {
            ny = b.minY;
            if (Math.abs(ninjaPhysics.vy) > 3.5) hitWall = true;
            ninjaPhysics.vy = Math.abs(ninjaPhysics.vy) * 0.62;
            ninjaPhysics.vx -= ninjaPhysics.angularVel * 0.16;
            ninjaPhysics.angularVel *= 0.85;
        } else if (ny >= b.maxY) {
            ny = b.maxY;
            if (Math.abs(ninjaPhysics.vy) > 3.5) hitWall = true;
            ninjaPhysics.vy = -Math.abs(ninjaPhysics.vy) * 0.58;
            // Frottement au sol : couplage roulement vitesse lineaire / rotation
            ninjaPhysics.vx = ninjaPhysics.vx * 0.86 + ninjaPhysics.angularVel * 0.18;
            ninjaPhysics.angularVel = ninjaPhysics.angularVel * 0.88 + ninjaPhysics.vx * 0.18;
        }

        if (hitWall) triggerBonkEffect();
        setNinjaPosition(nx, ny, true);
        setNinjaSpinAngle((ninjaPhysics.angle + ninjaPhysics.angularVel) % 360);

        const speed = Math.hypot(ninjaPhysics.vx, ninjaPhysics.vy);
        const spinSpeed = Math.abs(ninjaPhysics.angularVel);
        const atGravityEdge = (ninjaPhysics.gy >= 0 && ny >= b.maxY - 5)
            || (ninjaPhysics.gy < 0 && ny <= b.minY + 5)
            || (ninjaPhysics.gx > 0.45 && nx >= b.maxX - 5)
            || (ninjaPhysics.gx < -0.45 && nx <= b.minX + 5);
        if (atGravityEdge) {
            ninjaPhysics.angularVel *= 0.94;
        }
        if (speed < 0.7 && spinSpeed < 0.8 && atGravityEdge) {
            ninjaPhysics.calmFrames += 1;
        } else {
            ninjaPhysics.calmFrames = 0;
        }

        if (ninjaPhysics.calmFrames > 55) {
            stopPhysicsFall(true);
            return;
        }
        ninjaPhysics.rafId = requestAnimationFrame(step);
    };
    ninjaPhysics.rafId = requestAnimationFrame(step);
}

function initShakeDetection() {
    let lastShakeAt = 0;
    let lastTiltFallAt = 0;
    let hasMotionGravity = false;
    let wasTiltedOrFlipped = false;

    const applyGravityVector = (gx, gy) => {
        ninjaPhysics.gx = Math.max(-1.05, Math.min(1.05, gx));
        ninjaPhysics.gy = Math.max(-1.05, Math.min(1.05, gy));
        if (ninjaPhysics.active || ninjaState.dragging || !ninjaState.present || ninjaState.isLog) return;

        const now = Date.now();
        if (now - lastTiltFallAt < 500) return;
        const b = getRoamBounds();
        const upsideDown = ninjaPhysics.gy < -0.32 && ninjaState.y > b.minY + 24;
        const tiltedRight = ninjaPhysics.gx > 0.55 && ninjaState.x < b.maxX - 24;
        const tiltedLeft = ninjaPhysics.gx < -0.55 && ninjaState.x > b.minX + 24;
        const uprightFromCeiling = wasTiltedOrFlipped && ninjaPhysics.gy > 0.35 && ninjaState.y < b.maxY - 36;
        if (upsideDown || tiltedRight || tiltedLeft) {
            wasTiltedOrFlipped = true;
            lastTiltFallAt = now;
            startPhysicsFall(ninjaPhysics.gx * 2.6, ninjaPhysics.gy * 2.6);
        } else if (uprightFromCeiling) {
            wasTiltedOrFlipped = false;
            lastTiltFallAt = now;
            startPhysicsFall(ninjaPhysics.gx * 2.6, ninjaPhysics.gy * 2.6);
        }
    };

    // Gyroscope : oriente la gravite selon l inclinaison 360 deg du telephone
    window.addEventListener('deviceorientation', (e) => {
        if (hasMotionGravity) return;
        if (typeof e.gamma !== 'number' || typeof e.beta !== 'number') return;
        const rad = Math.PI / 180;
        const gx = Math.sin(e.gamma * rad) * 0.92;
        const gy = Math.sin(e.beta * rad) * 0.92;
        applyGravityVector(gx, gy);
    });

    // Accelerometre : gravite temps reel + secousses
    window.addEventListener('devicemotion', (e) => {
        const grav = e.accelerationIncludingGravity;
        if (grav && (typeof grav.x === 'number' || typeof grav.y === 'number')) {
            const gxRaw = Number(grav.x || 0);
            const gyRaw = Number(grav.y || 0);
            if (Math.abs(gxRaw) + Math.abs(gyRaw) > 0.2) {
                hasMotionGravity = true;
                applyGravityVector((-gxRaw / 9.8) * 0.95, (gyRaw / 9.8) * 0.95);
            }
        }

        const acc = e.acceleration || e.accelerationIncludingGravity;
        if (!acc) return;
        const ax = Number(acc.x || 0);
        const ay = Number(acc.y || 0);
        const az = Number(acc.z || 0);
        const mag = Math.abs(ax) + Math.abs(ay) + Math.abs(az);
        const threshold = e.acceleration ? 16 : 24;
        const now = Date.now();
        if (mag > threshold && now - lastShakeAt > 450) {
            lastShakeAt = now;
            startPhysicsFall(ax * 1.4, -ay * 1.4 + 4);
        }
    });

    // Demande de permission capteurs sur navigateurs mobiles qui l exigent
    const requestMotionPerms = () => {
        if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
            DeviceMotionEvent.requestPermission().catch(() => {});
        }
        if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') {
            DeviceOrientationEvent.requestPermission().catch(() => {});
        }
        window.removeEventListener('pointerdown', requestMotionPerms);
    };
    window.addEventListener('pointerdown', requestMotionPerms, { once: true });
}

function initNinjaDrag() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    let startClientX = 0;
    let startClientY = 0;
    let originX = 0;
    let originY = 0;
    let trail = [];
    let prevAngle = null;
    let spinAccum = 0;
    let spinDir = 0;
    let dragAngularVel = 0;
    let curveCharged = false;

    wrap.addEventListener('dragstart', (e) => e.preventDefault());

    wrap.addEventListener('pointerdown', (e) => {
        if (e.button === 0 || e.button === 2) e.preventDefault();
        if (!ninjaState.present) return;
        stopPhysicsFall(false);
        ninjaState.dragging = true;
        ninjaState.dragMoved = false;
        stopNinjaRoam();
        resetIdleKawarimiTimer();
        startClientX = e.clientX;
        startClientY = e.clientY;
        originX = ninjaState.x;
        originY = ninjaState.y;
        trail = [{ x: e.clientX, y: e.clientY, t: Date.now() }];
        prevAngle = null;
        spinAccum = 0;
        spinDir = 0;
        dragAngularVel = 0;
        curveCharged = false;
        wrap.classList.add('dragging');
        if (wrap.setPointerCapture) wrap.setPointerCapture(e.pointerId);
    });

    wrap.addEventListener('pointermove', (e) => {
        if (!ninjaState.dragging) return;
        const now = Date.now();
        const dx = e.clientX - startClientX;
        const dy = e.clientY - startClientY;
        if (Math.abs(dx) > 6 || Math.abs(dy) > 6) {
            ninjaState.dragMoved = true;
        }

        // Mesure la rotation circulaire facon Pokeball (Curveball)
        const last = trail[trail.length - 1];
        const vxStep = e.clientX - last.x;
        const vyStep = e.clientY - last.y;
        if (Math.hypot(vxStep, vyStep) > 6) {
            const angle = Math.atan2(vyStep, vxStep);
            if (prevAngle !== null) {
                let delta = angle - prevAngle;
                if (delta > Math.PI) delta -= Math.PI * 2;
                if (delta < -Math.PI) delta += Math.PI * 2;
                spinAccum += delta;
                const degDelta = (delta * 180) / Math.PI;
                dragAngularVel = dragAngularVel * 0.55 + degDelta * 0.45;
                setNinjaSpinAngle((ninjaPhysics.angle + degDelta * 1.15) % 360);
                if (Math.abs(spinAccum) > 3.2 && !curveCharged) {
                    curveCharged = true;
                    spinDir = spinAccum > 0 ? 1 : -1;
                    wrap.classList.add('curve-charging');
                    if (window.TrancheSFX) window.TrancheSFX.playShuriken();
                    showNinjaToast('Effet Curveball charge !');
                }
            }
            prevAngle = angle;
        }

        trail.push({ x: e.clientX, y: e.clientY, t: now });
        while (trail.length > 8 || (trail.length > 2 && now - trail[0].t > 120)) {
            trail.shift();
        }
        setNinjaPosition(originX + dx, originY + dy, true);
    });

    const endDrag = (e) => {
        if (!ninjaState.dragging) return;
        ninjaState.dragging = false;
        wrap.classList.remove('dragging', 'curve-charging');
        if (wrap.releasePointerCapture && e.pointerId !== undefined) {
            try { wrap.releasePointerCapture(e.pointerId); } catch (_) { /* ignore */ }
        }

        const first = trail[0];
        const last = trail[trail.length - 1];
        const dt = Math.max(16, (last?.t || 0) - (first?.t || 0));
        const releaseVx = first && last ? ((last.x - first.x) / dt) * 18 : 0;
        const releaseVy = first && last ? ((last.y - first.y) / dt) * 18 : 0;
        const launchSpeed = Math.hypot(releaseVx, releaseVy);

        const hasSpin = curveCharged || Math.abs(spinAccum) > 1.6 || Math.abs(dragAngularVel) > 5;
        if (ninjaState.dragMoved && (launchSpeed > 4.2 || hasSpin)) {
            const effectiveDir = spinDir || (dragAngularVel >= 0 ? 1 : -1);
            const curveForce = curveCharged ? effectiveDir * 0.36 : 0;
            const releaseAngularVel = hasSpin
                ? Math.max(-38, Math.min(38, dragAngularVel * 1.35 + (curveCharged ? effectiveDir * 14 : 0)))
                : Math.max(-18, Math.min(18, releaseVx * 0.7));
            if (window.TrancheSFX) window.TrancheSFX.playShuriken();
            showNinjaToast(curveCharged ? 'Lancer Curveball !' : 'Lancer Ninja !');
            startPhysicsFall(releaseVx, releaseVy, curveForce, releaseAngularVel);
            setTimeout(() => { ninjaState.dragMoved = false; }, 120);
            return;
        }

        if (ninjaState.dragMoved) {
            setNinjaSpinAngle(0);
            const dragLines = ['Hop !', 'Bien pose ici.', 'Position ninja verrouillee.'];
            showNinjaToast(dragLines[Math.floor(Math.random() * dragLines.length)]);
            setTimeout(() => { ninjaState.dragMoved = false; }, 120);
        }
        resetIdleKawarimiTimer();
        scheduleNextRoam();
    };

    wrap.addEventListener('pointerup', endDrag);
    wrap.addEventListener('pointercancel', endDrag);
}

function hidePeekingNinja() {
    clearTimeout(ninjaState.peekTimer);
    const peek = document.getElementById('ninjaPeek');
    if (peek) peek.classList.remove('peeking');
}

function resetIdleKawarimiTimer() {
    clearTimeout(ninjaState.idleTimer);
    if (!ninjaState.present) return;
    ninjaState.idleTimer = setTimeout(() => {
        if (ninjaState.present && !state.listening) {
            triggerKawarimiLog();
        }
    }, IDLE_KAWARIMI_MS);
}

function triggerKawarimiLog() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap || !ninjaState.present) return;
    stopNinjaRoam();
    ninjaState.isLog = true;
    setNinjaPosition(0, 0, false);
    wrap.classList.remove('charging', 'vanishing', 'reappearing', 'spin-jutsu', 'hidden-offscreen');
    void wrap.offsetWidth;
    wrap.classList.add('kawarimi-mode');
    if (window.TrancheSFX) {
        window.TrancheSFX.playPoof();
        window.TrancheSFX.playLogDrop();
    }
    showNinjaToast('Kawarimi no Jutsu...');
    clearTimeout(ninjaState.peekTimer);
    ninjaState.peekTimer = setTimeout(() => {
        if (ninjaState.isLog) {
            const peek = document.getElementById('ninjaPeek');
            if (peek) peek.classList.add('peeking');
        }
    }, 1200);
}

function summonNinja(announce = false) {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    const wasHiddenOrLog = !ninjaState.present || ninjaState.isLog;
    ninjaState.present = true;
    ninjaState.isLog = false;
    hidePeekingNinja();
    wrap.classList.remove('hidden-offscreen', 'kawarimi-mode', 'charging', 'vanishing');
    if (wasHiddenOrLog) {
        setNinjaPosition(0, 0, true);
        void wrap.offsetWidth;
        wrap.classList.add('reappearing');
        setTimeout(() => wrap.classList.remove('reappearing'), 680);
        if (announce) showNinjaToast('Poof ! Me voila.');
    }
    resetIdleKawarimiTimer();
    scheduleNextRoam();
}

function showNinjaToast(message) {
    const toast = document.getElementById('ninjaToast');
    if (!toast) return;
    toast.textContent = String(message || '');
    toast.classList.add('visible');
    clearTimeout(ninjaState.toastTimer);
    ninjaState.toastTimer = setTimeout(() => {
        toast.classList.remove('visible');
    }, 2400);
}

function triggerNinjutsuVanish() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    wrap.classList.remove('reappearing', 'spin-jutsu');
    wrap.classList.add('charging');
    setTimeout(() => {
        wrap.classList.remove('charging');
        wrap.classList.add('vanishing');
        if (window.TrancheSFX) window.TrancheSFX.playPoof();
    }, 220);
}

function triggerNinjutsuAppear() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    wrap.classList.remove('charging', 'vanishing');
    void wrap.offsetWidth;
    wrap.classList.add('reappearing');
    if (window.TrancheSFX) window.TrancheSFX.playPoof();
    setTimeout(() => wrap.classList.remove('reappearing'), 680);
}

function triggerKageBunshin() {
    const arena = document.getElementById('avatarArena');
    if (!arena) return;
    triggerNinjutsuVanish();
    showNinjaToast('Kage Bunshin no Jutsu !');
    setTimeout(() => {
        triggerNinjutsuAppear();
        arena.classList.add('clones-active');
        setTimeout(() => arena.classList.remove('clones-active'), 2200);
    }, 440);
}

function triggerShadowMode() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    wrap.classList.add('shadow-mode');
    triggerKageBunshin();
    showNinjaToast('Mode Ombre active !');
    clearTimeout(ninjaState.shadowTimer);
    ninjaState.shadowTimer = setTimeout(() => {
        wrap.classList.remove('shadow-mode');
    }, 6000);
}

function triggerShurikenSpin() {
    const wrap = document.getElementById('avatarWrap');
    if (!wrap) return;
    wrap.classList.remove('spin-jutsu');
    void wrap.offsetWidth;
    wrap.classList.add('spin-jutsu');
    if (window.TrancheSFX) window.TrancheSFX.playShuriken();
    showNinjaToast('Tourbillon Shuriken !');
    setTimeout(() => wrap.classList.remove('spin-jutsu'), 700);
}

function playNinjutsuPoof() {
    if (ninjaState.dragMoved) return;
    if (!ninjaState.present || ninjaState.isLog) {
        summonNinja(true);
        return;
    }
    resetIdleKawarimiTimer();
    ninjaState.clickCount += 1;
    clearTimeout(ninjaState.clickTimer);
    ninjaState.clickTimer = setTimeout(() => {
        ninjaState.clickCount = 0;
    }, 1500);

    if (ninjaState.clickCount >= 5) {
        ninjaState.clickCount = 0;
        triggerShadowMode();
        return;
    }
    if (ninjaState.clickCount === 3) {
        triggerKageBunshin();
        return;
    }

    const lines = ['Poof !', 'Technique de l ombre.', 'Present, maitre.', 'Disparition ninja.'];
    showNinjaToast(lines[Math.floor(Math.random() * lines.length)]);
    triggerNinjutsuVanish();
    setTimeout(() => triggerNinjutsuAppear(), 540);
}

async function sendMessage(text) {
    const clean = String(text || '').trim();
    const attached = state.pendingAttachments.slice(0, 3);
    if (!clean && attached.length === 0) return;

    const attachLabel = attached.map(a => a.name).join(', ');
    const promptToSend = clean || 'Analyse ces pieces jointes de facon claire et factuelle. Utilise le contexte precedent uniquement s il y a un lien evident.';
    const historyUserText = attachLabel ? `${promptToSend} [Pieces jointes : ${attachLabel}]` : promptToSend;

    state.pendingAttachments = [];
    renderAttachmentChips();

    summonNinja(false);
    appendMessage('user', clean, attached);

    const horizon = document.getElementById('voiceHorizon');
    const sendBtn = document.getElementById('sendBtn');
    const typingBubble = appendTypingBubble();
    const reqStartedAt = performance.now();
    triggerNinjutsuVanish();
    const taskMode = document.getElementById('taskModeSelect')?.value || 'auto';
    const isHardQuery = taskMode === 'reasoning' || promptToSend.length > 420 || /\b(code|architecture|analyse|debug|algorithme|sql|audit|securite)\b/i.test(promptToSend);
    setHudState(isHardQuery ? 'thinking-hard' : 'thinking');
    if (sendBtn) sendBtn.disabled = true;

    try {
        let data;
        const useMobileAutonomous = window.TrancheMobile?.isNative?.()
            || (typeof navigator !== 'undefined' && navigator.onLine === false);
        if (useMobileAutonomous && window.TrancheMobile) {
            data = await window.TrancheMobile.sendAutonomous({
                message: promptToSend,
                history: state.history.slice(-12),
                attachments: attached,
                taskMode
            });
        } else {
            const res = await fetch('/api/chat', {
                method: 'POST',
                headers: buildAuthHeaders(),
                body: JSON.stringify({
                    message: promptToSend,
                    history: state.history.slice(-12),
                    taskMode,
                    sessionId: state.sessionId || undefined,
                    attachments: attached
                })
            });
            data = await res.json();
        }
        if (!data.success) {
            setHudState('idle');
            const errText = String(data.error || 'Erreur de réponse.');
            state.history.push(
                { role: 'user', content: historyUserText },
                { role: 'assistant', content: errText }
            );
            if (state.history.length > 12) {
                state.history = state.history.slice(-12);
            }
            revealTextSmoothly(typingBubble, errText);
            return;
        }
        if (Array.isArray(data.toolTrace) && data.toolTrace.length > 0) {
            setHudState('tool-lock', 1800);
        } else {
            setHudState('wake', 850);
        }
        if (data.routing?.vramOffloaded) {
            showNinjaToast('VRAM 12 Go saturée : bascule Cloud active.');
        }
        state.history.push(
            { role: 'user', content: historyUserText },
            { role: 'assistant', content: String(data.reply || '') }
        );
        if (state.history.length > 12) {
            state.history = state.history.slice(-12);
        }
        revealTextSmoothly(typingBubble, data.reply);
        const elapsedMs = Math.max(1, Math.round(performance.now() - reqStartedAt));
        const replyStr = String(data.reply || '');
        const metrics = data.metrics || {
            model: data.provider || '',
            tokens: Math.max(1, Math.round(replyStr.length / 4)),
            durationMs: elapsedMs,
            tokPerSec: Number(((Math.max(1, Math.round(replyStr.length / 4)) * 1000) / elapsedMs).toFixed(2)),
            stopReason: ''
        };
        const entryEl = typingBubble.closest('.msg-entry') || typingBubble.parentElement;
        if (entryEl) {
            const getReplyText = () => replyStr;
            typingBubble.addEventListener('contextmenu', (e) => openMessageContextMenu(e, {
                role: 'assistant',
                getText: getReplyText,
                entryEl,
                userPrompt: clean
            }));
            attachMessageFooter(entryEl, {
                role: 'assistant',
                getText: getReplyText,
                userPrompt: clean,
                metrics
            });
        }
        speakReply(data.reply);
    } catch (err) {
        revealTextSmoothly(typingBubble, `Impossible de joindre Tranche AI (${err?.message || 'réseau'}).`);
    } finally {
        triggerNinjutsuAppear();
        resetIdleKawarimiTimer();
        if (horizon && !state.listening) horizon.classList.remove('listening');
        if (sendBtn) sendBtn.disabled = false;
    }
}

function toggleVoice() {
    const horizon = document.getElementById('voiceHorizon');
    const btn = document.getElementById('micOrbBtn');
    if (getNativeSpeechPlugin()) {
        toggleNativeVoice(horizon, btn);
        return;
    }
    const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;

    if (!SpeechRec) {
        toggleMobileAudioMic(horizon, btn);
        return;
    }

    if (state.listening && state.recognition) {
        state.recognition.stop();
        return;
    }

    // Met en pause la veille continue pour eviter un conflit micro sur Chrome
    const resumeWakeAfter = state.wakeEnabled;
    if (state.wakeRecognition) {
        state.wakeEnabled = false;
        try { state.wakeRecognition.stop(); } catch (_) { /* ignore */ }
        state.wakeRecognition = null;
    }

    const rec = new SpeechRec();
    rec.lang = 'fr-FR';
    rec.continuous = true;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    let finalTranscript = '';
    let latestTranscript = '';
    let silenceTimer = null;
    const armSilenceStop = () => {
        if (silenceTimer) clearTimeout(silenceTimer);
        silenceTimer = setTimeout(() => {
            try { rec.stop(); } catch (_) { /* ignore */ }
        }, 2800);
    };

    rec.onstart = () => {
        state.listening = true;
        horizon.classList.add('listening');
        btn.setAttribute('aria-pressed', 'true');
        startMicWaveVisualizer();
        showNinjaToast('Parle maintenant...');
        silenceTimer = setTimeout(() => {
            try { rec.stop(); } catch (_) { /* ignore */ }
        }, 6500);
    };

    rec.onend = () => {
        if (silenceTimer) { clearTimeout(silenceTimer); silenceTimer = null; }
        state.listening = false;
        horizon.classList.remove('listening');
        btn.setAttribute('aria-pressed', 'false');
        stopWaveVisualizer();
        const toSend = (finalTranscript || latestTranscript).trim();
        if (toSend) sendMessage(toSend);
        if (resumeWakeAfter) {
            setTimeout(() => startWakeWordListener(), 300);
        }
    };

    rec.onresult = (event) => {
        armSilenceStop();
        let finals = '';
        let interims = '';
        for (let i = 0; i < event.results.length; i++) {
            const res = event.results[i];
            const txt = String(res[0]?.transcript || '').trim();
            if (!txt) continue;
            if (res.isFinal) finals += (finals ? ' ' : '') + txt;
            else interims += (interims ? ' ' : '') + txt;
        }
        if (finals) finalTranscript = finals;
        latestTranscript = [finals, interims].filter(Boolean).join(' ').trim();
    };

    state.recognition = rec;
    rec.start();
}

let mobileMicSession = null;

async function toggleMobileAudioMic(horizon, btn) {
    if (mobileMicSession) {
        const sess = mobileMicSession;
        mobileMicSession = null;
        state.listening = false;
        if (horizon) horizon.classList.remove('listening');
        if (btn) btn.setAttribute('aria-pressed', 'false');
        stopWaveVisualizer();
        try { sess.proc.disconnect(); } catch (_) {}
        try { sess.src.disconnect(); } catch (_) {}
        try { sess.stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        try { await sess.ctx.close(); } catch (_) {}
        const total = sess.chunks.reduce((acc, c) => acc + c.length, 0);
        if (total < sess.sampleRate * 0.35) {
            showNinjaToast('Audio trop court.');
            return;
        }
        const merged = new Float32Array(total);
        let pos = 0;
        for (const c of sess.chunks) { merged.set(c, pos); pos += c.length; }
        const wavB64 = encodeWavMono16k(merged, sess.sampleRate);
        state.pendingAttachments = [{ kind: 'media', name: 'message_vocal.wav', mimeType: 'audio/wav', dataBase64: wavB64 }];
        sendMessage('Écoute ce message vocal et réponds-y directement en français.');
        return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
        showNinjaToast('Micro indisponible sur cet appareil.');
        return;
    }
    try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const Ctx = window.AudioContext || window.webkitAudioContext;
        const ctx = new Ctx();
        if (ctx.state === 'suspended') await ctx.resume();
        const src = ctx.createMediaStreamSource(stream);
        const proc = ctx.createScriptProcessor(4096, 1, 1);
        const chunks = [];
        proc.onaudioprocess = (e) => {
            chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
        };
        src.connect(proc);
        proc.connect(ctx.destination);
        mobileMicSession = { stream, ctx, src, proc, chunks, sampleRate: ctx.sampleRate };
        state.listening = true;
        if (horizon) horizon.classList.add('listening');
        if (btn) btn.setAttribute('aria-pressed', 'true');
        startMicWaveVisualizer();
        showNinjaToast('Parlez, puis appuyez sur le micro pour envoyer.');
    } catch (_) {
        showNinjaToast('Autorisez l\'accès au micro dans les paramètres Android.');
    }
}

function toggleDrawer(open) {
    const drawer = document.getElementById('settingsDrawer');
    const backdrop = document.getElementById('drawerBackdrop');
    drawer.classList.toggle('open', Boolean(open));
    backdrop.classList.toggle('open', Boolean(open));
    drawer.setAttribute('aria-hidden', open ? 'false' : 'true');
    backdrop.setAttribute('aria-hidden', open ? 'false' : 'true');
}

function restoreKeyInputs() {
    const gwEl = document.getElementById('keyGatewayToken');
    if (gwEl) gwEl.value = getSessionKey('gateway_token');
    document.getElementById('keyDeepSeek').value = getSessionKey('deepseek');
    document.getElementById('keyGroq').value = getSessionKey('groq');
    document.getElementById('keyGemini').value = getSessionKey('gemini');
    const antEl = document.getElementById('keyAnthropic');
    if (antEl) antEl.value = getSessionKey('anthropic');
    document.getElementById('keyNotion').value = getSessionKey('notion');
    document.getElementById('keyAzureSpeech').value = getSessionKey('azure_speech');
    document.getElementById('regionAzureSpeech').value = getSessionKey('azure_region');
    document.getElementById('autoSpeakSelect').value = getSessionKey('auto_speak') || 'on';
    const wakeSaved = getSessionKey('wake_word') || 'on';
    const wakeSelect = document.getElementById('wakeWordSelect');
    if (wakeSelect) wakeSelect.value = wakeSaved;
    const sfxSaved = getSessionKey('sfx_enabled') || 'on';
    const sfxSelect = document.getElementById('sfxSelect');
    if (sfxSelect) sfxSelect.value = sfxSaved;
    if (window.TrancheSFX) window.TrancheSFX.setEnabled(sfxSaved !== 'off');
    const vidEl = document.getElementById('voiceIdEnforceSelect');
    if (vidEl) vidEl.value = getSessionKey('voice_id_enforce') || 'off';
}

function encodeWavMono16k(samples, sampleRate) {
    const targetRate = 16000;
    const ratio = sampleRate / targetRate;
    const outLen = Math.floor(samples.length / ratio);
    const pcm16 = new Int16Array(outLen);
    for (let i = 0; i < outLen; i++) {
        const pos = i * ratio;
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const s0 = samples[idx] || 0;
        const s1 = samples[idx + 1] !== undefined ? samples[idx + 1] : s0;
        const s = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
        pcm16[i] = s < 0 ? s * 0x8000 : s * 0x7FFF;
    }
    const buffer = new ArrayBuffer(44 + pcm16.length * 2);
    const view = new DataView(buffer);
    const writeStr = (off, str) => {
        for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
    };
    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + pcm16.length * 2, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, targetRate, true);
    view.setUint32(28, targetRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, pcm16.length * 2, true);
    let offset = 44;
    for (let i = 0; i < pcm16.length; i++, offset += 2) {
        view.setInt16(offset, pcm16[i], true);
    }
    const bytes = new Uint8Array(buffer);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
}

async function recordWavSampleBase64(durationMs = 3200) {
    const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
        }
    });
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    const src = ctx.createMediaStreamSource(stream);
    const proc = ctx.createScriptProcessor(4096, 1, 1);
    const chunks = [];
    proc.onaudioprocess = (e) => {
        chunks.push(new Float32Array(e.inputBuffer.getChannelData(0)));
    };
    src.connect(proc);
    proc.connect(ctx.destination);
    await new Promise(r => setTimeout(r, durationMs));
    proc.disconnect();
    src.disconnect();
    stream.getTracks().forEach(t => t.stop());
    const sr = ctx.sampleRate;
    await ctx.close();
    const total = chunks.reduce((acc, c) => acc + c.length, 0);
    const merged = new Float32Array(total);
    let pos = 0;
    for (const c of chunks) {
        merged.set(c, pos);
        pos += c.length;
    }
    return encodeWavMono16k(merged, sr);
}

async function handleEnrollVoiceId() {
    const btn = document.getElementById('enrollVoiceIdBtn');
    if (!btn) return;
    btn.disabled = true;
    btn.textContent = 'Parlez pendant 3 secondes...';
    showNinjaToast('Dis : Bonjour Tranche AI, reconnais ma voix.');
    try {
        const wavB64 = await recordWavSampleBase64(3200);
        const res = await fetch('/api/voice/voice-id/enroll', {
            method: 'POST',
            headers: buildAuthHeaders(),
            body: JSON.stringify({ audioBase64: wavB64, mimeType: 'audio/wav' })
        });
        const data = await res.json();
        if (!data.success) {
            showNinjaToast(data.error || 'Echec enrollement Voice ID.');
            return;
        }
        setSessionKey('voice_id_enforce', 'on');
        const vidEl = document.getElementById('voiceIdEnforceSelect');
        if (vidEl) vidEl.value = 'on';
        await loadHealth();
        showNinjaToast('Empreinte vocale chiffree avec succes !');
    } catch (_) {
        showNinjaToast('Micro refusé ou Sidecar Python non démarré.');
    } finally {
        btn.disabled = false;
        btn.textContent = 'Enregistrer mon empreinte vocale (3 s)';
    }
}

const REST_WAVE_TOP = 'M 20 82 C 180 86, 290 88, 335 56 C 365 34, 435 34, 465 56 C 510 88, 620 86, 780 82';
const REST_WAVE_BOTTOM = 'M 20 98 C 180 94, 290 92, 335 124 C 365 146, 435 146, 465 124 C 510 92, 620 94, 780 98';

const waveViz = {
    rafId: null,
    ctx: null,
    analyser: null,
    stream: null,
    bins: null,
    phase: 0,
    active: false
};

function buildWaveSvgPath(isTop, energies, phase) {
    const pts = [];
    const steps = 32;
    const xStart = 12;
    const xEnd = 788;
    let avgEnergy = 0;
    if (energies && energies.length > 0) {
        let sum = 0;
        const speechBins = Math.min(energies.length, 16);
        for (let b = 0; b < speechBins; b++) sum += energies[b];
        avgEnergy = (sum / speechBins) / 255;
    }
    for (let i = 0; i <= steps; i++) {
        const t = i / steps;
        const x = xStart + (xEnd - xStart) * t;
        const distCenter = Math.abs(t - 0.5) * 2;
        const envelope = Math.pow(Math.sin(t * Math.PI), 1.2);
        const orbBump = Math.exp(-Math.pow((t - 0.5) / 0.115, 2)) * 35;
        const binIdx = energies ? Math.min(energies.length - 1, Math.floor(distCenter * (energies.length * 0.45))) : 0;
        const binVal = energies ? (energies[binIdx] / 255) : (0.15 + 0.08 * Math.sin(phase * 0.8));
        const fade = waveViz.fading ? waveViz.fadeFactor : 1;
        const e = (energies ? (binVal * 0.65 + avgEnergy * 0.35) : binVal) * fade;
        const w1 = Math.sin(t * 5.5 + phase * (isTop ? 0.85 : -0.8));
        const w2 = Math.sin(t * 8.5 - phase * (isTop ? 0.5 : 0.6)) * 0.45;
        const organic = (w1 + w2) * (e * 30) * envelope;
        const swell = (e * 32) * envelope;
        const baseOffset = 7 + orbBump + swell + Math.max(0, organic * 0.65);
        const y = isTop ? (90 - baseOffset) : (90 + baseOffset);
        pts.push([Math.round(x), Math.round(Math.max(2, Math.min(178, y)))]);
    }
    let d = `M ${pts[0][0]} ${pts[0][1]}`;
    for (let i = 1; i < pts.length - 1; i++) {
        const xc = Math.round((pts[i][0] + pts[i + 1][0]) / 2);
        const yc = Math.round((pts[i][1] + pts[i + 1][1]) / 2);
        d += ` Q ${pts[i][0]} ${pts[i][1]}, ${xc} ${yc}`;
    }
    const last = pts[pts.length - 1];
    d += ` L ${last[0]} ${last[1]}`;
    return d;
}

function renderWaveFrame() {
    if (!waveViz.active) return;
    const topEl = document.getElementById('waveTop');
    const botEl = document.getElementById('waveBottom');
    if (waveViz.fading) {
        waveViz.fadeFactor *= 0.92;
        if (waveViz.fadeFactor <= 0.015) {
            waveViz.active = false;
            waveViz.fading = false;
            waveViz.fadeFactor = 1;
            waveViz.rafId = null;
            if (topEl) topEl.setAttribute('d', REST_WAVE_TOP);
            if (botEl) botEl.setAttribute('d', REST_WAVE_BOTTOM);
            return;
        }
    } else if (waveViz.analyser && waveViz.bins) {
        waveViz.analyser.getByteFrequencyData(waveViz.bins);
    }
    waveViz.phase += 0.085;
    if (topEl) topEl.setAttribute('d', buildWaveSvgPath(true, waveViz.bins, waveViz.phase));
    if (botEl) botEl.setAttribute('d', buildWaveSvgPath(false, waveViz.bins, waveViz.phase));
    waveViz.rafId = requestAnimationFrame(renderWaveFrame);
}

async function startMicWaveVisualizer(skipMicStream = false) {
    if (waveViz.active && !waveViz.fading) return;
    waveViz.fading = false;
    waveViz.fadeFactor = 1;
    waveViz.active = true;
    try {
        if (!skipMicStream && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
            const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false
        }
    });
            if (!waveViz.active) {
                stream.getTracks().forEach(t => t.stop());
                return;
            }
            const Ctx = window.AudioContext || window.webkitAudioContext;
            if (Ctx) {
                const ctx = new Ctx();
                const src = ctx.createMediaStreamSource(stream);
                const analyser = ctx.createAnalyser();
                analyser.fftSize = 64;
                analyser.smoothingTimeConstant = 0.72;
                src.connect(analyser);
                waveViz.stream = stream;
                waveViz.ctx = ctx;
                waveViz.analyser = analyser;
                waveViz.bins = new Uint8Array(analyser.frequencyBinCount);
            }
        }
    } catch (_) { /* repli animation organique */ }
    if (waveViz.active && !waveViz.rafId) {
        renderWaveFrame();
    }
}

function startElementWaveVisualizer(audioEl) {
    stopWaveVisualizer(true);
    waveViz.fading = false;
    waveViz.fadeFactor = 1;
    waveViz.active = true;
    try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx && audioEl) {
            const ctx = new Ctx();
            if (ctx.state === 'suspended') ctx.resume().catch(() => {});
            const src = ctx.createMediaElementSource(audioEl);
            const analyser = ctx.createAnalyser();
            analyser.fftSize = 64;
            analyser.smoothingTimeConstant = 0.88;
            src.connect(analyser);
            analyser.connect(ctx.destination);
            waveViz.ctx = ctx;
            waveViz.analyser = analyser;
            waveViz.bins = new Uint8Array(analyser.frequencyBinCount);
        }
    } catch (_) {
        waveViz.bins = null;
    }
    if (waveViz.active && !waveViz.rafId) renderWaveFrame();
}

function startPulseWaveVisualizer() {
    if (waveViz.active && !waveViz.fading) return;
    waveViz.fading = false;
    waveViz.fadeFactor = 1;
    waveViz.active = true;
    waveViz.bins = null;
    if (!waveViz.rafId) renderWaveFrame();
}

function stopWaveVisualizer(immediate = false) {
    if (waveViz.stream) {
        waveViz.stream.getTracks().forEach(t => t.stop());
        waveViz.stream = null;
    }
    if (waveViz.ctx) {
        waveViz.ctx.close().catch(() => {});
        waveViz.ctx = null;
    }
    waveViz.analyser = null;

    if (!immediate && waveViz.active && !waveViz.fading) {
        waveViz.fading = true;
        waveViz.fadeFactor = 1;
        if (!waveViz.rafId) renderWaveFrame();
        return;
    }

    waveViz.active = false;
    waveViz.fading = false;
    waveViz.fadeFactor = 1;
    waveViz.bins = null;
    if (waveViz.rafId) {
        cancelAnimationFrame(waveViz.rafId);
        waveViz.rafId = null;
    }
    const topEl = document.getElementById('waveTop');
    const botEl = document.getElementById('waveBottom');
    if (topEl) topEl.setAttribute('d', REST_WAVE_TOP);
    if (botEl) botEl.setAttribute('d', REST_WAVE_BOTTOM);
}

const seenVoiceTurnIds = new Set();

function renderIncomingVoiceTurn(turn) {
    if (!turn || !turn.id || seenVoiceTurnIds.has(turn.id)) return;
    seenVoiceTurnIds.add(turn.id);
    summonNinja(false);
    appendMessage('user', turn.userText);
    const bubble = appendTypingBubble();
    revealTextSmoothly(bubble, turn.reply);
    state.history.push(
        { role: 'user', content: String(turn.userText || '') },
        { role: 'assistant', content: String(turn.reply || '') }
    );
    if (state.history.length > 12) state.history = state.history.slice(-12);
}

let outlookPollTimer = null;

function getNativeOutlookPlugin() {
    return window.TrancheMobile?.isNative?.() ? (window.Capacitor?.Plugins?.TrancheOutlook || null) : null;
}

async function refreshOutlookStatus() {
    const statusEl = document.getElementById('outlookStatusText');
    const disBtn = document.getElementById('disconnectOutlookBtn');
    const nativeOutlook = getNativeOutlookPlugin();
    if (nativeOutlook) {
        try {
            const data = await nativeOutlook.getStatus();
            if (statusEl) {
                statusEl.textContent = (data?.connected)
                    ? (data.email ? `Connecté : ${data.email}` : 'Connecté à Microsoft Outlook.')
                    : 'Non connecté.';
            }
            if (disBtn) disBtn.disabled = !data?.connected;
        } catch (_) {
            if (statusEl) statusEl.textContent = 'Statut Outlook indisponible.';
        }
        return;
    }
    if (!statusEl) return;
    try {
        const res = await fetch('/api/connectors/outlook/status', { headers: buildAuthHeaders() });
        const data = await res.json();
        if (data.success && data.connected) {
            statusEl.textContent = data.email ? `Connecté : ${data.email}` : 'Connecté à Microsoft Outlook.';
            if (disBtn) disBtn.disabled = false;
        } else {
            statusEl.textContent = data.configured ? 'Non connecté (Client ID prêt).' : 'Non connecté.';
            if (disBtn) disBtn.disabled = true;
        }
    } catch (_) {
        statusEl.textContent = 'Statut Outlook indisponible.';
    }
}

async function handleConnectOutlook() {
    const input = document.getElementById('msClientIdInput');
    const statusEl = document.getElementById('outlookStatusText');
    const bannerEl = document.getElementById('outlookMobileCodeBanner');
    const clientId = String(input?.value || '').trim();
    if (outlookPollTimer) { clearInterval(outlookPollTimer); outlookPollTimer = null; }

    const nativeOutlook = getNativeOutlookPlugin();
    if (nativeOutlook) {
        try {
            if (bannerEl) {
                bannerEl.hidden = false;
                bannerEl.textContent = 'Connexion à Microsoft en cours...';
            }
            const res = await nativeOutlook.startDeviceLogin();
            if (!res?.success || !res?.userCode || !res?.deviceCode) {
                if (bannerEl) bannerEl.textContent = `Erreur Outlook : ${res?.error || 'impossible de démarrer la connexion.'}`;
                return;
            }
            if (bannerEl) {
                bannerEl.hidden = false;
                bannerEl.textContent = `Code Microsoft copié : ${res.userCode} — Collez-le sur microsoft.com/devicelogin puis revenez ici.`;
            }
            let attempts = 0;
            const pollMs = Math.max(4000, Number(res.interval || 5) * 1000);
            outlookPollTimer = setInterval(async () => {
                attempts += 1;
                if (attempts > 60) {
                    clearInterval(outlookPollTimer);
                    outlookPollTimer = null;
                    if (bannerEl) bannerEl.textContent = 'Code Microsoft expiré. Cliquez à nouveau sur Connecter.';
                    return;
                }
                try {
                    const p = await nativeOutlook.pollDeviceLogin({ deviceCode: res.deviceCode });
                    if (p?.connected) {
                        clearInterval(outlookPollTimer);
                        outlookPollTimer = null;
                        if (bannerEl) {
                            bannerEl.textContent = p.email ? `Microsoft Outlook connecté : ${p.email}` : 'Microsoft Outlook connecté !';
                        }
                        await refreshOutlookStatus();
                        await renderPluginsCatalog();
                    } else if (p && p.pending === false && p.error) {
                        clearInterval(outlookPollTimer);
                        outlookPollTimer = null;
                        if (bannerEl) bannerEl.textContent = `Erreur Microsoft : ${p.error}`;
                    }
                } catch (_) { /* retry */ }
            }, pollMs);
        } catch (err) {
            if (bannerEl) {
                bannerEl.hidden = false;
                bannerEl.textContent = `Erreur réseau Outlook : ${err?.message || 'connexion'}`;
            }
        }
        return;
    }

    try {
        const res = await fetch('/api/connectors/outlook/pkce-start', {
            method: 'POST',
            headers: buildAuthHeaders(),
            body: JSON.stringify({ clientId })
        });
        const data = await res.json();
        if (!data.success || !data.authUrl) {
            showNinjaToast(data.error || 'Échec connexion Outlook.');
            return;
        }
        if (!/^https:\/\/login\.microsoftonline\.com\//i.test(String(data.authUrl || ''))) {
            showNinjaToast('URL OAuth Microsoft invalide.');
            return;
        }
        if (statusEl) statusEl.textContent = 'Connexion Microsoft ouverte dans une fenêtre...';
        const popup = window.open(data.authUrl, 'tranche_outlook_oauth', 'width=520,height=680,noopener');
        const onMsg = async (ev) => {
            if (ev.origin !== window.location.origin) return;
            if (ev.data && ev.data.type === 'outlook_connected') {
                window.removeEventListener('message', onMsg);
                if (outlookPollTimer) { clearInterval(outlookPollTimer); outlookPollTimer = null; }
                showNinjaToast('Microsoft Outlook connecté.');
                await refreshOutlookStatus();
            }
        };
        window.addEventListener('message', onMsg);
        outlookPollTimer = setInterval(async () => {
            await refreshOutlookStatus();
            if (!popup || popup.closed) {
                clearInterval(outlookPollTimer);
                outlookPollTimer = null;
                window.removeEventListener('message', onMsg);
            }
        }, 2000);
    } catch (_) {
        showNinjaToast('Erreur reseau Outlook.');
    }
}

async function handleDisconnectOutlook() {
    if (outlookPollTimer) { clearInterval(outlookPollTimer); outlookPollTimer = null; }
    const bannerEl = document.getElementById('outlookMobileCodeBanner');
    if (bannerEl) bannerEl.hidden = true;
    const nativeOutlook = getNativeOutlookPlugin();
    if (nativeOutlook) {
        await nativeOutlook.disconnect().catch(() => {});
        await refreshOutlookStatus();
        showNinjaToast('Microsoft Outlook déconnecté.');
        return;
    }
    await fetch('/api/connectors/outlook/disconnect', {
        method: 'POST',
        headers: buildAuthHeaders()
    }).catch(() => {});
    const codeBox = document.getElementById('outlookCodeBox');
    if (codeBox) codeBox.hidden = true;
    await refreshOutlookStatus();
    showNinjaToast('Microsoft Outlook déconnecté.');
}

const ALLOWED_MEDIA_FILE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'application/pdf']);
const TEXT_EXT_RE = /\.(txt|md|csv|json|log|js|ts|py|html|css|xml|yml|yaml)$/i;

function renderAttachmentChips() {
    const box = document.getElementById('attachmentChips');
    if (!box) return;
    box.textContent = '';
    if (state.pendingAttachments.length === 0) {
        box.hidden = true;
        return;
    }
    box.hidden = false;
    state.pendingAttachments.forEach((att, idx) => {
        const isImg = att.kind === 'media' && String(att.mimeType || '').startsWith('image/') && att.dataBase64;
        const chip = document.createElement('span');
        chip.className = isImg ? 'attachment-chip attachment-chip-img' : 'attachment-chip';
        if (isImg) {
            const img = document.createElement('img');
            img.className = 'attachment-thumb';
            img.src = `data:${att.mimeType};base64,${att.dataBase64}`;
            img.alt = att.name;
            img.title = att.name;
            img.addEventListener('click', () => openImageLightbox(img.src, img.alt));
            chip.appendChild(img);
        } else {
            const label = document.createElement('span');
            label.textContent = att.name;
            chip.appendChild(label);
        }
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.textContent = '×';
        rm.setAttribute('aria-label', `Retirer ${att.name}`);
        rm.addEventListener('click', () => {
            state.pendingAttachments.splice(idx, 1);
            renderAttachmentChips();
        });
        chip.appendChild(rm);
        box.appendChild(chip);
    });
}

function readAttachmentFile(file) {
    return new Promise((resolve, reject) => {
        if (!file || file.size > 6 * 1024 * 1024) {
            reject(new Error(`"${file?.name || 'fichier'}" dépasse 6 Mo.`));
            return;
        }
        const mime = String(file.type || '').toLowerCase();
        if (ALLOWED_MEDIA_FILE_MIMES.has(mime)) {
            const reader = new FileReader();
            reader.onload = () => {
                const raw = String(reader.result || '');
                const b64 = raw.includes(',') ? raw.split(',')[1] : raw;
                resolve({ kind: 'media', name: file.name, mimeType: mime, dataBase64: b64 });
            };
            reader.onerror = () => reject(new Error(`Impossible de lire "${file.name}".`));
            reader.readAsDataURL(file);
            return;
        }
        if (mime.startsWith('text/') || mime === 'application/json' || mime === 'application/xml' || TEXT_EXT_RE.test(file.name)) {
            const reader = new FileReader();
            reader.onload = () => {
                resolve({
                    kind: 'text',
                    name: file.name,
                    mimeType: mime || 'text/plain',
                    textContent: String(reader.result || '').slice(0, 30000)
                });
            };
            reader.onerror = () => reject(new Error(`Impossible de lire "${file.name}".`));
            reader.readAsText(file);
            return;
        }
        reject(new Error(`Format non supporté : ${file.name}`));
    });
}

async function handleFilesSelected(fileList) {
    const files = Array.from(fileList || []);
    for (const f of files) {
        if (state.pendingAttachments.length >= 3) {
            showNinjaToast('Maximum 3 fichiers par message.');
            break;
        }
        try {
            const parsed = await readAttachmentFile(f);
            state.pendingAttachments.push(parsed);
        } catch (err) {
            showNinjaToast(err.message);
        }
    }
    renderAttachmentChips();
}

function initDragAndDropAttachments() {
    const attachBtn = document.getElementById('attachFileBtn');
    const fileInput = document.getElementById('fileInput');
    const dropOverlay = document.getElementById('dropOverlay');
    if (attachBtn && fileInput) {
        attachBtn.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', () => {
            handleFilesSelected(fileInput.files);
            fileInput.value = '';
        });
    }
    let dragDepth = 0;
    document.addEventListener('dragenter', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        dragDepth += 1;
        if (dropOverlay) dropOverlay.hidden = false;
    });
    document.addEventListener('dragover', (e) => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
    });
    document.addEventListener('dragleave', () => {
        dragDepth = Math.max(0, dragDepth - 1);
        if (dragDepth === 0 && dropOverlay) dropOverlay.hidden = true;
    });
    document.addEventListener('drop', (e) => {
        if (!e.dataTransfer?.files?.length) return;
        e.preventDefault();
        dragDepth = 0;
        if (dropOverlay) dropOverlay.hidden = true;
        handleFilesSelected(e.dataTransfer.files);
    });
    document.addEventListener('paste', (e) => {
        const items = Array.from(e.clipboardData?.items || []);
        const files = items.filter(it => it.kind === 'file').map(it => it.getAsFile()).filter(Boolean);
        if (files.length > 0) handleFilesSelected(files);
    });
}

let lightboxCloseTimer = null;

function openImageLightbox(src, alt = 'Aperçu') {
    const box = document.getElementById('imageLightbox');
    const img = document.getElementById('lightboxImg');
    if (!box || !img || !src) return;
    if (lightboxCloseTimer) { clearTimeout(lightboxCloseTimer); lightboxCloseTimer = null; }
    img.src = src;
    img.alt = alt;
    box.setAttribute('aria-hidden', 'false');
    requestAnimationFrame(() => box.classList.add('open'));
}

function closeImageLightbox() {
    const box = document.getElementById('imageLightbox');
    const img = document.getElementById('lightboxImg');
    if (!box) return;
    box.classList.remove('open');
    box.setAttribute('aria-hidden', 'true');
    if (lightboxCloseTimer) clearTimeout(lightboxCloseTimer);
    lightboxCloseTimer = setTimeout(() => {
        if (!box.classList.contains('open') && img) img.removeAttribute('src');
    }, 280);
}

const LOCAL_APP_VERSION_CODE = 27;
const LOCAL_APP_VERSION_NAME = '1.2.7';
const REMOTE_UPDATE_MANIFEST_URL = 'https://raw.githubusercontent.com/Tranche-X1/tranche-ai-android/main/version.json';

async function checkAppUpdates(silent = false) {
    const statusEl = document.getElementById('updateStatusText');
    const dlLink = document.getElementById('downloadApkLink');
    if (!silent && statusEl) statusEl.textContent = 'Vérification en cours...';
    try {
        let data = null;
        if (!window.TrancheMobile?.isNative?.()) {
            try {
                const res = await fetch('/api/app/version');
                if (res.ok) data = await res.json();
            } catch (_) { /* repli GitHub direct */ }
        }
        if (!data || !data.success) {
            const r = await fetch(`${REMOTE_UPDATE_MANIFEST_URL}?t=${Date.now()}`, { cache: 'no-store' });
            if (!r.ok) throw new Error(`HTTP ${r.status}`);
            const remote = await r.json();
            const remoteCode = Number(remote?.versionCode) || 0;
            const remoteName = String(remote?.versionName || LOCAL_APP_VERSION_NAME);
            const rawApkUrl = String(remote?.apkUrl || '');
            const apkUrl = /^https:\/\/github\.com\/Tranche-X1\/tranche-ai-(android|releases)\/releases\/download\/[A-Za-z0-9._\/-]+\.apk$/i.test(rawApkUrl) ? rawApkUrl : '';
            data = {
                success: true,
                current: { versionCode: LOCAL_APP_VERSION_CODE, versionName: LOCAL_APP_VERSION_NAME },
                updateAvailable: remoteCode > LOCAL_APP_VERSION_CODE && Boolean(apkUrl),
                latest: { versionCode: remoteCode, versionName: remoteName, apkUrl }
            };
        }
        const cur = data.current?.versionName || LOCAL_APP_VERSION_NAME;
        if (data.updateAvailable && data.latest?.apkUrl) {
            if (statusEl) statusEl.textContent = `Nouvelle version v${data.latest.versionName} disponible (actuelle : v${cur}).`;
            if (dlLink) {
                if (window.TrancheMobile?.isNative?.()) {
                    dlLink.href = data.latest.apkUrl;
                    dlLink.hidden = false;
                } else {
                    dlLink.hidden = true;
                }
            }
            if (window.TrancheMobile?.isNative?.() || !silent) {
                showNinjaToast(`Mise à jour v${data.latest.versionName} disponible !`);
            }
        } else {
            if (statusEl) statusEl.textContent = `À jour : v${cur}`;
            if (dlLink) dlLink.hidden = true;
            if (!silent) showNinjaToast(`Tranche AI v${cur} est déjà à jour.`);
        }
    } catch (_) {
        if (statusEl) statusEl.textContent = `Version installée : v${LOCAL_APP_VERSION_NAME}`;
        if (!silent) showNinjaToast('Impossible de vérifier les mises à jour (hors ligne).');
    }
}

const VERIFIED_PLUGINS_CATALOG = [
    {
        id: 'outlook',
        name: 'Microsoft Outlook',
        compat: 'PC + Mobile',
        description: 'Lecture, résumé et envoi d\'e-mails, ajout et suppression de rappels dans votre agenda Outlook.',
        actionLabel: 'Connecter / Gérer'
    },
    {
        id: 'google',
        name: 'Google (Gmail, Agenda, Drive)',
        compat: 'Mobile (OAuth PKCE)',
        description: 'Lecture Gmail, Google Agenda (lecture et création de rappels) et liste des fichiers Google Drive.',
        actionLabel: 'Connecter'
    },
    {
        id: 'web_search',
        name: 'Recherche Web Temps Réel',
        compat: 'PC + Mobile',
        description: 'Vérifie les informations récentes sur Google Search et DuckDuckGo avant de répondre.',
        actionLabel: 'Actif'
    },
    {
        id: 'notion',
        name: 'Notion',
        compat: 'PC + Mobile',
        description: 'Recherche, lecture et création de pages dans votre espace Notion.',
        actionLabel: 'Configurer clé'
    },
    {
        id: 'claude_code',
        name: 'Claude Code MCP (PC)',
        compat: 'PC uniquement',
        description: 'Connecte les outils de Claude Code (claude mcp serve : fichiers, code, terminal) dans Tranche AI.',
        actionLabel: 'Connecter'
    },
    {
        id: 'anthropic',
        name: 'Anthropic (Claude API)',
        compat: 'PC + Mobile',
        description: 'Moteur Claude Sonnet / Haiku via clé API Anthropic (texte, images et PDF).',
        actionLabel: 'Configurer clé'
    },
    {
        id: 'deepseek',
        name: 'DeepSeek AI',
        compat: 'PC + Mobile',
        description: 'Raisonnement avancé, architecture logicielle et analyse technique.',
        actionLabel: 'Configurer clé'
    },
    {
        id: 'parakeet_voiceid',
        name: 'Parakeet & Voice ID',
        compat: 'PC + Mobile',
        description: 'Transcription vocale rapide et authentification biométrique locale (PC).',
        actionLabel: 'Configurer'
    },
    {
        id: 'pilot_windows',
        name: 'Mode Pilot Windows',
        compat: 'PC uniquement',
        description: 'Inspection et pilotage sécurisé des fenêtres Windows avec kill-switch physique.',
        actionLabel: 'Actif (PC)'
    }
];

function switchSettingsTab(tabName) {
    const genPane = document.getElementById('generalTabPane');
    const plugPane = document.getElementById('pluginsTabPane');
    const genBtn = document.getElementById('tabGeneralBtn');
    const plugBtn = document.getElementById('tabPluginsBtn');
    const isPlugins = tabName === 'plugins';
    if (genPane) genPane.hidden = isPlugins;
    if (plugPane) plugPane.hidden = !isPlugins;
    if (genBtn) {
        genBtn.classList.toggle('active', !isPlugins);
        genBtn.setAttribute('aria-selected', String(!isPlugins));
    }
    if (plugBtn) {
        plugBtn.classList.toggle('active', isPlugins);
        plugBtn.setAttribute('aria-selected', String(isPlugins));
    }
    if (isPlugins) renderPluginsCatalog();
}

function loadMobileMcpServers() {
    try {
        const raw = localStorage.getItem('tranche_mobile_mcp_servers');
        const arr = raw ? JSON.parse(raw) : [];
        return Array.isArray(arr) ? arr : [];
    } catch (_) {
        return [];
    }
}

function saveMobileMcpServers(list) {
    try {
        localStorage.setItem('tranche_mobile_mcp_servers', JSON.stringify(Array.isArray(list) ? list : []));
    } catch (_) { /* ignore */ }
}

function parseMcpRpcResponse(rawText) {
    const txt = String(rawText || '').trim();
    if (!txt) return {};
    try { return JSON.parse(txt); } catch (_) {}
    const lines = txt.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('data:')) {
            try { return JSON.parse(lines[i].slice(5).trim()); } catch (_) {}
        }
    }
    return {};
}

let googleAuthListenerBound = false;

async function connectMobileMcpServer(server) {
    const mcp = window.Capacitor?.Plugins?.TrancheMcp;
    if (!mcp || typeof mcp.mcpHttpCall !== 'function') return { ok: false, error: 'Plugin MCP indisponible.' };
    try {
        const initRes = await mcp.mcpHttpCall({
            url: server.url,
            payload: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'TrancheAI', version: '1.2.0' } }
            })
        });
        if (!initRes?.ok) return { ok: false, error: `HTTP ${initRes?.status || 'erreur'}` };
        const sessionId = initRes.sessionId || '';
        const listRes = await mcp.mcpHttpCall({
            url: server.url,
            sessionId,
            payload: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
        });
        const parsed = parseMcpRpcResponse(listRes?.raw);
        const tools = Array.isArray(parsed?.result?.tools)
            ? parsed.result.tools.slice(0, 30).map(t => ({ name: String(t.name || ''), description: String(t.description || '').slice(0, 140) }))
            : [];
        return { ok: true, connected: true, sessionId, tools };
    } catch (err) {
        return { ok: false, error: err?.message || 'Erreur connexion MCP.' };
    }
}

async function renderPluginsCatalog() {
    const listEl = document.getElementById('pluginsCatalogList');
    if (!listEl) return;
    const query = String(document.getElementById('pluginSearchInput')?.value || '').trim().toLowerCase();

    let outlookConnected = false;
    let outlookEmail = '';
    let googleConnected = false;
    let googleEmail = '';
    let claudeCodeStatus = { installed: false, connected: false, toolCount: 0, installHint: '' };
    let mcpServers = [];
    const nativeOutlook = getNativeOutlookPlugin();
    const nativeGoogle = window.TrancheMobile?.isNative?.() ? (window.Capacitor?.Plugins?.TrancheGoogle || null) : null;

    if (nativeGoogle && !googleAuthListenerBound && typeof nativeGoogle.addListener === 'function') {
        googleAuthListenerBound = true;
        nativeGoogle.addListener('googleAuthResult', (ev) => {
            const stEl = document.getElementById('googleAuthStatusText');
            const boxEl = document.getElementById('googleMobileAuthBox');
            if (ev?.connected) {
                if (stEl) stEl.textContent = ev.email ? `Google connecté : ${ev.email}` : 'Compte Google connecté !';
                if (boxEl) boxEl.hidden = true;
                renderPluginsCatalog();
            } else if (ev?.error) {
                if (boxEl) boxEl.hidden = false;
                if (stEl) stEl.textContent = `Erreur Google : ${ev.error}`;
            }
        });
    }

    if (nativeOutlook || nativeGoogle) {
        if (nativeOutlook) {
            try {
                const outRes = await nativeOutlook.getStatus();
                outlookConnected = Boolean(outRes?.connected);
                const rawEmail = String(outRes?.email || '').trim();
                outlookEmail = rawEmail.toLowerCase() === 'null' ? '' : rawEmail;
            } catch (_) { /* ignore */ }
        }
        if (nativeGoogle) {
            try {
                const gRes = await nativeGoogle.getStatus();
                googleConnected = Boolean(gRes?.connected);
                googleEmail = String(gRes?.email || '').trim();
                const gIn = document.getElementById('googleClientIdInput');
                if (gIn && !gIn.value && gRes?.clientId) gIn.value = gRes.clientId;
            } catch (_) { /* ignore */ }
        }
        mcpServers = loadMobileMcpServers().map(s => ({ ...s, isConnected: Boolean(s.connected) }));
    } else {
        try {
            const [outRes, mcpRes, ccRes] = await Promise.all([
                fetch('/api/connectors/outlook/status', { headers: buildAuthHeaders() }).then(r => r.json()).catch(() => ({})),
                fetch('/api/mcp/servers', { headers: buildAuthHeaders() }).then(r => r.json()).catch(() => ({})),
                fetch('/api/connectors/claude-code/status', { headers: buildAuthHeaders() }).then(r => r.json()).catch(() => ({}))
            ]);
            outlookConnected = Boolean(outRes.connected);
            outlookEmail = String(outRes.email || '').trim();
            mcpServers = Array.isArray(mcpRes.servers) ? mcpRes.servers : [];
            claudeCodeStatus = {
                installed: Boolean(ccRes.installed),
                connected: Boolean(ccRes.connected),
                toolCount: Number(ccRes.toolCount || 0),
                installHint: String(ccRes.installHint || '')
            };
        } catch (_) { /* ignore */ }
    }

    const items = [
        ...VERIFIED_PLUGINS_CATALOG,
        ...mcpServers.map(s => ({
            id: `mcp:${s.id}`,
            name: `MCP : ${s.id}`,
            compat: s.transport === 'http' ? 'PC + Mobile' : 'PC uniquement',
            description: `Serveur MCP (${s.transport}) - ${s.toolCount || 0} outil(s).`,
            isConnected: s.status === 'connected',
            actionLabel: s.status === 'connected' ? 'Connecté' : 'Connecter'
        }))
    ].filter(p => !query || `${p.name} ${p.description}`.toLowerCase().includes(query));

    listEl.textContent = '';
    for (const p of items) {
        const card = document.createElement('div');
        card.className = 'plugin-card';

        const head = document.createElement('div');
        head.className = 'plugin-card-head';
        const title = document.createElement('span');
        title.className = 'plugin-card-title';
        title.textContent = p.name;

        let isOk = false;
        if (p.id === 'outlook') isOk = outlookConnected;
        else if (p.id === 'google') isOk = googleConnected;
        else if (p.id === 'claude_code') isOk = claudeCodeStatus.connected;
        else if (p.id === 'anthropic') isOk = Boolean(getSessionKey('anthropic') || serverVaultState.configured?.anthropicKey);
        else if (p.id === 'notion') isOk = Boolean(getSessionKey('notion') || serverVaultState.configured?.notionKey);
        else if (p.id === 'deepseek') isOk = Boolean(getSessionKey('deepseek') || serverVaultState.configured?.deepseekKey);
        else isOk = (p.id === 'web_search' || p.id === 'pilot_windows' || Boolean(p.isConnected));
        const badge = document.createElement('span');
        badge.className = isOk ? 'plugin-badge ok' : 'plugin-badge';
        badge.textContent = isOk ? 'Connecté' : 'Disponible';
        head.appendChild(title);
        head.appendChild(badge);

        const desc = document.createElement('div');
        desc.className = 'plugin-card-desc';
        if (p.id === 'outlook' && outlookConnected && outlookEmail) {
            desc.textContent = `Connecté : ${outlookEmail}. ${p.description}`;
        } else if (p.id === 'google' && googleConnected && googleEmail) {
            desc.textContent = `Connecté : ${googleEmail}. ${p.description}`;
        } else if (p.id === 'claude_code') {
            if (claudeCodeStatus.connected) {
                desc.textContent = `Connecté (${claudeCodeStatus.toolCount} outil(s) MCP actifs). ${p.description}`;
            } else if (!window.TrancheMobile?.isNative?.() && !claudeCodeStatus.installed) {
                desc.textContent = `Non installé sur ce PC. ${p.description}`;
            } else {
                desc.textContent = p.description;
            }
        } else {
            desc.textContent = p.description;
        }

        const foot = document.createElement('div');
        foot.className = 'plugin-card-foot';
        const compat = document.createElement('span');
        compat.className = 'plugin-compat';
        compat.textContent = p.compat;

        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ghost-btn';
        if (p.id === 'outlook') btn.textContent = outlookConnected ? 'Déconnecter' : 'Connecter';
        else if (p.id === 'google') btn.textContent = googleConnected ? 'Déconnecter' : 'Connecter';
        else if (p.id === 'claude_code') btn.textContent = claudeCodeStatus.connected ? 'Déconnecter' : 'Connecter';
        else btn.textContent = p.actionLabel;
        btn.addEventListener('click', async () => {
            if (p.id === 'outlook') {
                if (outlookConnected) {
                    await handleDisconnectOutlook();
                } else {
                    await handleConnectOutlook();
                }
                renderPluginsCatalog();
            } else if (p.id === 'google') {
                const gPlugin = window.Capacitor?.Plugins?.TrancheGoogle;
                const box = document.getElementById('googleMobileAuthBox');
                const stEl = document.getElementById('googleAuthStatusText');
                if (!gPlugin) {
                    showNinjaToast('Connecteur Google disponible sur Android APK.');
                    return;
                }
                if (googleConnected) {
                    await gPlugin.disconnect().catch(() => {});
                    if (box) box.hidden = true;
                    renderPluginsCatalog();
                } else {
                    const savedId = String(document.getElementById('googleClientIdInput')?.value || '').trim();
                    const r = await gPlugin.startLogin({ clientId: savedId });
                    if (!r?.success) {
                        if (box) box.hidden = false;
                        if (stEl) stEl.textContent = r?.error || 'Erreur Google OAuth.';
                    }
                }
            } else if (p.id === 'claude_code') {
                if (window.TrancheMobile?.isNative?.()) {
                    showNinjaToast('Claude Code MCP est disponible uniquement sur PC.');
                    return;
                }
                const endpoint = claudeCodeStatus.connected
                    ? '/api/connectors/claude-code/disconnect'
                    : '/api/connectors/claude-code/connect';
                try {
                    const r = await fetch(endpoint, { method: 'POST', headers: buildAuthHeaders() });
                    const d = await r.json();
                    if (d.success) {
                        showNinjaToast(claudeCodeStatus.connected ? 'Claude Code MCP déconnecté.' : `Claude Code MCP connecté (${d.toolCount || 0} outils).`);
                    } else {
                        showNinjaToast(d.error || 'Échec connexion Claude Code MCP.');
                    }
                    renderPluginsCatalog();
                } catch (_) {
                    showNinjaToast('Erreur réseau Claude Code MCP.');
                }
            } else if (p.id === 'notion' || p.id === 'deepseek' || p.id === 'anthropic' || p.id === 'parakeet_voiceid') {
                switchSettingsTab('general');
                document.getElementById('saveKeysBtn')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            } else if (p.id.startsWith('mcp:')) {
                const srvId = p.id.slice(4);
                if (window.TrancheMobile?.isNative?.()) {
                    const list = loadMobileMcpServers();
                    const item = list.find(s => s.id === srvId);
                    if (item) {
                        const r = await connectMobileMcpServer(item);
                        item.connected = Boolean(r.ok);
                        item.tools = r.tools || [];
                        item.sessionId = r.sessionId || '';
                        saveMobileMcpServers(list);
                        renderPluginsCatalog();
                    }
                    return;
                }
                fetch(`/api/mcp/servers/${encodeURIComponent(srvId)}/connect`, { method: 'POST', headers: buildAuthHeaders() })
                    .then(r => r.json())
                    .then(d => {
                        showNinjaToast(d.success ? `Serveur ${srvId} connecté.` : (d.error || 'Échec connexion MCP.'));
                        renderPluginsCatalog();
                    })
                    .catch(() => showNinjaToast('Erreur réseau MCP.'));
            } else {
                showNinjaToast(`${p.name} est déjà actif.`);
            }
        });

        foot.appendChild(compat);
        foot.appendChild(btn);
        card.appendChild(head);
        card.appendChild(desc);
        card.appendChild(foot);
        listEl.appendChild(card);
    }
}

async function handleAddMcpServer() {
    const id = String(document.getElementById('mcpServerIdInput')?.value || '').trim();
    const url = String(document.getElementById('mcpServerUrlInput')?.value || '').trim();
    if (!id || !url) {
        showNinjaToast('Renseignez un identifiant et une URL HTTPS.');
        return;
    }
    if (window.TrancheMobile?.isNative?.()) {
        if (!/^https:\/\//i.test(url)) {
            showNinjaToast('URL HTTPS requise.');
            return;
        }
        const list = loadMobileMcpServers().filter(s => s.id !== id);
        const srv = { id, url, connected: false, tools: [], sessionId: '' };
        const r = await connectMobileMcpServer(srv);
        srv.connected = Boolean(r.ok);
        srv.tools = r.tools || [];
        srv.sessionId = r.sessionId || '';
        list.push(srv);
        saveMobileMcpServers(list);
        document.getElementById('mcpServerIdInput').value = '';
        document.getElementById('mcpServerUrlInput').value = '';
        await renderPluginsCatalog();
        showNinjaToast(r.ok ? `Serveur MCP ${id} connecté (${srv.tools.length} outils).` : `Ajouté (${r.error || 'hors ligne'}).`);
        return;
    }
    try {
        const regRes = await fetch('/api/mcp/servers', {
            method: 'POST',
            headers: buildAuthHeaders(),
            body: JSON.stringify({ id, transport: 'http', url })
        });
        const regData = await regRes.json();
        if (!regData.success) {
            showNinjaToast(regData.error || 'Enregistrement MCP refusé.');
            return;
        }
        const connRes = await fetch(`/api/mcp/servers/${encodeURIComponent(id)}/connect`, {
            method: 'POST',
            headers: buildAuthHeaders()
        });
        const connData = await connRes.json();
        showNinjaToast(connData.success ? `Serveur MCP "${id}" connecté !` : (connData.error || 'Serveur ajouté mais non joignable.'));
        document.getElementById('mcpServerIdInput').value = '';
        document.getElementById('mcpServerUrlInput').value = '';
        await Promise.all([renderPluginsCatalog(), loadHealth()]);
    } catch (_) {
        showNinjaToast('Erreur réseau lors de l\'ajout MCP.');
    }
}

async function refreshNotificationStatus() {
    const statusEl = document.getElementById('notifStatusText');
    const btn = document.getElementById('enableNotifBtn');
    if (!statusEl) return;
    if (window.TrancheMobile?.isNative?.() && window.Capacitor?.Plugins?.TrancheLocalLlm?.getNotificationStatus) {
        try {
            const res = await window.Capacitor.Plugins.TrancheLocalLlm.getNotificationStatus();
            statusEl.textContent = res.granted ? 'Notifications Android activées.' : 'Notifications désactivées.';
            if (btn) btn.textContent = res.granted ? 'Tester une notification' : 'Activer les notifications';
            return;
        } catch (_) { /* ignore */ }
    }
    if (typeof Notification === 'undefined') {
        statusEl.textContent = 'Notifications non supportées sur ce navigateur.';
        return;
    }
    const perm = Notification.permission;
    statusEl.textContent = perm === 'granted' ? 'Notifications activées.' : (perm === 'denied' ? 'Bloquées par le système.' : 'Notifications désactivées.');
    if (btn) btn.textContent = perm === 'granted' ? 'Tester une notification' : 'Activer les notifications';
}

async function handleEnableNotifications() {
    const statusEl = document.getElementById('notifStatusText');
    if (window.TrancheMobile?.isNative?.() && window.Capacitor?.Plugins?.TrancheLocalLlm?.requestNotifications) {
        try {
            const res = await window.Capacitor.Plugins.TrancheLocalLlm.requestNotifications();
            if (statusEl) {
                statusEl.textContent = res.granted
                    ? 'Notifications Android activées !'
                    : 'Autorisez les notifications dans la fenêtre Android.';
            }
            setTimeout(() => refreshNotificationStatus(), 1200);
            return;
        } catch (_) { /* ignore */ }
    }
    if (typeof Notification !== 'undefined' && Notification.requestPermission) {
        try {
            const p = await Notification.requestPermission();
            if (p === 'granted') {
                new Notification('Tranche AI', { body: 'Notifications activées !', icon: '/assets/icon-192.png' });
                if (statusEl) statusEl.textContent = 'Notifications activées !';
            } else if (p === 'denied') {
                if (statusEl) statusEl.textContent = 'Notifications refusées dans le navigateur.';
            }
        } catch (_) { /* ignore */ }
    }
    refreshNotificationStatus();
}

function connectMainWindowEvents() {
    if (typeof EventSource === 'undefined') return;
    try {
        const es = new EventSource('/api/events');
        es.addEventListener('voice_turn', (e) => {
            try { renderIncomingVoiceTurn(JSON.parse(e.data)); } catch (_) { /* ignore */ }
        });
    } catch (_) { /* ignore */ }
}

document.addEventListener('DOMContentLoaded', async () => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('overlay') === '1') {
        document.body.classList.add('overlay-mode');
        document.title = 'Tranche AI - Barre Vocale';
    }
    const overlayCloseBtn = document.getElementById('overlayCloseBtn');
    if (overlayCloseBtn) {
        overlayCloseBtn.addEventListener('click', () => leaveOverlayCalmly(true));
    }
    if (params.get('overlay') === '1') {
        initOverlayAutoLeave();
    } else {
        connectMainWindowEvents();
    }
    restoreKeyInputs();
    await loadServerSettings();
    await Promise.all([loadHealth(), loadVoices(), refreshOutlookStatus(), checkAppUpdates(true)]);
    updateOfflineIndicator();
    window.addEventListener('online', updateOfflineIndicator);
    window.addEventListener('offline', updateOfflineIndicator);
    document.getElementById('tabGeneralBtn')?.addEventListener('click', () => switchSettingsTab('general'));
    document.getElementById('tabPluginsBtn')?.addEventListener('click', () => switchSettingsTab('plugins'));
    document.getElementById('pluginSearchInput')?.addEventListener('input', () => renderPluginsCatalog());
    document.getElementById('addMcpServerBtn')?.addEventListener('click', handleAddMcpServer);
    document.getElementById('startGoogleLoginBtn')?.addEventListener('click', async () => {
        const gPlugin = window.Capacitor?.Plugins?.TrancheGoogle;
        const stEl = document.getElementById('googleAuthStatusText');
        const cid = String(document.getElementById('googleClientIdInput')?.value || '').trim();
        if (!gPlugin) return;
        const res = await gPlugin.startLogin({ clientId: cid });
        if (res?.success) {
            if (stEl) stEl.textContent = 'Connexion Google ouverte dans le navigateur...';
        } else if (stEl) {
            stEl.textContent = res?.error || 'Client ID Google invalide.';
        }
    });
    refreshNotificationStatus();
    document.getElementById('enableNotifBtn')?.addEventListener('click', handleEnableNotifications);
    document.getElementById('checkUpdateBtn')?.addEventListener('click', () => checkAppUpdates(false));
    document.getElementById('connectOutlookBtn')?.addEventListener('click', handleConnectOutlook);
    document.getElementById('disconnectOutlookBtn')?.addEventListener('click', handleDisconnectOutlook);
    document.getElementById('lightboxCloseBtn')?.addEventListener('click', closeImageLightbox);
    document.getElementById('imageLightbox')?.addEventListener('click', (e) => {
        if (e.target.id === 'imageLightbox') closeImageLightbox();
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') closeImageLightbox();
    });
    initDragAndDropAttachments();
    if ('serviceWorker' in navigator) {
        if (window.TrancheMobile?.isNative?.()) {
            navigator.serviceWorker.getRegistrations().then(regs => regs.forEach(r => r.unregister())).catch(() => {});
            if (window.caches?.keys) {
                window.caches.keys().then(keys => keys.forEach(k => window.caches.delete(k))).catch(() => {});
            }
        } else {
            navigator.serviceWorker.register('/sw.js').catch(() => {});
        }
    }
    const isLocal = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);
    if (!isLocal && window.location.protocol !== 'https:') {
        showNinjaToast('HTTPS requis hors localhost pour le micro et les capteurs.');
    }
    if ((getSessionKey('wake_word') || 'on') === 'on' && params.get('overlay') !== '1') {
        startWakeWordListener();
        const ensureWakeOnGesture = () => {
            if ((getSessionKey('wake_word') || 'on') === 'on' && !state.wakeRecognition && !state.listening) {
                startWakeWordListener();
            }
        };
        window.addEventListener('pointerdown', ensureWakeOnGesture, { once: true });
        window.addEventListener('keydown', ensureWakeOnGesture, { once: true });
    }

    document.addEventListener('contextmenu', (e) => e.preventDefault());
    document.getElementById('openSettingsBtn').addEventListener('click', () => toggleDrawer(true));
    document.getElementById('closeSettingsBtn').addEventListener('click', () => toggleDrawer(false));
    document.getElementById('drawerBackdrop').addEventListener('click', () => toggleDrawer(false));
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') toggleDrawer(false);
    });
    document.getElementById('micOrbBtn').addEventListener('click', () => {
        summonNinja(true);
        toggleVoice();
    });
    const peekBtn = document.getElementById('ninjaPeek');
    if (peekBtn) {
        peekBtn.addEventListener('click', () => summonNinja(true));
    }
    const avatarWrap = document.getElementById('avatarWrap');
    if (avatarWrap) {
        initNinjaDrag();
        initShakeDetection();
        avatarWrap.addEventListener('click', playNinjutsuPoof);
        avatarWrap.addEventListener('dblclick', (e) => {
            e.preventDefault();
            triggerShurikenSpin();
        });
        avatarWrap.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                playNinjutsuPoof();
            }
        });
    }

    document.getElementById('providerSelect').addEventListener('change', (e) => {
        setSessionKey('provider', e.target.value);
        if (!window.TrancheMobile?.isNative?.()) persistServerPrefs({ provider: e.target.value });
    });
    document.getElementById('taskModeSelect')?.addEventListener('change', (e) => {
        setSessionKey('task_mode', e.target.value);
    });
    document.getElementById('voiceSelect').addEventListener('change', (e) => {
        const selected = e.target.value;
        setSessionKey('voice_id', selected);
        persistServerPrefs({ voiceId: selected });
        previewSelectedVoice(selected);
    });
    document.getElementById('autoSpeakSelect').addEventListener('change', (e) => {
        setSessionKey('auto_speak', e.target.value);
        persistServerPrefs({ autoSpeak: e.target.value });
    });
    document.getElementById('wakeWordSelect').addEventListener('change', (e) => {
        const val = e.target.value;
        setSessionKey('wake_word', val);
        persistServerPrefs({ wakeWord: val });
        if (val === 'on') {
            startWakeWordListener();
            showNinjaToast('Veille Hey Tranche activee.');
        } else {
            stopWakeWordListener();
            loadHealth();
        }
    });
    document.getElementById('sfxSelect').addEventListener('change', (e) => {
        const val = e.target.value;
        setSessionKey('sfx_enabled', val);
        persistServerPrefs({ sfxEnabled: val });
        if (window.TrancheSFX) {
            window.TrancheSFX.setEnabled(val !== 'off');
            if (val !== 'off') window.TrancheSFX.playChime();
        }
    });
    const vidSelect = document.getElementById('voiceIdEnforceSelect');
    if (vidSelect) {
        vidSelect.addEventListener('change', (e) => {
            setSessionKey('voice_id_enforce', e.target.value);
            persistServerPrefs({ voiceIdEnforce: e.target.value });
        });
    }
    const enrollBtn = document.getElementById('enrollVoiceIdBtn');
    if (enrollBtn) {
        enrollBtn.addEventListener('click', handleEnrollVoiceId);
    }

    if (window.TrancheMobile?.isNative?.()) {
        const saveBtn = document.getElementById('saveKeysBtn');
        if (saveBtn) saveBtn.textContent = 'Enregistrer sur l\'appareil';
        const voiceIdField = document.getElementById('voiceIdEnforceSelect')?.closest('.field');
        if (voiceIdField) voiceIdField.hidden = true;
        const enrollBtn = document.getElementById('enrollVoiceIdBtn');
        if (enrollBtn) enrollBtn.hidden = true;

        const updSec = document.getElementById('appUpdatesSection');
        if (updSec) updSec.hidden = false;
        const dlLinkEl = document.getElementById('downloadApkLink');
        dlLinkEl?.addEventListener('click', (e) => {
            const url = String(dlLinkEl.getAttribute('href') || '');
            const plugin = window.Capacitor?.Plugins?.TrancheLocalLlm;
            if (plugin && typeof plugin.openExternalApkUrl === 'function' && /^https:\/\/github\.com\/Tranche-X1\/tranche-ai-(android|releases)\/releases\/download\//i.test(url)) {
                e.preventDefault();
                plugin.openExternalApkUrl({ url }).catch(() => { window.open(url, '_blank', 'noopener'); });
            }
        });
        const localSec = document.getElementById('mobileLocalModelSection');
        const localSel = document.getElementById('localModelSelect');
        const localGpuSel = document.getElementById('localGpuSelect');
        const localTxt = document.getElementById('localModelStatusText');
        const dlBtn = document.getElementById('downloadLocalModelBtn');
        const delBtn = document.getElementById('deleteLocalModelBtn');
        if (localSec) localSec.hidden = false;
        if (localSel) {
            localSel.value = getSessionKey('local_model_id') || 'qwen-1.5b';
        }
        if (localGpuSel) {
            localGpuSel.value = getSessionKey('local_gpu') || 'off';
            localGpuSel.addEventListener('change', () => {
                setSessionKey('local_gpu', localGpuSel.value);
            });
        }

        const currentLocalModelId = () => localSel?.value || getSessionKey('local_model_id') || 'qwen-1.5b';
        let localDownloading = false;
        const refreshLocalModelUi = async () => {
            const id = currentLocalModelId();
            const st = await window.TrancheMobile.getLocalModelStatus(id);
            localDownloading = Boolean(st?.downloading);
            if (st?.ready) {
                if (localTxt) localTxt.textContent = `Prêt : ${st.modelName || id}`;
                if (dlBtn) { dlBtn.textContent = 'Modèle installé ✓'; dlBtn.disabled = true; }
                if (delBtn) delBtn.hidden = false;
            } else if (st?.downloading) {
                if (localTxt) localTxt.textContent = `Téléchargement : ${st.percent || st.progress || 0}% (${st.downloadedMb || 0} / ${st.totalMb || 0} Mo)`;
                if (dlBtn) { dlBtn.textContent = 'Annuler le téléchargement'; dlBtn.disabled = false; }
                if (delBtn) delBtn.hidden = true;
            } else {
                const resumeTxt = (st?.downloadedMb || 0) > 10 ? ` (reprise ${st.downloadedMb} Mo)` : '';
                if (localTxt) localTxt.textContent = `${st?.modelName || id} : Non téléchargé${resumeTxt}`;
                if (dlBtn) { dlBtn.textContent = resumeTxt ? 'Reprendre le téléchargement' : `Télécharger ${st?.modelName || 'le modèle'}`; dlBtn.disabled = false; }
                if (delBtn) delBtn.hidden = (st?.downloadedMb || 0) <= 10;
            }
        };

        localSel?.addEventListener('change', () => {
            setSessionKey('local_model_id', localSel.value);
            refreshLocalModelUi();
            loadHealth();
        });

        window.TrancheMobile.onLocalModelProgress((ev) => {
            if (ev?.modelId && ev.modelId !== currentLocalModelId()) return;
            if (ev?.status === 'downloading') {
                localDownloading = true;
                if (localTxt) localTxt.textContent = `Téléchargement : ${ev.percent || 0}% (${ev.downloadedMb || 0} / ${ev.totalMb || 0} Mo)`;
                if (dlBtn) { dlBtn.textContent = 'Annuler le téléchargement'; dlBtn.disabled = false; }
                if (delBtn) delBtn.hidden = true;
            } else if (ev?.status === 'ready') {
                localDownloading = false;
                refreshLocalModelUi();
                loadHealth();
            } else if (ev?.status === 'error') {
                localDownloading = false;
                if (localTxt) localTxt.textContent = `Erreur : ${ev.error || 'téléchargement interrompu'}`;
                if (dlBtn) { dlBtn.textContent = 'Reprendre le téléchargement'; dlBtn.disabled = false; }
            } else if (ev?.status === 'cancelled') {
                localDownloading = false;
                refreshLocalModelUi();
            }
        });

        dlBtn?.addEventListener('click', async () => {
            if (localDownloading) {
                await window.TrancheMobile.cancelLocalModelDownload();
                return;
            }
            localDownloading = true;
            if (localTxt) localTxt.textContent = 'Connexion à Hugging Face...';
            if (dlBtn) dlBtn.textContent = 'Annuler le téléchargement';
            await window.TrancheMobile.downloadLocalModel(currentLocalModelId());
        });

        delBtn?.addEventListener('click', async () => {
            await window.TrancheMobile.deleteLocalModel(currentLocalModelId());
            await refreshLocalModelUi();
            await loadHealth();
        });

        refreshLocalModelUi();
    }

    document.getElementById('saveKeysBtn').addEventListener('click', async () => {
        const provider = document.getElementById('providerSelect').value;
        const gwVal = document.getElementById('keyGatewayToken')?.value || '';
        const dsVal = document.getElementById('keyDeepSeek').value.trim();
        const gqVal = document.getElementById('keyGroq').value.trim();
        const gmVal = document.getElementById('keyGemini').value.trim();
        const anVal = document.getElementById('keyAnthropic')?.value.trim() || '';
        const ntVal = document.getElementById('keyNotion').value.trim();
        const azVal = document.getElementById('keyAzureSpeech').value.trim();
        const azReg = document.getElementById('regionAzureSpeech').value.trim() || 'francecentral';

        setSessionKey('provider', provider);
        setSessionKey('gateway_token', gwVal);
        if (window.TrancheMobile?.isNative?.()) {
            setSessionKey('deepseek', dsVal);
            setSessionKey('groq', gqVal);
            setSessionKey('gemini', gmVal);
            setSessionKey('anthropic', anVal);
            setSessionKey('notion', ntVal);
            setSessionKey('azure_speech', azVal);
            setSessionKey('azure_region', azReg);
            setSessionKey('task_mode', document.getElementById('taskModeSelect')?.value || 'auto');
            setSessionKey('auto_speak', document.getElementById('autoSpeakSelect')?.value || 'on');
            setSessionKey('wake_word', document.getElementById('wakeWordSelect')?.value || 'on');
            setSessionKey('sfx_enabled', document.getElementById('sfxSelect')?.value || 'on');
            const saveBtn = document.getElementById('saveKeysBtn');
            if (saveBtn) {
                saveBtn.textContent = 'Enregistré ✓';
                setTimeout(() => { saveBtn.textContent = 'Enregistrer sur l\'appareil'; }, 2200);
            }
            await Promise.all([loadHealth(), loadVoices()]);
            return;
        }
        if (dsVal) setSessionKey('deepseek', dsVal);
        if (gqVal) setSessionKey('groq', gqVal);
        if (gmVal) setSessionKey('gemini', gmVal);
        if (anVal) setSessionKey('anthropic', anVal);
        if (ntVal) setSessionKey('notion', ntVal);
        if (azVal) setSessionKey('azure_speech', azVal);
        setSessionKey('azure_region', azReg);

        const secretsPayload = {};
        if (dsVal) secretsPayload.deepseekKey = dsVal;
        if (gqVal) secretsPayload.groqKey = gqVal;
        if (gmVal) secretsPayload.geminiKey = gmVal;
        if (anVal) secretsPayload.anthropicKey = anVal;
        if (ntVal) secretsPayload.notionKey = ntVal;
        if (azVal) secretsPayload.azureSpeechKey = azVal;

        const prefsPayload = {
            provider,
            azureSpeechRegion: azReg,
            autoSpeak: document.getElementById('autoSpeakSelect').value,
            wakeWord: document.getElementById('wakeWordSelect').value,
            sfxEnabled: document.getElementById('sfxSelect').value,
            localLlmUrl: (document.getElementById('localLlmUrlInput')?.value || '').trim()
        };

        const savedOk = await persistServerPrefs(prefsPayload, secretsPayload);
        // Vide les champs mot de passe apres chiffrement dans le coffre PC
        for (const id of ['keyDeepSeek', 'keyGroq', 'keyGemini', 'keyAnthropic', 'keyNotion', 'keyAzureSpeech']) {
            const el = document.getElementById(id);
            if (el) el.value = '';
            setSessionKey(id.replace('key', '').toLowerCase(), '');
        }
        await loadServerSettings();
        await loadVoices();
        const activeVoice = document.getElementById('voiceSelect').value;
        await persistServerPrefs({ voiceId: activeVoice });
        await loadHealth();
        showNinjaToast(savedOk ? 'Cles chiffrees et sauvegardees sur le PC !' : 'Cles enregistrees pour la session.');
        toggleDrawer(false);
    });

    const pcLocalSec = document.getElementById('pcLocalLlmSection');
    if (pcLocalSec && window.TrancheMobile?.isNative?.()) pcLocalSec.hidden = true;
    const detectLocalBtn = document.getElementById('detectLocalLlmBtn');
    const pcLocalStatusEl = document.getElementById('pcLocalLlmStatusText');
    if (detectLocalBtn && !window.TrancheMobile?.isNative?.()) {
        const runLocalProbe = async (silent = false) => {
            if (!silent && pcLocalStatusEl) pcLocalStatusEl.textContent = 'Recherche LM Studio / Ollama...';
            const customUrl = (document.getElementById('localLlmUrlInput')?.value || '').trim();
            const qs = customUrl ? `?url=${encodeURIComponent(customUrl)}` : '';
            try {
                const r = await fetch(`/api/local/probe${qs}`, { headers: buildAuthHeaders() });
                const d = await r.json();
                const st = d?.localStatus || {};
                if (st.online) {
                    const modelLabel = st.model || 'modèle chargé';
                    if (pcLocalStatusEl) pcLocalStatusEl.textContent = `En ligne (${st.engine}) : ${modelLabel}`;
                    const urlEl = document.getElementById('localLlmUrlInput');
                    if (urlEl && !urlEl.value && st.url) {
                        urlEl.value = st.url.replace(/\/v1\/chat\/completions$/i, '');
                    }
                    if (!silent) showNinjaToast(`IA locale détectée : ${modelLabel}`);
                } else {
                    if (pcLocalStatusEl) pcLocalStatusEl.textContent = 'Hors ligne. Démarrez le serveur LM Studio ou Ollama.';
                    if (!silent) showNinjaToast('Aucun serveur IA local détecté.');
                }
            } catch (_) {
                if (pcLocalStatusEl) pcLocalStatusEl.textContent = 'Erreur de détection locale.';
            }
        };
        detectLocalBtn.addEventListener('click', () => runLocalProbe(false));
        runLocalProbe(true);
    }

    const chatInputEl = document.getElementById('chatInput');
    const chatFormEl = document.getElementById('chatForm');
    if (chatInputEl) {
        const autoResizeComposer = () => {
            chatInputEl.style.height = 'auto';
            chatInputEl.style.height = `${Math.min(chatInputEl.scrollHeight, 160)}px`;
        };
        chatInputEl.addEventListener('input', autoResizeComposer);
        chatInputEl.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                chatFormEl?.requestSubmit();
            }
        });
    }

    chatFormEl.addEventListener('submit', (e) => {
        e.preventDefault();
        unlockAudioPlayback();
        const input = document.getElementById('chatInput');
        const msg = input.value.trim();
        if (!msg && state.pendingAttachments.length === 0) return;
        input.value = '';
        input.style.height = 'auto';
        if (msg.toLowerCase() === '/ninja') {
            summonNinja(false);
            triggerKageBunshin();
            return;
        }
        if (msg.toLowerCase() === '/ombre') {
            summonNinja(false);
            triggerShadowMode();
            return;
        }
        if (msg.toLowerCase() === '/bois') {
            ninjaState.present = true;
            triggerKawarimiLog();
            return;
        }
        if (msg.toLowerCase() === '/secoue') {
            triggerNinjaDizzy();
            return;
        }
        if (msg.toLowerCase() === '/tombe') {
            startPhysicsFall((Math.random() - 0.5) * 28, -14);
            return;
        }
        sendMessage(msg);
    });
});
