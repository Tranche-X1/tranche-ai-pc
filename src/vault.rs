use aes_gcm::{
    aead::{Aead, KeyInit},
    Aes256Gcm, Nonce,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use chrono::Utc;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::security::redact_secrets;

pub const SECRET_FIELDS: &[&str] = &[
    "deepseekKey",
    "groqKey",
    "geminiKey",
    "openaiKey",
    "anthropicKey",
    "notionKey",
    "parakeetKey",
    "azureSpeechKey",
    "googleToken",
    "voiceIdEmbedding",
    "msClientId",
    "msAccessToken",
    "msRefreshToken",
];

pub const PREF_FIELDS: &[&str] = &[
    "azureSpeechRegion",
    "voiceId",
    "autoSpeak",
    "wakeWord",
    "sfxEnabled",
    "provider",
    "taskMode",
    "voiceIdEnforce",
    "voiceIdThreshold",
    "msTokenExpiresAt",
    "msUserEmail",
    "localLlmUrl",
    "localLlmModel",
];

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct VaultData {
    #[serde(default)]
    pub secrets: HashMap<String, String>,
    #[serde(default)]
    pub prefs: HashMap<String, String>,
}

#[derive(Debug, Serialize, Deserialize)]
struct EncryptedPayload {
    v: u8,
    iv: String,
    tag: String,
    data: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct VaultPublicSummary {
    pub configured: HashMap<String, bool>,
    pub prefs: HashMap<String, String>,
}

pub struct KeyVault {
    data_dir: PathBuf,
    master_key: [u8; 32],
    state: Mutex<VaultData>,
}

impl KeyVault {
    pub fn load(data_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&data_dir);
        let master_key = resolve_master_key(&data_dir);
        let state = read_vault_file(&data_dir, &master_key).unwrap_or_default();
        Self {
            data_dir,
            master_key,
            state: Mutex::new(state),
        }
    }

    #[allow(dead_code)]
    pub fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    pub fn get_secret(&self, field: &str) -> String {
        if !SECRET_FIELDS.contains(&field) {
            return String::new();
        }
        let guard = self.state.lock().unwrap();
        guard
            .secrets
            .get(field)
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    }

    pub fn get_pref(&self, field: &str) -> String {
        let guard = self.state.lock().unwrap();
        guard
            .prefs
            .get(field)
            .map(|s| s.trim().to_string())
            .unwrap_or_default()
    }

    pub fn public_summary(&self) -> VaultPublicSummary {
        let guard = self.state.lock().unwrap();
        let mut configured = HashMap::new();
        for f in SECRET_FIELDS {
            let ok = guard
                .secrets
                .get(*f)
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false);
            configured.insert((*f).to_string(), ok);
        }
        VaultPublicSummary {
            configured,
            prefs: guard.prefs.clone(),
        }
    }

    pub fn update(
        &self,
        secrets: &HashMap<String, String>,
        prefs: &HashMap<String, String>,
    ) -> VaultPublicSummary {
        let mut guard = self.state.lock().unwrap();
        for (k, v) in secrets {
            if !SECRET_FIELDS.contains(&k.as_str()) {
                continue;
            }
            let raw = v.trim();
            let max_len = if k == "voiceIdEmbedding" { 16384 } else { 512 };
            if raw == "__CLEAR__" {
                guard.secrets.remove(k);
            } else if !raw.is_empty() && raw.len() <= max_len {
                guard.secrets.insert(k.clone(), raw.to_string());
            }
        }
        for (k, v) in prefs {
            if !PREF_FIELDS.contains(&k.as_str()) {
                continue;
            }
            let val: String = v.trim().chars().take(120).collect();
            guard.prefs.insert(k.clone(), val);
        }
        let _ = write_vault_file(&self.data_dir, &self.master_key, &guard);
        drop(guard);
        self.public_summary()
    }
}

