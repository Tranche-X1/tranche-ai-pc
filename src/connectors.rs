use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use chrono::Utc;
use rand::RngCore;
use reqwest::Client;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use sysinfo::System;

use crate::security::{redact_secrets, sanitize_user_input};
use crate::vault::KeyVault;

const DEFAULT_MS_CLIENT_ID: &str = "6bd560b8-2c7b-40bd-9419-873a06e2eb51";
const MS_SCOPES: &str = "offline_access User.Read Mail.Read Mail.Send Calendars.ReadWrite";

struct PkceSession {
    verifier: String,
    client_id: String,
    expires_at: Instant,
}

pub struct Connectors {
    http: Client,
    vault: Arc<KeyVault>,
    workspace_dir: PathBuf,
    pkce_states: Mutex<HashMap<String, PkceSession>>,
}

impl Connectors {
    pub fn new(vault: Arc<KeyVault>, workspace_dir: PathBuf) -> Self {
        let _ = std::fs::create_dir_all(&workspace_dir);
        let http = Client::builder()
            .timeout(Duration::from_secs(20))
            .user_agent("TrancheAI-Rust/1.2.7")
            .build()
            .expect("connectors http client");
        Self {
            http,
            vault,
            workspace_dir,
            pkce_states: Mutex::new(HashMap::new()),
        }
    }

    pub fn outlook_status(&self) -> Value {
        let token = self.vault.get_secret("msAccessToken");
        let email = self.vault.get_pref("msUserEmail");
        json!({
            "connected": !token.is_empty(),
            "email": email,
            "provider": "outlook"
        })
    }

    pub fn outlook_disconnect(&self) -> Value {
        let mut s = HashMap::new();
        s.insert("msAccessToken".into(), "__CLEAR__".into());
        s.insert("msRefreshToken".into(), "__CLEAR__".into());
        let mut p = HashMap::new();
        p.insert("msUserEmail".into(), String::new());
        p.insert("msTokenExpiresAt".into(), String::new());
        self.vault.update(&s, &p);
        self.outlook_status()
    }

    pub fn outlook_pkce_start(&self, client_id_in: &str, port: u16) -> Value {
        let client_id = if client_id_in.trim().is_empty() {
            let v = self.vault.get_secret("msClientId");
            if v.is_empty() { DEFAULT_MS_CLIENT_ID.to_string() } else { v }
        } else {
            client_id_in.trim().to_string()
        };
        let mut raw_ver = [0u8; 32];
        rand::thread_rng().fill_bytes(&mut raw_ver);
        let verifier = URL_SAFE_NO_PAD.encode(raw_ver);
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let state = uuid::Uuid::new_v4().simple().to_string();

        let mut map = self.pkce_states.lock().unwrap();
        map.retain(|_, v| v.expires_at > Instant::now());
        map.insert(
            state.clone(),
            PkceSession {
                verifier,
                client_id: client_id.clone(),
                expires_at: Instant::now() + Duration::from_secs(600),
            },
        );

        let redirect_uri = format!("http://127.0.0.1:{port}/api/connectors/outlook/callback");
        let auth_url = format!(
            "https://login.microsoftonline.com/common/oauth2/v2.0/authorize?client_id={}&response_type=code&redirect_uri={}&response_mode=query&scope={}&state={}&code_challenge={}&code_challenge_method=S256",
            urlencoding(&client_id),
            urlencoding(&redirect_uri),
            urlencoding(MS_SCOPES),
            urlencoding(&state),
            urlencoding(&challenge)
        );
        json!({ "authUrl": auth_url, "state": state })
    }

