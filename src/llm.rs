use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use crate::claude_code::{is_claude_installed, run_claude_prompt};
use crate::memory::ChatMessage;
use crate::security::validate_provider_url;
use crate::vault::KeyVault;

pub const VALID_PROVIDERS: &[&str] = &[
    "auto",
    "deepseek",
    "groq",
    "gemini",
    "openai",
    "anthropic",
    "claude_code",
    "local",
];

pub const VALID_TASK_MODES: &[&str] = &["auto", "fast", "reasoning", "local"];

#[derive(Debug, Clone, Default)]
#[allow(dead_code)]
pub struct RequestKeys {
    pub deepseek_key: String,
    pub deepseek_model: String,
    pub groq_key: String,
    pub groq_model: String,
    pub gemini_key: String,
    pub gemini_model: String,
    pub openai_key: String,
    pub anthropic_key: String,
    pub anthropic_model: String,
    pub notion_key: String,
    pub azure_speech_key: String,
    pub azure_speech_region: String,
    pub preferred_provider: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaAttachment {
    pub kind: String,
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub mime_type: String,
    #[serde(default)]
    pub data_base64: String,
    #[serde(default)]
    pub text_content: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderInfo {
    pub id: String,
    pub label: String,
    pub configured: bool,
    pub default_model: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct LocalLlmStatus {
    pub online: bool,
    pub engine: String,
    pub url: String,
    pub model: String,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LlmMetrics {
    pub model: String,
    pub tokens: u64,
    pub duration_ms: u64,
    pub tok_per_sec: f64,
    pub stop_reason: String,
    pub thought: String,
}

#[derive(Debug, Clone)]
pub struct LlmReply {
    pub text: String,
    pub provider: String,
    pub failover: Option<FailoverNotice>,
    pub metrics: LlmMetrics,
}

fn split_think_block(raw: &str) -> (String, String) {
    if let (Some(s), Some(e)) = (raw.find("<think>"), raw.find("</think>")) {
        if e > s + 7 {
            let thought = raw[s + 7..e].trim().to_string();
            let before = raw[..s].trim();
            let after = raw[e + 8..].trim();
            let clean = if before.is_empty() {
                after.to_string()
            } else if after.is_empty() {
                before.to_string()
            } else {
                format!("{before}\n{after}")
            };
            return (clean, thought);
        }
    }
    (raw.trim().to_string(), String::new())
}

#[derive(Debug, Clone, Serialize)]
pub struct FailoverNotice {
    pub from: String,
    pub to: String,
    pub message: String,
}

pub struct LlmRouter {
    http: Client,
    vault: Arc<KeyVault>,
    cooldowns: Mutex<HashMap<String, Instant>>,
    last_provider: Mutex<String>,
    active_override: Mutex<String>,
}

impl LlmRouter {
    pub fn new(vault: Arc<KeyVault>) -> Self {
        let http = Client::builder()
            .timeout(Duration::from_secs(65))
            .build()
            .expect("reqwest client");
        let saved = vault.get_pref("provider");
        Self {
            http,
            vault,
            cooldowns: Mutex::new(HashMap::new()),
            last_provider: Mutex::new(String::new()),
            active_override: Mutex::new(saved),
        }
    }

    pub fn set_active_provider(&self, provider: &str) -> Result<String, String> {
        let clean = provider.trim().to_ascii_lowercase();
        if !VALID_PROVIDERS.contains(&clean.as_str()) {
            return Err(format!("Fournisseur IA inconnu : {provider}"));
        }
        *self.active_override.lock().unwrap() = clean.clone();
        self.cooldowns.lock().unwrap().remove(&clean);
        let mut prefs = HashMap::new();
        prefs.insert("provider".into(), clean.clone());
        self.vault.update(&HashMap::new(), &prefs);
        Ok(clean)
    }

    pub fn requested_provider(&self, req: &RequestKeys) -> String {
        if VALID_PROVIDERS.contains(&req.preferred_provider.as_str()) {
            return req.preferred_provider.clone();
        }
        let ov = self.active_override.lock().unwrap().clone();
        if VALID_PROVIDERS.contains(&ov.as_str()) {
            return ov;
        }
        std::env::var("LLM_PROVIDER")
            .unwrap_or_else(|_| "auto".into())
            .to_ascii_lowercase()
    }

    pub fn last_used_provider(&self) -> String {
        self.last_provider.lock().unwrap().clone()
    }

    fn effective_key(&self, req_val: &str, vault_field: &str, env_var: &str) -> String {
        if !req_val.trim().is_empty() {
            return req_val.trim().to_string();
        }
        let v = self.vault.get_secret(vault_field);
        if !v.is_empty() {
            return v;
        }
        std::env::var(env_var).unwrap_or_default().trim().to_string()
    }

    pub fn available_providers(&self, req: &RequestKeys) -> Vec<ProviderInfo> {
        vec![
            ProviderInfo {
                id: "auto".into(),
                label: "Auto (Bascule hybride)".into(),
                configured: true,
                default_model: "DeepSeek -> Groq -> Gemini -> Anthropic -> OpenAI -> Local".into(),
            },
            ProviderInfo {
                id: "deepseek".into(),
                label: "DeepSeek AI (Raisonnement et Code)".into(),
                configured: !self.effective_key(&req.deepseek_key, "deepseekKey", "DEEPSEEK_API_KEY").is_empty(),
                default_model: std::env::var("DEEPSEEK_MODEL").unwrap_or_else(|_| "deepseek-chat".into()),
            },
            ProviderInfo {
                id: "groq".into(),
                label: "Groq AI (Ultra-rapide)".into(),
                configured: !self.effective_key(&req.groq_key, "groqKey", "GROQ_API_KEY").is_empty(),
                default_model: std::env::var("GROQ_MODEL").unwrap_or_else(|_| "llama-3.3-70b-versatile".into()),
            },
            ProviderInfo {
                id: "gemini".into(),
                label: "Gemini (Cloud)".into(),
                configured: !self.effective_key(&req.gemini_key, "geminiKey", "GEMINI_API_KEY").is_empty(),
                default_model: std::env::var("GEMINI_MODEL").unwrap_or_else(|_| "gemini-3.5-flash-lite".into()),
            },
            ProviderInfo {
                id: "anthropic".into(),
                label: "Anthropic (Claude API)".into(),
                configured: !self.effective_key(&req.anthropic_key, "anthropicKey", "ANTHROPIC_API_KEY").is_empty(),
                default_model: std::env::var("ANTHROPIC_MODEL").unwrap_or_else(|_| "claude-sonnet-4-6".into()),
            },
            ProviderInfo {
                id: "claude_code".into(),
                label: "Claude Code CLI (PC)".into(),
                configured: is_claude_installed(),
                default_model: "claude -p".into(),
            },
            ProviderInfo {
                id: "openai".into(),
                label: "OpenAI (Cloud)".into(),
                configured: !self.effective_key(&req.openai_key, "openaiKey", "OPENAI_API_KEY").is_empty(),
                default_model: std::env::var("OPENAI_MODEL").unwrap_or_else(|_| "gpt-4o-mini".into()),
            },
            ProviderInfo {
                id: "local".into(),
                label: "IA Locale (LM Studio / Ollama)".into(),
                configured: true,
                default_model: std::env::var("LM_MODEL").unwrap_or_else(|_| "modele local".into()),
            },
        ]
    }

    fn normalize_local_chat_url(raw: &str) -> String {
        let trimmed = raw.trim().trim_end_matches('/');
        if trimmed.is_empty() {
            return "http://127.0.0.1:1234/v1/chat/completions".into();
        }
        if trimmed.ends_with("/chat/completions") {
            return trimmed.to_string();
        }
        if trimmed.ends_with("/v1") {
            return format!("{trimmed}/chat/completions");
        }
        format!("{trimmed}/v1/chat/completions")
    }

    pub fn effective_local_url(&self) -> String {
        let pref = self.vault.get_pref("localLlmUrl");
        if !pref.is_empty() {
            return Self::normalize_local_chat_url(&pref);
        }
        let env_url = std::env::var("LM_API_URL").unwrap_or_default();
        Self::normalize_local_chat_url(&env_url)
    }

    async fn probe_single_local(&self, base_chat_url: &str, engine_label: &str) -> Option<LocalLlmStatus> {
        let safe = validate_provider_url("local", base_chat_url).ok()?;
        let models_url = safe.replace("/chat/completions", "/models");
        let resp = self
            .http
            .get(&models_url)
            .timeout(Duration::from_millis(1800))
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let data = resp.json::<Value>().await.ok()?;
        let models: Vec<String> = data["data"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter_map(|m| m["id"].as_str().map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let first = models.first().cloned().unwrap_or_default();
        Some(LocalLlmStatus {
            online: true,
            engine: engine_label.into(),
            url: safe,
            model: first,
            models,
        })
    }

    pub async fn probe_local(&self) -> LocalLlmStatus {
        let configured = self.effective_local_url();
        let candidates = [
            (configured.as_str(), "IA Locale"),
            ("http://127.0.0.1:1234/v1/chat/completions", "LM Studio"),
            ("http://127.0.0.1:11434/v1/chat/completions", "Ollama"),
        ];
        for (url, label) in candidates {
            if let Some(st) = self.probe_single_local(url, label).await {
                return st;
            }
        }
        LocalLlmStatus {
            online: false,
            engine: "local".into(),
            url: configured,
            model: String::new(),
            models: Vec::new(),
        }
    }

    fn in_cooldown(&self, provider: &str) -> bool {
        let guard = self.cooldowns.lock().unwrap();
        guard.get(provider).map(|t| *t > Instant::now()).unwrap_or(false)
    }

    fn mark_cooldown(&self, provider: &str, secs: u64) {
        self.cooldowns
            .lock()
            .unwrap()
            .insert(provider.to_string(), Instant::now() + Duration::from_secs(secs));
    }

    pub async fn chat(
        &self,
        req: &RequestKeys,
        system: &str,
        messages: &[ChatMessage],
        task_mode: &str,
        media: &[MediaAttachment],
    ) -> Result<LlmReply, String> {
        let requested = self.requested_provider(req);
        let mode = if VALID_TASK_MODES.contains(&task_mode) { task_mode } else { "auto" };

        let mut order: Vec<&str> = if requested == "local" || mode == "local" {
            vec!["local"]
        } else if requested == "claude_code" {
            vec!["claude_code"]
        } else if requested != "auto" {
            let mut base = vec!["deepseek", "groq", "gemini", "anthropic", "openai", "local"];
            base.retain(|p| *p != requested.as_str());
            let mut v = vec![match requested.as_str() {
                "deepseek" => "deepseek",
                "groq" => "groq",
                "gemini" => "gemini",
                "anthropic" => "anthropic",
                "openai" => "openai",
                _ => "local",
            }];
            v.extend(base);
            v
        } else if mode == "fast" {
            vec!["groq", "gemini", "deepseek", "anthropic", "openai", "local"]
        } else if mode == "reasoning" {
            vec!["anthropic", "deepseek", "gemini", "openai", "groq", "local"]
        } else {
            vec!["deepseek", "groq", "gemini", "anthropic", "openai", "local"]
        };

        if !media.is_empty() {
            order.retain(|p| matches!(*p, "gemini" | "anthropic"));
            if order.is_empty() {
                return Err("L analyse d images ou de PDF requiert une cle API Gemini ou Anthropic configuree.".into());
            }
        }

        let mut candidates = Vec::new();
        for p in order {
            let configured = match p {
                "deepseek" => !self.effective_key(&req.deepseek_key, "deepseekKey", "DEEPSEEK_API_KEY").is_empty(),
                "groq" => !self.effective_key(&req.groq_key, "groqKey", "GROQ_API_KEY").is_empty(),
                "gemini" => !self.effective_key(&req.gemini_key, "geminiKey", "GEMINI_API_KEY").is_empty(),
                "anthropic" => !self.effective_key(&req.anthropic_key, "anthropicKey", "ANTHROPIC_API_KEY").is_empty(),
                "openai" => !self.effective_key(&req.openai_key, "openaiKey", "OPENAI_API_KEY").is_empty(),
                "claude_code" | "local" => true,
                _ => false,
            };
            if configured && (p == "local" || p == "claude_code" || !self.in_cooldown(p)) {
                candidates.push(p);
            }
        }

        if candidates.is_empty() {
            return Err("Aucun moteur IA configure ou disponible.".into());
        }

        let mut first_cloud_err: Option<String> = None;
        let mut last_err = String::new();
        let mut failover: Option<FailoverNotice> = None;

        for (idx, provider) in candidates.iter().enumerate() {
            let started = Instant::now();
            let res: Result<(String, LlmMetrics), String> = match *provider {
                "claude_code" => {
                    let key = self.effective_key(&req.anthropic_key, "anthropicKey", "ANTHROPIC_API_KEY");
                    run_claude_prompt(system, messages, 120, &key).await.map(|t| {
                        let est = ((t.len() / 4).max(1)) as u64;
                        (t, LlmMetrics { model: "claude-code-cli".into(), tokens: est, ..Default::default() })
                    })
                }
                "anthropic" => self.call_anthropic(req, system, messages, media).await,
                "gemini" => self.call_gemini(req, system, messages, media).await,
                "deepseek" | "groq" | "openai" | "local" => {
                    self.call_openai_compat(*provider, req, system, messages).await
                }
                _ => Err("Fournisseur inconnu.".into()),
            };
            match res {
                Ok((raw_text, mut metrics)) => {
                    let elapsed_ms = started.elapsed().as_millis().max(1) as u64;
                    let (clean_text, inline_thought) = split_think_block(&raw_text);
                    if clean_text.trim().is_empty() {
                        last_err = format!("Reponse vide apres filtrage ({provider}).");
                        continue;
                    }
                    if metrics.thought.is_empty() && !inline_thought.is_empty() {
                        metrics.thought = inline_thought;
                    }
                    if metrics.tokens == 0 {
                        metrics.tokens = ((clean_text.len() / 4).max(1)) as u64;
                    }
                    metrics.duration_ms = elapsed_ms;
                    metrics.tok_per_sec = ((metrics.tokens as f64) * 1000.0 / (elapsed_ms as f64) * 100.0).round() / 100.0;
                    *self.last_provider.lock().unwrap() = (*provider).to_string();
                    return Ok(LlmReply {
                        text: clean_text,
                        provider: (*provider).to_string(),
                        failover,
                        metrics,
                    });
                }
                Err(e) => {
                    if *provider != "local" && first_cloud_err.is_none() {
                        first_cloud_err = Some(e.clone());
                    }
                    if e.contains("HTTP 429") || e.contains("quota") {
                        self.mark_cooldown(provider, 300);
                    }
                    last_err = e;
                    if idx + 1 < candidates.len() {
                        let next = candidates[idx + 1];
                        failover = Some(FailoverNotice {
                            from: (*provider).to_string(),
                            to: next.to_string(),
                            message: format!("Indisponible sur {provider} : bascule sur {next}."),
                        });
                    }
                }
            }
        }
        if let Some(cloud_e) = first_cloud_err {
            if last_err.contains("Serveur IA hors ligne (local)") {
                return Err(cloud_e);
            }
        }
        Err(last_err)
    }

    async fn call_gemini(
        &self,
        req: &RequestKeys,
        system: &str,
        messages: &[ChatMessage],
        media: &[MediaAttachment],
    ) -> Result<(String, LlmMetrics), String> {
        let key = self.effective_key(&req.gemini_key, "geminiKey", "GEMINI_API_KEY");
        let primary_model = if !req.gemini_model.is_empty() {
            req.gemini_model.clone()
        } else {
            std::env::var("GEMINI_MODEL").unwrap_or_else(|_| "gemini-3.5-flash-lite".into())
        };
        let mut contents: Vec<Value> = Vec::new();
        for m in messages {
            let role = if m.role == "assistant" { "model" } else { "user" };
            contents.push(json!({ "role": role, "parts": [{ "text": m.content }] }));
        }
        if !media.is_empty() {
            if let Some(last_user) = contents.iter_mut().rev().find(|c| c["role"] == "user") {
                if let Some(parts) = last_user["parts"].as_array_mut() {
                    for att in media {
                        parts.push(json!({
                            "inlineData": { "mimeType": att.mime_type, "data": att.data_base64 }
                        }));
                    }
                }
            }
        }
        let mut body = json!({
            "contents": contents,
            "tools": [{ "google_search": {} }],
            "generationConfig": { "temperature": 0.5, "maxOutputTokens": 2048 }
        });
        if !system.is_empty() {
            body["system_instruction"] = json!({ "parts": [{ "text": system }] });
        }
        let mut tried: Vec<String> = Vec::new();
        let mut queue: Vec<String> = if primary_model == "gemini-3.5-flash-lite" {
            vec![primary_model, "gemini-2.5-flash".into()]
        } else {
            vec![primary_model, "gemini-3.5-flash-lite".into()]
        };
        let mut discovered = false;
        let mut last_err = String::new();
        while !queue.is_empty() {
            let model = queue.remove(0);
            if tried.contains(&model) {
                continue;
            }
            tried.push(model.clone());
            let url = format!(
                "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
            );
            let resp = self
                .http
                .post(&url)
                .header("x-goog-api-key", &key)
                .json(&body)
                .send()
                .await
                .map_err(|e| format!("Erreur reseau Gemini : {e}"))?;
            let status = resp.status();
            let raw = resp.text().await.unwrap_or_default();
            if !status.is_success() {
                let detail = serde_json::from_str::<Value>(&raw)
                    .ok()
                    .and_then(|v| v["error"]["message"].as_str().map(String::from))
                    .unwrap_or_else(|| raw.chars().take(160).collect());
                last_err = format!("Erreur IA (gemini / {model}) HTTP {} : {detail}", status.as_u16());
                if status.as_u16() == 404 && !discovered {
                    discovered = true;
                    if let Some(newer) = self.discover_gemini_flash_models(&key).await {
                        for m in newer {
                            if !tried.contains(&m) && !queue.contains(&m) {
                                queue.push(m);
                            }
                        }
                    }
                }
                if status.as_u16() == 404 || status.as_u16() == 503 {
                    continue;
                }
                return Err(last_err);
            }
            let data: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
            let parts = data["candidates"][0]["content"]["parts"].as_array();
            let text = parts
                .map(|arr| {
                    arr.iter()
                        .filter(|p| !p["thought"].as_bool().unwrap_or(false))
                        .filter_map(|p| p["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("")
                })
                .unwrap_or_default()
                .trim()
                .to_string();
            let thought = parts
                .map(|arr| {
                    arr.iter()
                        .filter(|p| p["thought"].as_bool().unwrap_or(false))
                        .filter_map(|p| p["text"].as_str())
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default()
                .trim()
                .to_string();
            if !text.is_empty() {
                let tokens = data["usageMetadata"]["candidatesTokenCount"].as_u64().unwrap_or(0);
                let stop_reason = data["candidates"][0]["finishReason"].as_str().unwrap_or("").to_string();
                return Ok((text, LlmMetrics {
                    model,
                    tokens,
                    stop_reason,
                    thought,
                    ..Default::default()
                }));
            }
            last_err = "Reponse vide du modele Gemini.".into();
        }
        Err(last_err)
    }

    async fn discover_gemini_flash_models(&self, key: &str) -> Option<Vec<String>> {
        let resp = self
            .http
            .get("https://generativelanguage.googleapis.com/v1beta/models")
            .header("x-goog-api-key", key)
            .send()
            .await
            .ok()?;
        if !resp.status().is_success() {
            return None;
        }
        let data: Value = resp.json().await.ok()?;
        let mut found: Vec<String> = data["models"]
            .as_array()?
            .iter()
            .filter_map(|m| {
                let supports = m["supportedGenerationMethods"]
                    .as_array()
                    .map(|arr| arr.iter().any(|s| s.as_str() == Some("generateContent")))
                    .unwrap_or(false);
                if !supports {
                    return None;
                }
                let raw_name = m["name"].as_str()?;
                let id = raw_name.strip_prefix("models/").unwrap_or(raw_name);
                let low = id.to_ascii_lowercase();
                if !low.starts_with("gemini-") || !low.contains("flash") {
                    return None;
                }
                if low.contains("tts")
                    || low.contains("audio")
                    || low.contains("image")
                    || low.contains("embedding")
                    || low.contains("robotics")
                    || low.contains("computer")
                {
                    return None;
                }
                Some(id.to_string())
            })
            .collect();
        found.sort_by(|a, b| b.cmp(a));
        found.truncate(3);
        if found.is_empty() { None } else { Some(found) }
    }

    async fn call_anthropic(
        &self,
        req: &RequestKeys,
        system: &str,
        messages: &[ChatMessage],
        media: &[MediaAttachment],
    ) -> Result<(String, LlmMetrics), String> {
        let key = self.effective_key(&req.anthropic_key, "anthropicKey", "ANTHROPIC_API_KEY");
        let model = if !req.anthropic_model.is_empty() {
            req.anthropic_model.clone()
        } else {
            std::env::var("ANTHROPIC_MODEL").unwrap_or_else(|_| "claude-sonnet-4-6".into())
        };
        let url = validate_provider_url(
            "anthropic",
            &std::env::var("ANTHROPIC_BASE_URL")
                .unwrap_or_else(|_| "https://api.anthropic.com/v1/messages".into()),
        )?;
        let mut merged: Vec<Value> = Vec::new();
        for m in messages {
            let role = if m.role == "assistant" { "assistant" } else { "user" };
            if let Some(last) = merged.last_mut() {
                if last["role"] == role {
                    if let Some(prev) = last["content"].as_str() {
                        last["content"] = Value::String(format!("{prev}\n{}", m.content));
                        continue;
                    }
                }
            }
            merged.push(json!({ "role": role, "content": m.content }));
        }
        if merged.is_empty() || merged[0]["role"] != "user" {
            merged.insert(0, json!({ "role": "user", "content": "Bonjour" }));
        }
        if !media.is_empty() {
            if let Some(last_u) = merged.iter_mut().rev().find(|c| c["role"] == "user") {
                let mut blocks = vec![json!({ "type": "text", "text": last_u["content"].as_str().unwrap_or("") })];
                for att in media {
                    if att.mime_type == "application/pdf" {
                        blocks.push(json!({
                            "type": "document",
                            "source": { "type": "base64", "media_type": "application/pdf", "data": att.data_base64 }
                        }));
                    } else if att.mime_type.starts_with("image/") {
                        blocks.push(json!({
                            "type": "image",
                            "source": { "type": "base64", "media_type": att.mime_type, "data": att.data_base64 }
                        }));
                    }
                }
                last_u["content"] = Value::Array(blocks);
            }
        }
        let mut body = json!({
            "model": model,
            "max_tokens": 2048,
            "temperature": 0.4,
            "messages": merged
        });
        if !system.is_empty() {
            body["system"] = Value::String(system.to_string());
        }
        let resp = self
            .http
            .post(&url)
            .header("x-api-key", key)
            .header("anthropic-version", "2023-06-01")
            .json(&body)
            .send()
            .await
            .map_err(|e| format!("Erreur reseau Anthropic : {e}"))?;
        let status = resp.status();
        let raw = resp.text().await.unwrap_or_default();
        if !status.is_success() {
            return Err(format!("Erreur IA (anthropic / {model}) HTTP {}", status.as_u16()));
        }
        let data: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        let text = data["content"]
            .as_array()
            .map(|arr| {
                arr.iter()
                    .filter(|b| b["type"] == "text")
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default()
            .trim()
            .to_string();
        if text.is_empty() {
            return Err("Reponse vide du modele Anthropic.".into());
        }
        let tokens = data["usage"]["output_tokens"].as_u64().unwrap_or(0);
        let stop_reason = data["stop_reason"].as_str().unwrap_or("").to_string();
        Ok((text, LlmMetrics {
            model,
            tokens,
            stop_reason,
            ..Default::default()
        }))
    }

    async fn call_openai_compat(
        &self,
        provider: &str,
        req: &RequestKeys,
        system: &str,
        messages: &[ChatMessage],
    ) -> Result<(String, LlmMetrics), String> {
        let (url, key, model) = match provider {
            "deepseek" => (
                validate_provider_url("deepseek", &std::env::var("DEEPSEEK_BASE_URL").unwrap_or_else(|_| "https://api.deepseek.com/v1/chat/completions".into()))?,
                self.effective_key(&req.deepseek_key, "deepseekKey", "DEEPSEEK_API_KEY"),
                if !req.deepseek_model.is_empty() { req.deepseek_model.clone() } else { std::env::var("DEEPSEEK_MODEL").unwrap_or_else(|_| "deepseek-chat".into()) },
            ),
            "groq" => (
                validate_provider_url("groq", &std::env::var("GROQ_BASE_URL").unwrap_or_else(|_| "https://api.groq.com/openai/v1/chat/completions".into()))?,
                self.effective_key(&req.groq_key, "groqKey", "GROQ_API_KEY"),
                if !req.groq_model.is_empty() { req.groq_model.clone() } else { std::env::var("GROQ_MODEL").unwrap_or_else(|_| "llama-3.3-70b-versatile".into()) },
            ),
            "openai" => (
                validate_provider_url("openai", &std::env::var("OPENAI_BASE_URL").unwrap_or_else(|_| "https://api.openai.com/v1/chat/completions".into()))?,
                self.effective_key(&req.openai_key, "openaiKey", "OPENAI_API_KEY"),
                std::env::var("OPENAI_MODEL").unwrap_or_else(|_| "gpt-4o-mini".into()),
            ),
            _ => {
                let mut local_url = validate_provider_url("local", &self.effective_local_url())?;
                let mut local_model = {
                    let pref = self.vault.get_pref("localLlmModel");
                    if !pref.is_empty() { pref } else { std::env::var("LM_MODEL").unwrap_or_default() }
                };
                if local_model.is_empty() {
                    let st = self.probe_local().await;
                    if st.online {
                        if let Ok(u) = validate_provider_url("local", &st.url) {
                            local_url = u;
                        }
                        local_model = st.model;
                    }
                }
                (local_url, std::env::var("LM_API_KEY").unwrap_or_default(), local_model)
            }
        };
        let mut payload_msgs = Vec::new();
        if !system.is_empty() {
            payload_msgs.push(json!({ "role": "system", "content": system }));
        }
        for m in messages {
            payload_msgs.push(json!({ "role": m.role, "content": m.content }));
        }
        let mut body = json!({
            "messages": payload_msgs,
            "temperature": 0.45,
            "max_tokens": 1600
        });
        if !model.is_empty() {
            body["model"] = Value::String(model);
        }
        let mut req_builder = self.http.post(&url).json(&body);
        if provider == "local" {
            req_builder = req_builder.timeout(Duration::from_secs(180));
        }
        if !key.is_empty() {
            req_builder = req_builder.bearer_auth(&key);
        }
        let resp = req_builder
            .send()
            .await
            .map_err(|e| format!("Serveur IA hors ligne ({provider}) : {e}"))?;
        let mut status = resp.status();
        let mut raw = resp.text().await.unwrap_or_default();
        if status.as_u16() == 404 && provider == "groq" && !key.is_empty() {
            if let Ok(m_resp) = self
                .http
                .get("https://api.groq.com/openai/v1/models")
                .bearer_auth(&key)
                .send()
                .await
            {
                if let Ok(m_data) = m_resp.json::<Value>().await {
                    let preferred = [
                        "openai/gpt-oss-20b",
                        "openai/gpt-oss-120b",
                        "llama-3.3",
                        "qwen",
                        "llama-4",
                        "kimi",
                        "llama-3.1",
                    ];
                    let candidates_m: Vec<String> = m_data["data"]
                        .as_array()
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|m| m["id"].as_str())
                                .filter(|id| {
                                    let low = id.to_ascii_lowercase();
                                    !low.contains("whisper")
                                        && !low.contains("tts")
                                        && !low.contains("guard")
                                        && !low.contains("playai")
                                        && !low.contains("safeguard")
                                        && !low.contains("allam")
                                })
                                .map(String::from)
                                .collect()
                        })
                        .unwrap_or_default();
                    let chosen = preferred
                        .iter()
                        .find_map(|p| candidates_m.iter().find(|id| id.to_ascii_lowercase().contains(p)).cloned())
                        .or_else(|| candidates_m.first().cloned());
                    if let Some(alt) = chosen {
                        body["model"] = Value::String(alt);
                        if let Ok(r2) = self.http.post(&url).bearer_auth(&key).json(&body).send().await {
                            status = r2.status();
                            raw = r2.text().await.unwrap_or_default();
                        }
                    }
                }
            }
        }
        if !status.is_success() {
            let detail = serde_json::from_str::<Value>(&raw)
                .ok()
                .and_then(|v| v["error"]["message"].as_str().map(String::from))
                .unwrap_or_else(|| raw.chars().take(160).collect());
            return Err(format!("Erreur IA ({provider}) HTTP {} : {detail}", status.as_u16()));
        }
        let data: Value = serde_json::from_str(&raw).unwrap_or(Value::Null);
        let text = data["choices"][0]["message"]["content"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_string();
        if text.is_empty() {
            return Err(format!("Reponse vide du modele {provider}."));
        }
        let used_model = data["model"]
            .as_str()
            .map(String::from)
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| body["model"].as_str().unwrap_or(provider).to_string());
        let tokens = data["usage"]["completion_tokens"].as_u64().unwrap_or(0);
        let stop_reason = data["choices"][0]["finish_reason"].as_str().unwrap_or("").to_string();
        let thought = data["choices"][0]["message"]["reasoning_content"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_string();
        Ok((text, LlmMetrics {
            model: used_model,
            tokens,
            stop_reason,
            thought,
            ..Default::default()
        }))
    }
}
