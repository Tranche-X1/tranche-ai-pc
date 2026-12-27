"""
Micro-service local Sidecar Vocal pour Tranche AI (Jalon V1).
Ecoute exclusivement sur 127.0.0.1:5095 et exige un jeton X-Sidecar-Token
verifie en temps constant (hmac.compare_digest).
"""

import base64
import hmac
import io
import json
import os
import tempfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from typing import Tuple

from vram_guard import probe_nvidia_vram, select_whisper_runtime
from voice_id import (
    DEFAULT_THRESHOLD,
    extract_embedding,
    is_wespeaker_ready,
    verify_speaker,
)
from pilot_worker import (
    execute_pilot_action,
    inspect_window_controls,
    list_safe_windows,
)

HOST = "127.0.0.1"
PORT = int(os.environ.get("TRANCHE_SIDECAR_PORT", "5095"))
SIDECAR_TOKEN = os.environ.get("TRANCHE_SIDECAR_TOKEN", "").strip()
MAX_BODY_BYTES = 8 * 1024 * 1024

_whisper_cache = {"model": None, "device": None, "model_size": None}
_oww_model = None
_WAKE_RE = None


def _get_oww_model():
    global _oww_model
    if _oww_model is not None:
        return _oww_model
    from openwakeword.model import Model
    custom_onnx = os.path.join(os.path.dirname(__file__), "models", "hey_tranche.onnx")
    if os.path.isfile(custom_onnx):
        _oww_model = Model(wakeword_models=[custom_onnx], inference_framework="onnx")
    else:
        _oww_model = Model(inference_framework="onnx")
    return _oww_model


def _detect_offline_wake(audio_bytes: bytes) -> dict:
    import re
    import numpy as np
    import soundfile as sf

    global _WAKE_RE
    if _WAKE_RE is None:
        _WAKE_RE = re.compile(
            r"\b(?:hey|he|eh|et|ok|okay|dis|salut)\s+(?:tranche|tranches|tronche|tranch|trench|trans)\b|^(?:tranche|tronche)\b",
            re.IGNORECASE,
        )

    data, sr = sf.read(io.BytesIO(audio_bytes), dtype="int16", always_2d=True)
    mono = data[:, 0]
    if sr != 16000 and len(mono) > 0:
        ratio = 16000.0 / float(sr)
        idx = (np.arange(int(len(mono) * ratio)) / ratio).astype(np.int32)
        idx = np.clip(idx, 0, len(mono) - 1)
        mono = mono[idx]

    # 1) Sonde rapide openwakeword CPU (0 Mo VRAM) si modele custom present
    custom_onnx = os.path.join(os.path.dirname(__file__), "models", "hey_tranche.onnx")
    if os.path.isfile(custom_onnx):
        oww = _get_oww_model()
        oww.reset()
        best_score = 0.0
        for i in range(0, len(mono), 1280):
            frame = mono[i : i + 1280]
            if len(frame) < 1280:
                frame = np.pad(frame, (0, 1280 - len(frame)))
            preds = oww.predict(frame)
            for v in preds.values():
                best_score = max(best_score, float(v))
        if best_score >= 0.5:
            return {"detected": True, "engine": "openwakeword-onnx", "score": round(best_score, 4), "transcript": "hey tranche"}

    # 2) Detection locale "Hey Tranche" via faster-whisper sur l'echantillon court
    text, engine = _transcribe_faster_whisper(audio_bytes, "fr")
    matched = bool(_WAKE_RE.search(text))
    return {"detected": matched, "engine": engine, "score": 1.0 if matched else 0.0, "transcript": text}


def _check_optional_pkg(mod_name: str) -> bool:
    try:
        __import__(mod_name)
        return True
    except Exception:
        return False


def _transcribe_faster_whisper(audio_bytes: bytes, language: str = "fr") -> Tuple[str, str]:
    from faster_whisper import WhisperModel

    runtime = select_whisper_runtime()
    device = runtime["device"]
    compute_type = runtime["compute_type"]
    model_size = os.environ.get("TRANCHE_WHISPER_MODEL", "small").strip() or "small"

    if (
        _whisper_cache["model"] is None
        or _whisper_cache["device"] != device
        or _whisper_cache["model_size"] != model_size
    ):
        _whisper_cache["model"] = WhisperModel(
            model_size,
            device=device,
            compute_type=compute_type,
        )
        _whisper_cache["device"] = device
        _whisper_cache["model_size"] = model_size

    with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as tmp:
        tmp.write(audio_bytes)
        tmp_path = tmp.name

    try:
        segments, _ = _whisper_cache["model"].transcribe(
            tmp_path,
            language=(language or "fr")[:5],
            vad_filter=True,
            beam_size=2,
        )
        text = " ".join(seg.text.strip() for seg in segments).strip()
        return text, f"faster-whisper-{model_size}-{device}"
    finally:
        try:
            os.remove(tmp_path)
        except OSError:
            pass


class SidecarHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        return  # Silence les logs HTTP pour eviter toute fuite

    def _send_json(self, status: int, payload: dict):
        raw = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def _is_authorized(self) -> bool:
        if len(SIDECAR_TOKEN) < 24:
            return False
        provided = (self.headers.get("X-Sidecar-Token") or "").strip()
        if not provided:
            return False
        return hmac.compare_digest(provided.encode("utf-8"), SIDECAR_TOKEN.encode("utf-8"))

    def _read_json_body(self) -> dict:
        length = int(self.headers.get("Content-Length") or "0")
        if length <= 0 or length > MAX_BODY_BYTES:
            raise ValueError("Charge utile hors limites.")
        raw = self.rfile.read(length)
        return json.loads(raw.decode("utf-8"))

    def do_GET(self):
        if self.path == "/health":
            if not self._is_authorized():
                self._send_json(401, {"ok": False, "error": "Jeton sidecar invalide."})
                return
            self._send_json(
                200,
                {
                    "ok": True,
                    "openwakeword_installed": _check_optional_pkg("openwakeword"),
                    "faster_whisper_installed": _check_optional_pkg("faster_whisper"),
                    "onnxruntime_installed": _check_optional_pkg("onnxruntime"),
                    "uiautomation_installed": _check_optional_pkg("uiautomation"),
                    "wespeaker_model_ready": is_wespeaker_ready(),
                    "whisper_runtime": select_whisper_runtime(),
                    "vram": probe_nvidia_vram(),
                },
            )
            return
        if self.path == "/pilot/windows":
            if not self._is_authorized():
                self._send_json(401, {"ok": False, "error": "Jeton sidecar invalide."})
                return
            try:
                self._send_json(200, {"ok": True, "windows": list_safe_windows()})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return
        self._send_json(404, {"ok": False, "error": "Route introuvable."})

    def do_POST(self):
        if not self._is_authorized():
            self._send_json(401, {"ok": False, "error": "Jeton sidecar invalide."})
            return

        try:
            body = self._read_json_body()
        except Exception as exc:
            self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if self.path == "/voice-id/extract":
            try:
                audio_b64 = str(body.get("audioBase64") or "")
                audio_bytes = base64.b64decode(audio_b64, validate=True)
                emb = extract_embedding(audio_bytes)
                self._send_json(200, {"ok": True, "embedding": emb, "dims": len(emb)})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if self.path == "/voice-id/verify":
            try:
                audio_b64 = str(body.get("audioBase64") or "")
                owner_emb = body.get("ownerEmbedding") or []
                threshold = float(body.get("threshold") or DEFAULT_THRESHOLD)
                audio_bytes = base64.b64decode(audio_b64, validate=True)
                res = verify_speaker(audio_bytes, owner_emb, threshold)
                self._send_json(200, {"ok": True, **res})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if self.path == "/stt/transcribe":
            try:
                audio_b64 = str(body.get("audioBase64") or "")
                lang = str(body.get("language") or "fr")
                audio_bytes = base64.b64decode(audio_b64, validate=True)
                text, engine = _transcribe_faster_whisper(audio_bytes, lang)
                self._send_json(200, {"ok": True, "text": text, "engine": engine})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if self.path == "/wake/detect":
            try:
                audio_b64 = str(body.get("audioBase64") or "")
                audio_bytes = base64.b64decode(audio_b64, validate=True)
                res = _detect_offline_wake(audio_bytes)
                self._send_json(200, {"ok": True, **res})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if self.path == "/pilot/inspect":
            try:
                win_title = str(body.get("windowTitle") or "")
                res = inspect_window_controls(win_title)
                self._send_json(200, {"ok": True, **res})
            except PermissionError as exc:
                self._send_json(403, {"ok": False, "error": str(exc)})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        if self.path == "/pilot/execute":
            try:
                res = execute_pilot_action(body)
                self._send_json(200, {"ok": True, **res})
            except PermissionError as exc:
                self._send_json(403, {"ok": False, "error": str(exc)})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        self._send_json(404, {"ok": False, "error": "Route introuvable."})


def main():
    if len(SIDECAR_TOKEN) < 24:
        raise SystemExit("Erreur securite : TRANCHE_SIDECAR_TOKEN (>= 24 caracteres) requis.")
    server = HTTPServer((HOST, PORT), SidecarHandler)
    print(f"Tranche AI Voice Sidecar actif sur http://{HOST}:{PORT}", flush=True)
    server.serve_forever()


if __name__ == "__main__":
    main()
