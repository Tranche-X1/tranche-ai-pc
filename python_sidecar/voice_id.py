"""
Module Voice ID local pour Tranche AI (Jalon V1).
Adapte du pipeline WeSpeaker ResNet34 ONNX utilise par OpenUltron (Apache-2.0 / CC BY 4.0).
Force CPUExecutionProvider afin de consommer 0 Mo de VRAM sur la carte 12 Go.
"""

import io
import math
import os
from pathlib import Path
from typing import Dict, Any, List

import numpy as np

MAX_AUDIO_BYTES = 5 * 1024 * 1024
MIN_DURATION_SEC = 1.0
MAX_DURATION_SEC = 15.0
DEFAULT_THRESHOLD = 0.45

MODELS_DIR = Path(__file__).resolve().parent / "models"
WESPEAKER_ONNX_PATH = MODELS_DIR / "wespeaker_resnet34.onnx"

_ort_session = None


def is_wespeaker_ready() -> bool:
    return WESPEAKER_ONNX_PATH.is_file()


def _get_ort_session():
    global _ort_session
    if _ort_session is not None:
        return _ort_session
    if not is_wespeaker_ready():
        raise RuntimeError(
            "Modele WeSpeaker ONNX absent. Executez python_sidecar/setup_sidecar.ps1 pour le telecharger."
        )
    import onnxruntime as ort

    sess_opts = ort.SessionOptions()
    sess_opts.intra_op_num_threads = 2
    _ort_session = ort.InferenceSession(
        str(WESPEAKER_ONNX_PATH),
        sess_options=sess_opts,
        providers=["CPUExecutionProvider"],
    )
    return _ort_session


def _compute_fbank_80(waveform: np.ndarray, sample_rate: int = 16000) -> np.ndarray:
    """Calcule 80 log-mel filterbanks (fenetre 25ms, pas 10ms) attendus par WeSpeaker ResNet34."""
    frame_len = int(0.025 * sample_rate)
    frame_step = int(0.010 * sample_rate)
    n_fft = 512
    n_mels = 80

    if len(waveform) < frame_len:
        raise ValueError("Audio trop court pour Voice ID.")

    # Pre-emphase standard 0.97
    emph = np.append(waveform[0], waveform[1:] - 0.97 * waveform[:-1])
    num_frames = 1 + (len(emph) - frame_len) // frame_step
    indices = (
        np.tile(np.arange(0, frame_len), (num_frames, 1))
        + np.tile(np.arange(0, num_frames * frame_step, frame_step), (frame_len, 1)).T
    )
    frames = emph[indices.astype(np.int32, copy=False)] * np.hamming(frame_len)
    mag = np.abs(np.fft.rfft(frames, n_fft))
    pow_spec = (1.0 / n_fft) * (mag ** 2)

    low_mel = 0.0
    high_mel = 2595.0 * math.log10(1.0 + (sample_rate / 2.0) / 700.0)
    mel_points = np.linspace(low_mel, high_mel, n_mels + 2)
    hz_points = 700.0 * (10.0 ** (mel_points / 2595.0) - 1.0)
    bins = np.floor((n_fft + 1) * hz_points / sample_rate).astype(int)

    fbank = np.zeros((n_mels, int(n_fft // 2 + 1)), dtype=np.float32)
    for m in range(1, n_mels + 1):
        f_left, f_center, f_right = bins[m - 1], bins[m], bins[m + 1]
        if f_center == f_left:
            f_center += 1
        if f_right == f_center:
            f_right += 1
        for k in range(f_left, f_center):
            fbank[m - 1, k] = (k - f_left) / (f_center - f_left)
        for k in range(f_center, f_right):
            fbank[m - 1, k] = (f_right - k) / (f_right - f_center)

    feats = np.dot(pow_spec, fbank.T)
    feats = np.where(feats == 0, np.finfo(float).eps, feats)
    log_fbank = np.log(feats).astype(np.float32)
    # Normalisation CMN par trame
    log_fbank -= np.mean(log_fbank, axis=0, keepdims=True)
    return log_fbank


def decode_wav_mono_16k(audio_bytes: bytes) -> np.ndarray:
    if not audio_bytes or len(audio_bytes) > MAX_AUDIO_BYTES:
        raise ValueError("Taille audio invalide pour Voice ID (max 5 Mo).")
    import soundfile as sf

    data, sr = sf.read(io.BytesIO(audio_bytes), dtype="float32", always_2d=True)
    mono = np.mean(data, axis=1)
    if sr != 16000:
        # Re-echantillonnage lineaire simple vers 16 kHz
        duration = len(mono) / float(sr)
        target_len = int(duration * 16000)
        if target_len < 16000:
            raise ValueError("Echantillon vocal trop court (minimum 1 seconde).")
        mono = np.interp(
            np.linspace(0.0, 1.0, target_len, endpoint=False),
            np.linspace(0.0, 1.0, len(mono), endpoint=False),
            mono,
        ).astype(np.float32)

    dur = len(mono) / 16000.0
    if dur < MIN_DURATION_SEC or dur > MAX_DURATION_SEC:
        raise ValueError(f"Duree vocale hors bornes ({MIN_DURATION_SEC}s a {MAX_DURATION_SEC}s).")

    rms = float(np.sqrt(np.mean(mono ** 2)))
    if rms < 0.005:
        raise ValueError("Signal vocal trop faible ou silencieux.")

    # Coupe les silences en debut/fin pour stabiliser le CMN WeSpeaker
    abs_mono = np.abs(mono)
    peak = float(np.max(abs_mono))
    active = np.where(abs_mono > max(0.008, peak * 0.08))[0]
    if len(active) > 0:
        pad = int(0.10 * 16000)
        start = max(0, int(active[0]) - pad)
        end = min(len(mono), int(active[-1]) + pad)
        if (end - start) >= int(0.8 * 16000):
            mono = mono[start:end]
    return mono


def extract_embedding(audio_bytes: bytes) -> List[float]:
    pcm = decode_wav_mono_16k(audio_bytes)
    feats = _compute_fbank_80(pcm, 16000)
    sess = _get_ort_session()
    input_name = sess.get_inputs()[0].name
    outputs = sess.run(None, {input_name: feats[np.newaxis, :, :]})
    emb = np.asarray(outputs[0]).reshape(-1).astype(np.float32)
    norm = float(np.linalg.norm(emb))
    if norm <= 1e-8:
        raise RuntimeError("Empreinte vocale invalide.")
    emb = emb / norm
    return [round(float(x), 6) for x in emb.tolist()]


def cosine_similarity(vec_a: List[float], vec_b: List[float]) -> float:
    if not vec_a or not vec_b or len(vec_a) != len(vec_b):
        raise ValueError("Dimensions d'empreintes vocales incompatibles.")
    a = np.asarray(vec_a, dtype=np.float32)
    b = np.asarray(vec_b, dtype=np.float32)
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom <= 1e-8:
        return 0.0
    return float(np.dot(a, b) / denom)


def verify_speaker(
    audio_bytes: bytes,
    owner_embedding: List[float],
    threshold: float = DEFAULT_THRESHOLD,
) -> Dict[str, Any]:
    safe_thresh = max(0.30, min(0.90, float(threshold)))
    live_emb = extract_embedding(audio_bytes)
    score = cosine_similarity(live_emb, owner_embedding)
    return {
        "verified": score >= safe_thresh,
        "score": round(score, 4),
        "threshold": safe_thresh,
    }
