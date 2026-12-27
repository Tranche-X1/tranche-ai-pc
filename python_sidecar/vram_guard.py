"""
Garde-fou VRAM 12 Go NVIDIA pour Tranche AI (Jalon V1).
Mesure la VRAM libre via nvidia-smi (sans shell) afin d'eviter tout conflit OOM
avec LM Studio lors du chargement de faster-whisper.
"""

import subprocess
from typing import Dict, Any

MIN_FREE_VRAM_MIB_FOR_CUDA = 2500


def probe_nvidia_vram() -> Dict[str, Any]:
    try:
        proc = subprocess.run(
            [
                "nvidia-smi",
                "--query-gpu=name,memory.total,memory.free,memory.used",
                "--format=csv,noheader,nounits",
            ],
            capture_output=True,
            text=True,
            shell=False,
            timeout=2.0,
            check=False,
        )
        if proc.returncode != 0 or not proc.stdout.strip():
            return {"gpu_available": False, "total_mib": 0, "free_mib": 0, "used_mib": 0, "name": ""}

        first_line = proc.stdout.strip().splitlines()[0]
        parts = [p.strip() for p in first_line.split(",")]
        if len(parts) < 4:
            return {"gpu_available": False, "total_mib": 0, "free_mib": 0, "used_mib": 0, "name": ""}

        name = parts[0][:80]
        total_mib = int(float(parts[1]))
        free_mib = int(float(parts[2]))
        used_mib = int(float(parts[3]))
        return {
            "gpu_available": True,
            "name": name,
            "total_mib": total_mib,
            "free_mib": free_mib,
            "used_mib": used_mib,
        }
    except Exception:
        return {"gpu_available": False, "total_mib": 0, "free_mib": 0, "used_mib": 0, "name": ""}


def select_whisper_runtime() -> Dict[str, Any]:
    vram = probe_nvidia_vram()
    if vram["gpu_available"] and vram["free_mib"] >= MIN_FREE_VRAM_MIB_FOR_CUDA:
        return {
            "device": "cuda",
            "compute_type": "int8_float16",
            "reason": f"VRAM libre suffisante ({vram['free_mib']} MiB >= {MIN_FREE_VRAM_MIB_FOR_CUDA} MiB)",
            "vram": vram,
        }
    return {
        "device": "cpu",
        "compute_type": "int8",
        "reason": "Repli CPU int8 (0 Mo VRAM) pour preserver LM Studio",
        "vram": vram,
    }