fn resolve_master_key(data_dir: &Path) -> [u8; 32] {
    if let Ok(env_secret) = std::env::var("SESSION_SECRET") {
        let trimmed = env_secret.trim();
        if trimmed.len() >= 32 {
            let mut hasher = Sha256::new();
            hasher.update(trimmed.as_bytes());
            return hasher.finalize().into();
        }
    }
    let key_file = data_dir.join(".vault.key");
    if let Ok(raw_hex) = fs::read_to_string(&key_file) {
        let trimmed = raw_hex.trim();
        if trimmed.len() == 64 {
            if let Ok(bytes) = hex::decode(trimmed) {
                if bytes.len() == 32 {
                    let mut out = [0u8; 32];
                    out.copy_from_slice(&bytes);
                    return out;
                }
            }
        }
    }
    let mut generated = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut generated);
    let _ = fs::write(&key_file, hex::encode(generated));
    generated
}

fn read_vault_file(data_dir: &Path, key: &[u8; 32]) -> Option<VaultData> {
    let raw = fs::read_to_string(data_dir.join("vault.enc.json")).ok()?;
    let payload: EncryptedPayload = serde_json::from_str(&raw).ok()?;
    if payload.v != 1 {
        return None;
    }
    let iv = B64.decode(&payload.iv).ok()?;
    let tag = B64.decode(&payload.tag).ok()?;
    let mut ct = B64.decode(&payload.data).ok()?;
    if iv.len() != 12 || tag.len() != 16 {
        return None;
    }
    ct.extend_from_slice(&tag);
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let plaintext = cipher.decrypt(Nonce::from_slice(&iv), ct.as_ref()).ok()?;
    serde_json::from_slice(&plaintext).ok()
}

fn write_vault_file(data_dir: &Path, key: &[u8; 32], data: &VaultData) -> Result<(), String> {
    let plaintext = serde_json::to_vec(data).map_err(|e| e.to_string())?;
    let mut iv = [0u8; 12];
    rand::thread_rng().fill_bytes(&mut iv);
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())?;
    let mut encrypted = cipher
        .encrypt(Nonce::from_slice(&iv), plaintext.as_ref())
        .map_err(|e| e.to_string())?;
    if encrypted.len() < 16 {
        return Err("Encryption output too short".into());
    }
    let tag = encrypted.split_off(encrypted.len() - 16);
    let payload = EncryptedPayload {
        v: 1,
        iv: B64.encode(iv),
        tag: B64.encode(tag),
        data: B64.encode(encrypted),
    };
    let json = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    let target = data_dir.join("vault.enc.json");
    let tmp = data_dir.join(format!("vault.enc.json.tmp.{}", std::process::id()));
    fs::write(&tmp, json).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuditEntry {
    pub at: String,
    pub event: String,
    pub meta: serde_json::Value,
}

pub struct AuditLog {
    file: PathBuf,
    lock: Mutex<()>,
}

impl AuditLog {
    pub fn new(data_dir: &Path) -> Self {
        let _ = fs::create_dir_all(data_dir);
        Self {
            file: data_dir.join("audit.jsonl"),
            lock: Mutex::new(()),
        }
    }

    pub fn append(&self, event: &str, meta: serde_json::Value) {
        let _g = self.lock.lock().unwrap();
        let redacted = redact_secrets(&meta.to_string());
        let safe_meta: serde_json::Value =
            serde_json::from_str(&redacted).unwrap_or(serde_json::json!({}));
        let entry = AuditEntry {
            at: Utc::now().to_rfc3339(),
            event: event.chars().take(80).collect(),
            meta: safe_meta,
        };
        let mut lines: Vec<String> = fs::read_to_string(&self.file)
            .unwrap_or_default()
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(String::from)
            .collect();
        if let Ok(line) = serde_json::to_string(&entry) {
            lines.push(line);
        }
        if lines.len() > 500 {
            let start = lines.len() - 500;
            lines = lines.split_off(start);
        }
        let tmp = self.file.with_extension(format!("jsonl.tmp.{}", std::process::id()));
        if fs::write(&tmp, format!("{}\n", lines.join("\n"))).is_ok() {
            let _ = fs::rename(&tmp, &self.file);
        }
    }

    pub fn read_recent(&self, limit: usize) -> Vec<AuditEntry> {
        let _g = self.lock.lock().unwrap();
        let capped = limit.clamp(1, 200);
        let raw = fs::read_to_string(&self.file).unwrap_or_default();
        let all: Vec<AuditEntry> = raw
            .lines()
            .filter_map(|l| serde_json::from_str::<AuditEntry>(l).ok())
            .collect();
        let start = all.len().saturating_sub(capped);
        all[start..].to_vec()
    }
}
