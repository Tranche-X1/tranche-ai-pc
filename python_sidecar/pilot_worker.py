"""
Worker Mode Pilot Windows securise pour Tranche AI (Jalon V3).
Adapte et durci depuis l'approche uiautomation Win32 d'OpenUltron (Apache-2.0) :
- Double kill-switch physique (touche Echap ou mouvement souris > 35 px)
- Liste noire stricte de fenetres critiques (terminaux, registre, UAC, gestionnaires MDP, paiement)
- Refus absolu des champs mot de passe (IsPassword) et neutralisation des modificateurs clavier
"""

import ctypes
import re
import sys
import time
from typing import Any, Dict, List

ALLOWED_ACTIONS = {"focus_window", "click_control", "type_text"}

FORBIDDEN_WINDOW_RE = re.compile(
    r"(powershell|cmd\.exe|invite de commandes|windows terminal|regedit|registre|"
    r"taskmgr|gestionnaire des taches|1password|bitwarden|keepass|credential|"
    r"controle de compte|uac|paiement|checkout|banque|carte bancaire|metamask)",
    re.IGNORECASE,
)

FORBIDDEN_CONTROL_RE = re.compile(
    r"(password|mot de passe|passcode|code pin|cvv|cvc|secret|api key|token)",
    re.IGNORECASE,
)

VK_ESCAPE = 0x1B
MOUSE_MOVE_ABORT_PX = 35


class POINT(ctypes.Structure):
    _fields_ = [("x", ctypes.c_long), ("y", ctypes.c_long)]


def _get_cursor_pos() -> tuple:
    if sys.platform != "win32":
        return (0, 0)
    pt = POINT()
    ctypes.windll.user32.GetCursorPos(ctypes.byref(pt))
    return (int(pt.x), int(pt.y))


def _is_escape_pressed() -> bool:
    if sys.platform != "win32":
        return False
    state = ctypes.windll.user32.GetAsyncKeyState(VK_ESCAPE)
    return bool(state & 0x8000)


def check_kill_switch(initial_pos: tuple = None):
    if _is_escape_pressed():
        raise RuntimeError("Kill-switch actif : touche Echap pressee.")
    if initial_pos is not None:
        cur = _get_cursor_pos()
        dist = abs(cur[0] - initial_pos[0]) + abs(cur[1] - initial_pos[1])
        if dist > MOUSE_MOVE_ABORT_PX:
            raise RuntimeError("Kill-switch actif : mouvement physique de la souris detecte.")


def is_forbidden_window(title: str, class_name: str = "") -> bool:
    combined = f"{title or ''} {class_name or ''}"
    return bool(FORBIDDEN_WINDOW_RE.search(combined))


def sanitize_typed_text(raw: str) -> str:
    """Supprime les caracteres de controle et neutralise les modificateurs SendKeys."""
    clean = re.sub(r"[\r\n\x00-\x08\x0b-\x1f\x7f]", " ", str(raw or ""))
    # Retire les accolades/modificateurs speciaux SendKeys ({Enter}, ^, %, +, ~)
    clean = re.sub(r"[{}\[\]^%+~]", "", clean).strip()
    if not clean:
        raise ValueError("Texte a saisir vide apres assainissement.")
    return clean[:400]


def list_safe_windows() -> List[Dict[str, Any]]:
    if sys.platform != "win32":
        raise RuntimeError("Mode Pilot disponible uniquement sous Windows.")
    import uiautomation as auto

    root = auto.GetRootControl()
    windows = []
    for win in root.GetChildren():
        title = (win.Name or "").strip()
        cls = (win.ClassName or "").strip()
        if not title:
            continue
        blocked = is_forbidden_window(title, cls)
        windows.append(
            {
                "title": title[:120],
                "className": cls[:64],
                "blocked": blocked,
            }
        )
        if len(windows) >= 30:
            break
    return windows


