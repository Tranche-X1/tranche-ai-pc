use std::path::PathBuf;
use std::process::Stdio;
use tokio::io::AsyncWriteExt;
use tokio::process::Command;
use tokio::time::{timeout, Duration};

use crate::memory::ChatMessage;
use crate::security::{redact_secrets, strip_invisible_unicode};

pub const INSTALL_HINT: &str = "Installez Claude Code sur ce PC : irm https://claude.ai/install.ps1 | iex (ou npm install -g @anthropic-ai/claude-code) puis lancez claude login.";

const SAFE_ENV_KEYS: &[&str] = &[
    "PATH",
    "Path",
    "SYSTEMROOT",
    "SystemRoot",
    "COMSPEC",
    "ComSpec",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "TEMP",
    "TMP",
    "NODE_ENV",
];

#[derive(Debug, Clone)]
pub struct ClaudeSpawnSpec {
    pub command: PathBuf,
    pub base_args: Vec<String>,
    pub kind: &'static str,
}

pub fn build_safe_env(api_key: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for k in SAFE_ENV_KEYS {
        if let Ok(v) = std::env::var(k) {
            out.push(((*k).to_string(), v));
        }
    }
    let clean = api_key.trim();
    if !clean.is_empty() {
        out.push(("ANTHROPIC_API_KEY".into(), clean.to_string()));
    }
    out
}

pub fn resolve_claude_spawn_spec() -> Option<ClaudeSpawnSpec> {
    let user_profile = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_default();
    let local_app_data = std::env::var("LOCALAPPDATA").unwrap_or_default();
    let app_data = std::env::var("APPDATA").unwrap_or_default();

    let native_candidates = [
        (!user_profile.is_empty())
            .then(|| PathBuf::from(&user_profile).join(".local").join("bin").join("claude.exe")),
        (!local_app_data.is_empty())
            .then(|| PathBuf::from(&local_app_data).join("Programs").join("claude").join("claude.exe")),
        (!local_app_data.is_empty())
            .then(|| PathBuf::from(&local_app_data).join("Anthropic").join("claude").join("claude.exe")),
    ];

    for cand in native_candidates.into_iter().flatten() {
        if cand.is_file() {
            return Some(ClaudeSpawnSpec {
                command: cand,
                base_args: Vec::new(),
                kind: "native-exe",
            });
        }
    }

    if !app_data.is_empty() {
        let cli_js = PathBuf::from(&app_data)
            .join("npm")
            .join("node_modules")
            .join("@anthropic-ai")
            .join("claude-code")
            .join("cli.js");
        if cli_js.is_file() {
            if let Ok(node_path) = std::process::Command::new("where.exe")
                .arg("node.exe")
                .output()
            {
                if node_path.status.success() {
                    if let Some(first) = String::from_utf8_lossy(&node_path.stdout)
                        .lines()
                        .map(str::trim)
                        .find(|l| !l.is_empty())
                    {
                        return Some(ClaudeSpawnSpec {
                            command: PathBuf::from(first),
                            base_args: vec![cli_js.to_string_lossy().into_owned()],
                            kind: "node-cli",
                        });
                    }
                }
            }
        }
    }

    if let Ok(out) = std::process::Command::new("where.exe").arg("claude").output() {
        if out.status.success() {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let p = line.trim();
                if p.to_ascii_lowercase().ends_with(".exe") {
                    let pb = PathBuf::from(p);
                    if pb.is_file() {
                        return Some(ClaudeSpawnSpec {
                            command: pb,
                            base_args: Vec::new(),
                            kind: "path-bin",
                        });
                    }
                }
            }
        }
    }

    None
}

pub fn is_claude_installed() -> bool {
    resolve_claude_spawn_spec().is_some()
}

pub async fn run_claude_prompt(
    system: &str,
    messages: &[ChatMessage],
    timeout_secs: u64,
    api_key: &str,
) -> Result<String, String> {
    let spec = resolve_claude_spawn_spec()
        .ok_or_else(|| format!("Claude Code CLI non installe sur ce PC. {INSTALL_HINT}"))?;

    let mut parts = Vec::new();
    if !system.trim().is_empty() {
        let sys_trim: String = system.chars().take(6000).collect();
        parts.push(format!("[INSTRUCTIONS_SYSTEME]\n{sys_trim}\n[/INSTRUCTIONS_SYSTEME]"));
    }
    let start = messages.len().saturating_sub(10);
    for m in &messages[start..] {
        if m.content.trim().is_empty() {
            continue;
        }
        let who = if m.role == "assistant" { "Assistant" } else { "Utilisateur" };
        let body: String = m.content.chars().take(4000).collect();
        parts.push(format!("{who}: {body}"));
    }
    let prompt_text = parts.join("\n\n");
    if prompt_text.trim().is_empty() {
        return Err("Message utilisateur vide pour Claude Code CLI.".into());
    }

    let mut cmd = Command::new(&spec.command);
    cmd.args(&spec.base_args)
        .args(["-p", "--output-format", "text"])
        .env_clear()
        .envs(build_safe_env(api_key))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    #[cfg(windows)]
    {
        const CREATE_NO_WINDOW: u32 = 0x08000000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Impossible de lancer Claude Code CLI : {e}"))?;

    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(prompt_text.as_bytes())
            .await
            .map_err(|e| format!("Echec ecriture stdin Claude Code CLI : {e}"))?;
        let _ = stdin.shutdown().await;
    }

    let delay = Duration::from_secs(timeout_secs.clamp(10, 180));
    let output = timeout(delay, child.wait_with_output())
        .await
        .map_err(|_| format!("Delai depasse Claude Code CLI ({} s).", delay.as_secs()))?
        .map_err(|e| format!("Erreur execution Claude Code CLI : {e}"))?;

    let stdout_raw = String::from_utf8_lossy(&output.stdout);
    let clean_out = redact_secrets(&strip_invisible_unicode(&stdout_raw))
        .chars()
        .take(256 * 1024)
        .collect::<String>()
        .trim()
        .to_string();

    if output.status.success() && !clean_out.is_empty() {
        return Ok(clean_out);
    }
    let stderr_raw = String::from_utf8_lossy(&output.stderr);
    let clean_err: String = redact_secrets(&strip_invisible_unicode(&stderr_raw))
        .trim()
        .chars()
        .take(220)
        .collect();
    if !clean_err.is_empty() {
        Err(format!("Claude Code CLI : {clean_err}"))
    } else {
        Err(format!(
            "Claude Code CLI a retourne le code {:?}.",
            output.status.code()
        ))
    }
}
