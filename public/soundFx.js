/**
 * Moteur audio synthetique Web Audio API pour Tranche AI.
 * Zero fichier externe, zero latence, volume doux et desactivable.
 */

const TrancheSFX = (() => {
    let audioCtx = null;
    let enabled = true;

    function getCtx() {
        if (!enabled) return null;
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return null;
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') {
            audioCtx.resume().catch(() => {});
        }
        return audioCtx;
    }

    function setEnabled(val) {
        enabled = Boolean(val);
    }

    function playPoof() {
        const ctx = getCtx();
        if (!ctx) return;
        const now = ctx.currentTime;

        // Souffle de fumee filtre
        const bufferSize = Math.floor(ctx.sampleRate * 0.24);
        const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
            data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (bufferSize * 0.32));
        }
        const noise = ctx.createBufferSource();
        noise.buffer = buffer;

        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(950, now);
        filter.frequency.exponentialRampToValueAtTime(260, now + 0.22);
        filter.Q.value = 1.2;

        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.16, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.24);

        noise.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        noise.start(now);

        // Petit impact sourd
        const osc = ctx.createOscillator();
        const oGain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(150, now);
        osc.frequency.exponentialRampToValueAtTime(55, now + 0.12);
        oGain.gain.setValueAtTime(0.11, now);
        oGain.gain.exponentialRampToValueAtTime(0.001, now + 0.13);
        osc.connect(oGain);
        oGain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.14);
    }

    function playBonk() {
        const ctx = getCtx();
        if (!ctx) return;
        const now = ctx.currentTime;

        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(340, now);
        osc.frequency.exponentialRampToValueAtTime(105, now + 0.14);
        gain.gain.setValueAtTime(0.16, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.16);

        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(now);
        osc.stop(now + 0.17);
    }

    function playLogDrop() {
        const ctx = getCtx();
        if (!ctx) return;
        const now = ctx.currentTime;

        const knock = (offset, freq, vol) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + offset);
            osc.frequency.exponentialRampToValueAtTime(freq * 0.65, now + offset + 0.08);
            gain.gain.setValueAtTime(vol, now + offset);
            gain.gain.exponentialRampToValueAtTime(0.001, now + offset + 0.09);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + offset);
            osc.stop(now + offset + 0.1);
        };
        knock(0.08, 420, 0.14);
        knock(0.24, 360, 0.08);
    }

    function playShuriken() {
        const ctx = getCtx();
        if (!ctx) return;
        const now = ctx.currentTime;

        const bufferSize = Math.floor(ctx.sampleRate * 0.28);
        const buffer = ctx.createBuffer(1, bufferSize, ctx.sampleRate);
        const data = buffer.getChannelData(0);
        for (let i = 0; i < bufferSize; i++) {
            data[i] = (Math.random() * 2 - 1) * Math.sin((i / bufferSize) * Math.PI);
        }
        const noise = ctx.createBufferSource();
        noise.buffer = buffer;

        const filter = ctx.createBiquadFilter();
        filter.type = 'bandpass';
        filter.frequency.setValueAtTime(600, now);
        filter.frequency.exponentialRampToValueAtTime(2400, now + 0.14);
        filter.frequency.exponentialRampToValueAtTime(800, now + 0.28);
        filter.Q.value = 3.2;

        const gain = ctx.createGain();
        gain.gain.setValueAtTime(0.11, now);
        gain.gain.exponentialRampToValueAtTime(0.001, now + 0.28);

        noise.connect(filter);
        filter.connect(gain);
        gain.connect(ctx.destination);
        noise.start(now);
    }

    function playChime() {
        const ctx = getCtx();
        if (!ctx) return;
        const now = ctx.currentTime;

        const note = (offset, freq, dur) => {
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            osc.type = 'sine';
            osc.frequency.setValueAtTime(freq, now + offset);
            gain.gain.setValueAtTime(0.075, now + offset);
            gain.gain.exponentialRampToValueAtTime(0.001, now + offset + dur);
            osc.connect(gain);
            gain.connect(ctx.destination);
            osc.start(now + offset);
            osc.stop(now + offset + dur + 0.01);
        };
        note(0, 587.33, 0.18);
        note(0.09, 880, 0.24);
    }

    return {
        setEnabled,
        playPoof,
        playBonk,
        playLogDrop,
        playShuriken,
        playChime
    };
})();