def inspect_window_controls(window_title: str) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise RuntimeError("Mode Pilot disponible uniquement sous Windows.")
    clean_query = str(window_title or "").strip()
    if not clean_query:
        raise ValueError("Titre de fenetre requis.")
    if is_forbidden_window(clean_query):
        raise PermissionError("Inspection refusee : fenetre sur liste noire de securite.")

    import uiautomation as auto

    target = None
    for win in auto.GetRootControl().GetChildren():
        title = (win.Name or "").strip()
        if title and clean_query.lower() in title.lower():
            if is_forbidden_window(title, win.ClassName or ""):
                raise PermissionError("Inspection refusee : fenetre sensible detectee.")
            target = win
            break

    if target is None:
        raise LookupError(f"Fenetre introuvable : {clean_query[:80]}")

    controls = []
    for ctrl, depth in auto.WalkControl(target, includeTop=False, maxDepth=4):
        name = (ctrl.Name or "").strip()
        ctype = (ctrl.ControlTypeName or "").strip()
        if not name:
            continue
        # Ignore strictement tout champ mot de passe
        is_pwd = False
        try:
            is_pwd = bool(ctrl.IsPassword)
        except Exception:
            is_pwd = False
        if is_pwd or FORBIDDEN_CONTROL_RE.search(name):
            continue
        if ctype in ("ButtonControl", "EditControl", "HyperlinkControl", "MenuItemControl", "TabItemControl"):
            controls.append({"name": name[:100], "type": ctype, "depth": depth})
        if len(controls) >= 40:
            break

    return {"windowTitle": (target.Name or "")[:120], "controls": controls}


def execute_pilot_action(payload: Dict[str, Any]) -> Dict[str, Any]:
    if sys.platform != "win32":
        raise RuntimeError("Mode Pilot disponible uniquement sous Windows.")

    action = str(payload.get("actionType") or "").strip()
    if action not in ALLOWED_ACTIONS:
        raise ValueError(f"Action Pilot non autorisee : {action}")

    win_query = str(payload.get("windowTitle") or "").strip()
    if not win_query:
        raise ValueError("Titre de fenetre cible requis.")
    if is_forbidden_window(win_query):
        raise PermissionError("Action Pilot bloquee : fenetre cible interdite.")

    start_mouse = _get_cursor_pos()
    check_kill_switch(start_mouse)

    import uiautomation as auto

    target_win = None
    for win in auto.GetRootControl().GetChildren():
        title = (win.Name or "").strip()
        if title and win_query.lower() in title.lower():
            if is_forbidden_window(title, win.ClassName or ""):
                raise PermissionError("Action Pilot bloquee : fenetre sensible detectee.")
            target_win = win
            break

    if target_win is None:
        raise LookupError(f"Fenetre cible introuvable : {win_query[:80]}")

    target_win.SetActive()
    time.sleep(0.12)
    check_kill_switch(start_mouse)

    if action == "focus_window":
        return {"executed": True, "actionType": action, "windowTitle": (target_win.Name or "")[:120]}

    ctrl_query = str(payload.get("controlName") or "").strip()
    if not ctrl_query:
        raise ValueError("Nom du controle UI requis.")
    if FORBIDDEN_CONTROL_RE.search(ctrl_query):
        raise PermissionError("Action Pilot bloquee : controle sensible interdit.")

    matched_ctrl = None
    for ctrl, _ in auto.WalkControl(target_win, includeTop=False, maxDepth=5):
        cname = (ctrl.Name or "").strip()
        if cname and ctrl_query.lower() == cname.lower():
            matched_ctrl = ctrl
            break

    if matched_ctrl is None:
        raise LookupError(f"Controle UI introuvable : {ctrl_query[:80]}")

    try:
        if bool(matched_ctrl.IsPassword):
            raise PermissionError("Refus absolu : interaction interdite sur un champ mot de passe.")
    except PermissionError:
        raise
    except Exception:
        pass

    check_kill_switch(start_mouse)

    if action == "click_control":
        matched_ctrl.Click(simulateMove=False)
        return {
            "executed": True,
            "actionType": action,
            "windowTitle": (target_win.Name or "")[:120],
            "controlName": (matched_ctrl.Name or "")[:100],
        }

    if action == "type_text":
        safe_text = sanitize_typed_text(payload.get("text") or "")
        matched_ctrl.Click(simulateMove=False)
        check_kill_switch(start_mouse)
        matched_ctrl.SendKeys(safe_text, interval=0.01)
        return {
            "executed": True,
            "actionType": action,
            "windowTitle": (target_win.Name or "")[:120],
            "controlName": (matched_ctrl.Name or "")[:100],
            "charsTyped": len(safe_text),
        }

    raise ValueError("Action inconnue.")