    pub async fn outlook_pkce_callback(&self, code: &str, state: &str, port: u16) -> Result<Value, String> {
        let entry = self
            .pkce_states
            .lock()
            .unwrap()
            .remove(state)
            .ok_or_else(|| "Etat OAuth invalide ou expire.".to_string())?;
        if entry.expires_at <= Instant::now() {
            return Err("Session OAuth expiree.".into());
        }
        let redirect_uri = format!("http://127.0.0.1:{port}/api/connectors/outlook/callback");
        let resp = self
            .http
            .post("https://login.microsoftonline.com/common/oauth2/v2.0/token")
            .form(&[
                ("client_id", entry.client_id.as_str()),
                ("grant_type", "authorization_code"),
                ("code", code),
                ("redirect_uri", redirect_uri.as_str()),
                ("code_verifier", entry.verifier.as_str()),
                ("scope", MS_SCOPES),
            ])
            .send()
            .await
            .map_err(|e| format!("Erreur echange token Microsoft : {e}"))?;
        let data: Value = resp.json().await.map_err(|_| "Reponse token Microsoft invalide.".to_string())?;
        let access = data["access_token"].as_str().unwrap_or("").to_string();
        if access.is_empty() {
            let msg = data["error_description"].as_str().unwrap_or("Echec OAuth Microsoft");
            return Err(msg.chars().take(180).collect());
        }
        let refresh = data["refresh_token"].as_str().unwrap_or("").to_string();
        let email = self.fetch_outlook_me(&access).await.unwrap_or_default();

        let mut s = HashMap::new();
        s.insert("msAccessToken".into(), access);
        if !refresh.is_empty() {
            s.insert("msRefreshToken".into(), refresh);
        }
        s.insert("msClientId".into(), entry.client_id);
        let mut p = HashMap::new();
        p.insert("msUserEmail".into(), email.clone());
        self.vault.update(&s, &p);
        Ok(json!({ "connected": true, "email": email }))
    }

    async fn fetch_outlook_me(&self, token: &str) -> Result<String, String> {
        let resp = self
            .http
            .get("https://graph.microsoft.com/v1.0/me")
            .bearer_auth(token)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        let v: Value = resp.json().await.map_err(|e| e.to_string())?;
        Ok(v["mail"]
            .as_str()
            .or_else(|| v["userPrincipalName"].as_str())
            .unwrap_or("")
            .to_string())
    }

