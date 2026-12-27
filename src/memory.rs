use chrono::Utc;
use once_cell::sync::Lazy;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::security::{redact_secrets, sanitize_user_input};

pub const ALLOWED_MEMORY_FILES: &[&str] = &["SOUL.md", "MEMORY.md", "SKILLS.md"];
pub const WRITABLE_MEMORY_FILES: &[&str] = &["MEMORY.md", "SKILLS.md"];

static SESSION_ID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-zA-Z0-9_\-]{8,64}$").unwrap());
const MAX_SESSIONS: usize = 50;
const MAX_MESSAGES_BEFORE_COMPACT: usize = 16;
const KEEP_RECENT_MESSAGES: usize = 8;
const MAX_SUMMARY_CHARS: usize = 2000;

pub struct MemoryManager {
    memory_dir: PathBuf,
}

#[derive(Debug, Clone, Default)]
pub struct MemoryContext {
    pub soul: String,
    pub memory: String,
    pub skills: String,
}

impl MemoryManager {
    pub fn new(memory_dir: PathBuf) -> Self {
        let _ = fs::create_dir_all(&memory_dir);
        Self { memory_dir }
    }

    pub fn read_file(&self, name: &str) -> Result<String, String> {
        if !ALLOWED_MEMORY_FILES.contains(&name) {
            return Err("Fichier memoire non autorise.".into());
        }
        Ok(fs::read_to_string(self.memory_dir.join(name)).unwrap_or_default())
    }

    pub fn write_file(&self, name: &str, content: &str) -> Result<(), String> {
        if !WRITABLE_MEMORY_FILES.contains(&name) {
            return Err("Ecriture interdite sur ce fichier memoire.".into());
        }
        let clean = redact_secrets(&sanitize_user_input(content, 24000));
        let target = self.memory_dir.join(name);
        let tmp = self.memory_dir.join(format!("{name}.tmp.{}", std::process::id()));
        fs::write(&tmp, clean).map_err(|e| e.to_string())?;
        fs::rename(&tmp, &target).map_err(|e| e.to_string())?;
        Ok(())
    }

    pub fn load_context(&self) -> MemoryContext {
        MemoryContext {
            soul: self.read_file("SOUL.md").unwrap_or_default(),
            memory: self.read_file("MEMORY.md").unwrap_or_default(),
            skills: self.read_file("SKILLS.md").unwrap_or_default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    #[serde(default)]
    pub at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Session {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub summary: String,
    #[serde(default)]
    pub messages: Vec<ChatMessage>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionListItem {
    pub id: String,
    pub title: String,
    pub message_count: usize,
    pub has_summary: bool,
    pub created_at: i64,
    pub updated_at: i64,
}

pub struct SessionStore {
    file: PathBuf,
    sessions: Mutex<HashMap<String, Session>>,
}

impl SessionStore {
    pub fn load(data_dir: &Path) -> Self {
        let _ = fs::create_dir_all(data_dir);
        let file = data_dir.join("sessions.json");
        let sessions = fs::read_to_string(&file)
            .ok()
            .and_then(|raw| serde_json::from_str::<HashMap<String, Session>>(&raw).ok())
            .unwrap_or_default();
        Self {
            file,
            sessions: Mutex::new(sessions),
        }
    }

    pub fn is_valid_id(id: &str) -> bool {
        SESSION_ID_RE.is_match(id)
    }

    fn save_locked(&self, map: &HashMap<String, Session>) {
        if let Ok(json) = serde_json::to_string_pretty(map) {
            let tmp = self.file.with_extension(format!("json.tmp.{}", std::process::id()));
            if fs::write(&tmp, json).is_ok() {
                let _ = fs::rename(&tmp, &self.file);
            }
        }
    }

    pub fn create(&self, title: &str) -> Session {
        let mut map = self.sessions.lock().unwrap();
        let id = format!("sess_{}", uuid::Uuid::new_v4().simple());
        let now = Utc::now().timestamp_millis();
        let clean_title = sanitize_user_input(title, 80);
        let sess = Session {
            id: id.clone(),
            title: if clean_title.is_empty() {
                "Nouvelle session".into()
            } else {
                clean_title
            },
            summary: String::new(),
            messages: Vec::new(),
            created_at: now,
            updated_at: now,
        };
        map.insert(id, sess.clone());
        if map.len() > MAX_SESSIONS {
            let mut entries: Vec<(String, i64)> =
                map.iter().map(|(k, v)| (k.clone(), v.updated_at)).collect();
            entries.sort_by_key(|(_, ts)| *ts);
            let remove_count = entries.len().saturating_sub(MAX_SESSIONS);
            for (k, _) in entries.into_iter().take(remove_count) {
                map.remove(&k);
            }
        }
        self.save_locked(&map);
        sess
    }

    pub fn get(&self, id: &str) -> Option<Session> {
        if !Self::is_valid_id(id) {
            return None;
        }
        let map = self.sessions.lock().unwrap();
        map.get(id).cloned()
    }

    pub fn list(&self) -> Vec<SessionListItem> {
        let map = self.sessions.lock().unwrap();
        let mut items: Vec<SessionListItem> = map
            .values()
            .map(|s| SessionListItem {
                id: s.id.clone(),
                title: s.title.clone(),
                message_count: s.messages.len(),
                has_summary: !s.summary.is_empty(),
                created_at: s.created_at,
                updated_at: s.updated_at,
            })
            .collect();
        items.sort_by(|a, b| b.updated_at.cmp(&a.updated_at));
        items
    }

    pub fn delete(&self, id: &str) -> bool {
        if !Self::is_valid_id(id) {
            return false;
        }
        let mut map = self.sessions.lock().unwrap();
        let removed = map.remove(id).is_some();
        if removed {
            self.save_locked(&map);
        }
        removed
    }

    pub fn append_turn(&self, id: &str, user_text: &str, assistant_text: &str) {
        if !Self::is_valid_id(id) {
            return;
        }
        let mut map = self.sessions.lock().unwrap();
        if let Some(sess) = map.get_mut(id) {
            let now = Utc::now().timestamp_millis();
            sess.messages.push(ChatMessage {
                role: "user".into(),
                content: sanitize_user_input(user_text, 4000),
                at: now,
            });
            sess.messages.push(ChatMessage {
                role: "assistant".into(),
                content: redact_secrets(assistant_text).chars().take(8000).collect(),
                at: now,
            });
            if sess.messages.len() > MAX_MESSAGES_BEFORE_COMPACT {
                let split = sess.messages.len() - KEEP_RECENT_MESSAGES;
                let older: Vec<ChatMessage> = sess.messages.drain(0..split).collect();
                let mut lines: Vec<String> = Vec::new();
                if !sess.summary.is_empty() {
                    lines.push(sess.summary.clone());
                }
                for m in older {
                    let prefix = if m.role == "assistant" { "AI" } else { "U" };
                    let snippet: String = m.content.chars().take(140).collect();
                    lines.push(format!("{prefix}: {snippet}"));
                }
                let combined = lines.join("\n");
                let chars: Vec<char> = combined.chars().collect();
                let start = chars.len().saturating_sub(MAX_SUMMARY_CHARS);
                sess.summary = chars[start..].iter().collect();
            }
            sess.updated_at = now;
            self.save_locked(&map);
        }
    }
}