    pub async fn outlook_recent_emails(&self, limit: usize) -> Result<Value, String> {
        let token = self.vault.get_secret("msAccessToken");
        if token.is_empty() {
            return Ok(json!({ "status": "mcp_connection_required", "provider": "outlook", "emails": [] }));
        }
        let capped = limit.clamp(1, 20);
        let url = format!(
            "https://graph.microsoft.com/v1.0/me/messages?$top={capped}&$select=subject,from,receivedDateTime,bodyPreview"
        );
        let resp = self.http.get(&url).bearer_auth(&token).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Graph API Outlook HTTP {}.", resp.status().as_u16()));
        }
        let data: Value = resp.json().await.unwrap_or(Value::Null);
        let list: Vec<Value> = data["value"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|m| {
                json!({
                    "subject": m["subject"].as_str().unwrap_or("(Sans objet)"),
                    "from": m["from"]["emailAddress"]["address"].as_str().unwrap_or(""),
                    "date": m["receivedDateTime"].as_str().unwrap_or(""),
                    "preview": m["bodyPreview"].as_str().unwrap_or("").chars().take(240).collect::<String>()
                })
            })
            .collect();
        Ok(json!({ "provider": "outlook", "emails": list }))
    }

    pub async fn outlook_send_email(&self, to: &str, subject: &str, body: &str) -> Result<Value, String> {
        let token = self.vault.get_secret("msAccessToken");
        if token.is_empty() {
            return Ok(json!({ "status": "mcp_connection_required", "provider": "outlook" }));
        }
        let payload = json!({
            "message": {
                "subject": sanitize_user_input(subject, 200),
                "body": { "contentType": "Text", "content": sanitize_user_input(body, 8000) },
                "toRecipients": [{ "emailAddress": { "address": to.trim() } }]
            }
        });
        let resp = self
            .http
            .post("https://graph.microsoft.com/v1.0/me/sendMail")
            .bearer_auth(&token)
            .json(&payload)
            .send()
            .await
            .map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Envoi Outlook HTTP {}.", resp.status().as_u16()));
        }
        Ok(json!({ "sent": true, "to": to.trim(), "provider": "outlook" }))
    }

    pub async fn outlook_calendar_list(&self, days: i64) -> Result<Value, String> {
        let token = self.vault.get_secret("msAccessToken");
        if token.is_empty() {
            return Ok(json!({ "status": "mcp_connection_required", "provider": "outlook", "events": [] }));
        }
        let now = Utc::now();
        let end = now + chrono::Duration::days(days.clamp(1, 60));
        let url = format!(
            "https://graph.microsoft.com/v1.0/me/calendarView?startDateTime={}&endDateTime={}&$top=20&$select=id,subject,start,end",
            urlencoding(&now.to_rfc3339()),
            urlencoding(&end.to_rfc3339())
        );
        let resp = self.http.get(&url).bearer_auth(&token).send().await.map_err(|e| e.to_string())?;
        if !resp.status().is_success() {
            return Err(format!("Agenda Outlook HTTP {}.", resp.status().as_u16()));
        }
        let data: Value = resp.json().await.unwrap_or(Value::Null);
        Ok(json!({ "provider": "outlook", "events": data["value"].clone() }))
    }

    pub async fn web_search(&self, query: &str) -> Result<Value, String> {
        let clean = sanitize_user_input(query, 240);
        if clean.is_empty() {
            return Err("Requete web vide.".into());
        }
        let url = format!(
            "https://api.duckduckgo.com/?q={}&format=json&no_html=1&skip_disambig=1",
            urlencoding(&clean)
        );
        let resp = self.http.get(&url).send().await.map_err(|e| format!("Recherche web : {e}"))?;
        let data: Value = resp.json().await.unwrap_or(Value::Null);
        let mut snippets = Vec::new();
        if let Some(abs) = data["AbstractText"].as_str() {
            if !abs.is_empty() {
                snippets.push(json!({
                    "title": data["Heading"].as_str().unwrap_or(&clean),
                    "snippet": abs,
                    "url": data["AbstractURL"].as_str().unwrap_or("")
                }));
            }
        }
        if let Some(rel) = data["RelatedTopics"].as_array() {
            for item in rel.iter().take(5) {
                if let Some(txt) = item["Text"].as_str() {
                    snippets.push(json!({
                        "title": clean,
                        "snippet": txt,
                        "url": item["FirstURL"].as_str().unwrap_or("")
                    }));
                }
            }
        }
        Ok(json!({ "query": clean, "results": snippets }))
    }

    pub async fn web_fetch(&self, raw_url: &str) -> Result<Value, String> {
        let parsed = url::Url::parse(raw_url.trim())
            .map_err(|_| "URL invalide.".to_string())?;
        if parsed.scheme() != "https" {
            return Err("HTTPS obligatoire pour web_fetch.".into());
        }
        let host = parsed
            .host_str()
            .ok_or_else(|| "Hote manquant.".to_string())?
            .trim_matches(|c| c == '[' || c == ']')
            .to_ascii_lowercase();
        if host == "localhost"
            || host == "metadata.google.internal"
            || host.starts_with("127.")
            || host.starts_with("10.")
            || host.starts_with("192.168.")
            || host.starts_with("169.254.")
            || host.starts_with("fe80:")
            || host.starts_with("fc00:")
            || host.starts_with("fd")
            || host == "::1"
            || host == "0.0.0.0"
        {
            return Err("Hote prive interdit (protection SSRF).".into());
        }
        if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
            let o = ip.octets();
            if ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || ip.is_unspecified()
                || (o[0] == 172 && (16..=31).contains(&o[1]))
            {
                return Err("IP privee interdite (protection SSRF).".into());
            }
        }
        let resp = self
            .http
            .get(parsed.as_str())
            .timeout(Duration::from_secs(12))
            .header("Accept-Language", "fr-FR,fr;q=0.9,en;q=0.8")
            .send()
            .await
            .map_err(|e| format!("Erreur web_fetch : {e}"))?;
        let status = resp.status().as_u16();
        let raw_html = resp.text().await.unwrap_or_default();
        let capped: String = raw_html.chars().take(180_000).collect();

        let is_live_broadcast = capped.contains("\"isLiveBroadcast\":true");
        let title = regex::Regex::new(r"(?is)<title[^>]*>(.*?)</title>")
            .ok()
            .and_then(|re| re.captures(&capped))
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().chars().take(180).collect::<String>())
            .unwrap_or_default();
        let meta_desc = regex::Regex::new(r#"(?is)<meta[^>]+(?:name|property)=["'](?:description|og:description)["'][^>]+content=["']([^"']+)["']"#)
            .ok()
            .and_then(|re| re.captures(&capped))
            .and_then(|c| c.get(1))
            .map(|m| m.as_str().trim().chars().take(320).collect::<String>())
            .unwrap_or_default();
        let no_scripts = regex::Regex::new(r"(?is)<(script|style|noscript)[^>]*>.*?</(script|style|noscript)>")
            .map(|re| re.replace_all(&capped, " ").into_owned())
            .unwrap_or(capped);
        let plain = regex::Regex::new(r"(?is)<[^>]+>")
            .map(|re| re.replace_all(&no_scripts, " ").into_owned())
            .unwrap_or(no_scripts);
        let compact: String = plain
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(2200)
            .collect();

        Ok(json!({
            "url": parsed.as_str(),
            "httpStatus": status,
            "title": title,
            "description": meta_desc,
            "isLiveBroadcast": is_live_broadcast,
            "textSnippet": redact_secrets(&compact)
        }))
    }

    pub async fn notion_search(&self, api_key: &str, query: &str, page_size: u8) -> Result<Value, String> {
        let key = if !api_key.trim().is_empty() {
            api_key.trim().to_string()
        } else {
            let v = self.vault.get_secret("notionKey");
            if !v.is_empty() { v } else { std::env::var("NOTION_API_KEY").unwrap_or_default() }
        };
        if key.is_empty() {
            return Err("Cle API Notion non configuree.".into());
        }
        let resp = self
            .http
            .post("https://api.notion.com/v1/search")
            .bearer_auth(key)
            .header("Notion-Version", "2022-06-28")
            .json(&json!({ "query": query, "page_size": page_size.clamp(1, 20) }))
            .send()
            .await
            .map_err(|e| format!("Notion erreur : {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Notion HTTP {}.", resp.status().as_u16()));
        }
        let data: Value = resp.json().await.unwrap_or(Value::Null);
        Ok(data["results"].clone())
    }

    pub fn pc_diagnostic(&self) -> Value {
        let mut sys = System::new_all();
        sys.refresh_all();
        let total_mem_mb = sys.total_memory() / (1024 * 1024);
        let used_mem_mb = sys.used_memory() / (1024 * 1024);
        let cpu_count = sys.cpus().len();
        let cpu_usage = sys.global_cpu_usage();
        json!({
            "runtime": "Tranche AI Native Rust",
            "os": System::name().unwrap_or_else(|| "Windows".into()),
            "osVersion": System::os_version().unwrap_or_default(),
            "cpuCount": cpu_count,
            "cpuUsagePct": (cpu_usage * 10.0).round() / 10.0,
            "ramUsedMb": used_mem_mb,
            "ramTotalMb": total_mem_mb,
            "ramFreeMb": total_mem_mb.saturating_sub(used_mem_mb)
        })
    }

    pub fn check_local_port(&self, port: u16) -> Value {
        let addr = format!("127.0.0.1:{port}");
        let open = TcpStream::connect_timeout(
            &addr.parse().unwrap(),
            Duration::from_millis(250),
        )
        .is_ok();
        json!({ "port": port, "inUse": open })
    }

    pub fn sandbox_list(&self, rel: &str) -> Result<Value, String> {
        let target = safe_join(&self.workspace_dir, rel)?;
        let mut entries = Vec::new();
        for entry in std::fs::read_dir(&target).map_err(|e| e.to_string())?.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            let is_dir = entry.file_type().map(|t| t.is_dir()).unwrap_or(false);
            entries.push(json!({ "name": name, "isDir": is_dir }));
            if entries.len() >= 100 {
                break;
            }
        }
        Ok(json!({ "path": rel, "entries": entries }))
    }

    pub fn sandbox_read(&self, rel: &str) -> Result<String, String> {
        let target = safe_join(&self.workspace_dir, rel)?;
        let meta = std::fs::metadata(&target).map_err(|e| e.to_string())?;
        if !meta.is_file() || meta.len() > 256 * 1024 {
            return Err("Fichier invalide ou trop volumineux (max 256 Ko).".into());
        }
        let raw = std::fs::read_to_string(&target).map_err(|e| e.to_string())?;
        Ok(redact_secrets(&raw).chars().take(12000).collect())
    }
}

fn safe_join(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let clean = rel.trim().trim_start_matches(['/', '\\']);
    if clean.contains("..") {
        return Err("Chemin hors bac a sable interdit.".into());
    }
    let joined = if clean.is_empty() || clean == "." {
        root.to_path_buf()
    } else {
        root.join(clean)
    };
    let canon_root = std::fs::canonicalize(root).map_err(|e| e.to_string())?;
    let canon_target = std::fs::canonicalize(&joined).map_err(|_| "Chemin introuvable dans le bac a sable.".to_string())?;
    if !canon_target.starts_with(&canon_root) {
        return Err("Acces hors bac a sable refuse.".into());
    }
    Ok(canon_target)
}

fn urlencoding(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for b in input.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => out.push(b as char),
            _ => out.push_str(&format!("%{:02X}", b)),
        }
    }
    out
}
