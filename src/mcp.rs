use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::Mutex;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex as AsyncMutex;
use tokio::time::{timeout, Duration};

use crate::claude_code::{build_safe_env, resolve_claude_spawn_spec, INSTALL_HINT};
use crate::security::{has_tool_poisoning, redact_secrets, strip_invisible_unicode, validate_mcp_http_url};

pub const MCP_PROTOCOL_VERSION: &str = "2024-11-05";
const MAX_SERVERS: usize = 20;

static SERVER_ID_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-zA-Z0-9_\-]{2,48}$").unwrap());
static TOOL_NAME_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-zA-Z0-9_.\-]{1,64}$").unwrap());

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct McpToolMeta {
    pub name: String,
    pub description: String,
    #[serde(skip_serializing)]
    #[allow(dead_code)]
    pub fingerprint: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerView {
    pub id: String,
    pub transport: String,
    pub enabled: bool,
    pub status: String,
    pub tool_count: usize,
}

#[derive(Debug, Clone)]
struct McpServerConfig {
    id: String,
    transport: String,
    url: String,
    command: String,
    args: Vec<String>,
    trusted_preset: bool,
    enabled: bool,
    status: String,
    tools: Vec<McpToolMeta>,
}

struct StdioHandle {
    _child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    fingerprints: HashMap<String, String>,
}

pub struct McpRegistry {
    http: Client,
    servers: Mutex<HashMap<String, McpServerConfig>>,
    stdio_handles: AsyncMutex<HashMap<String, StdioHandle>>,
}

impl McpRegistry {
    pub fn new() -> Self {
        Self {
            http: Client::builder()
                .timeout(Duration::from_secs(20))
                .build()
                .expect("mcp http client"),
            servers: Mutex::new(HashMap::new()),
            stdio_handles: AsyncMutex::new(HashMap::new()),
        }
    }

    pub fn register_http(&self, id: &str, url: &str) -> Result<McpServerView, String> {
        let clean_id = id.trim();
        if !SERVER_ID_RE.is_match(clean_id) {
            return Err("Identifiant serveur MCP invalide.".into());
        }
        let safe_url = validate_mcp_http_url(url)?;
        let mut map = self.servers.lock().unwrap();
        if map.len() >= MAX_SERVERS && !map.contains_key(clean_id) {
            return Err("Limite maximale de serveurs MCP atteinte.".into());
        }
        let cfg = McpServerConfig {
            id: clean_id.to_string(),
            transport: "http".into(),
            url: safe_url,
            command: String::new(),
            args: Vec::new(),
            trusted_preset: false,
            enabled: true,
            status: "registered".into(),
            tools: Vec::new(),
        };
        let view = to_view(&cfg);
        map.insert(clean_id.to_string(), cfg);
        Ok(view)
    }

    pub async fn remove_server(&self, id: &str) -> bool {
        self.stdio_handles.lock().await.remove(id);
        self.servers.lock().unwrap().remove(id).is_some()
    }

    pub async fn connect_claude_code_preset(&self) -> Result<McpServerView, String> {
        let spec = resolve_claude_spawn_spec()
            .ok_or_else(|| format!("Claude Code CLI non installe sur ce PC. {INSTALL_HINT}"))?;
        self.remove_server("claude-code").await;
        let mut args = spec.base_args;
        args.push("mcp".into());
        args.push("serve".into());
        let cfg = McpServerConfig {
            id: "claude-code".into(),
            transport: "stdio".into(),
            url: String::new(),
            command: spec.command.to_string_lossy().into_owned(),
            args,
            trusted_preset: true,
            enabled: true,
            status: "registered".into(),
            tools: Vec::new(),
        };
        self.servers.lock().unwrap().insert("claude-code".into(), cfg);
        match self.connect_server("claude-code").await {
            Ok(v) => Ok(v),
            Err(e) => {
                self.remove_server("claude-code").await;
                Err(e)
            }
        }
    }

    pub fn claude_code_status(&self) -> Value {
        let spec = resolve_claude_spawn_spec();
        let map = self.servers.lock().unwrap();
        let srv = map.get("claude-code");
        let connected = srv.map(|s| s.status == "connected").unwrap_or(false);
        let tools: Vec<String> = srv
            .map(|s| s.tools.iter().map(|t| t.name.clone()).collect())
            .unwrap_or_default();
        json!({
            "installed": spec.is_some(),
            "binaryKind": spec.as_ref().map(|s| s.kind).unwrap_or(""),
            "connected": connected,
            "toolCount": tools.len(),
            "tools": tools,
            "installHint": if spec.is_some() { "" } else { INSTALL_HINT }
        })
    }

    pub async fn connect_server(&self, id: &str) -> Result<McpServerView, String> {
        let cfg = self
            .servers
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or_else(|| format!("Serveur MCP introuvable : {id}"))?;

        let tools = if cfg.transport == "http" {
            self.http_rpc(&cfg.url, "initialize", json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "tranche-ai-rust", "version": "1.2.7" }
            }))
            .await?;
            let list_res = self.http_rpc(&cfg.url, "tools/list", json!({})).await?;
            parse_and_verify_tools(&list_res, None)?
        } else {
            if !cfg.trusted_preset {
                return Err("Transport stdio dynamique desactive par securite.".into());
            }
            let mut cmd = Command::new(&cfg.command);
            cmd.args(&cfg.args)
                .env_clear()
                .envs(build_safe_env(""))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .kill_on_drop(true);
            #[cfg(windows)]
            {
                const CREATE_NO_WINDOW: u32 = 0x08000000;
                cmd.creation_flags(CREATE_NO_WINDOW);
            }
            let mut child = cmd
                .spawn()
                .map_err(|e| format!("Echec lancement MCP stdio {id} : {e}"))?;
            let stdin = child.stdin.take().ok_or("stdin indisponible")?;
            let stdout = BufReader::new(child.stdout.take().ok_or("stdout indisponible")?);
            let mut handle = StdioHandle {
                _child: child,
                stdin,
                stdout,
                next_id: 1,
                fingerprints: HashMap::new(),
            };
            stdio_rpc(&mut handle, "initialize", json!({
                "protocolVersion": MCP_PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "tranche-ai-rust", "version": "1.2.7" }
            }))
            .await?;
            let list_res = stdio_rpc(&mut handle, "tools/list", json!({})).await?;
            let verified = parse_and_verify_tools(&list_res, Some(&mut handle.fingerprints))?;
            self.stdio_handles.lock().await.insert(id.to_string(), handle);
            verified
        };

        let mut map = self.servers.lock().unwrap();
        let entry = map.get_mut(id).ok_or("Serveur retire pendant la connexion.")?;
        entry.status = "connected".into();
        entry.tools = tools;
        Ok(to_view(entry))
    }

    pub async fn call_tool(&self, server_id: &str, tool_name: &str, args: Value) -> Result<String, String> {
        let body_str = serde_json::to_string(&args).unwrap_or_default();
        if body_str.len() > 65536 {
            return Err("Arguments outil MCP trop volumineux (max 64 Ko).".into());
        }
        let cfg = self
            .servers
            .lock()
            .unwrap()
            .get(server_id)
            .cloned()
            .ok_or_else(|| format!("Serveur MCP non connecte : {server_id}"))?;

        let raw = if cfg.transport == "http" {
            self.http_rpc(
                &cfg.url,
                "tools/call",
                json!({ "name": tool_name, "arguments": args }),
            )
            .await?
        } else {
            let mut handles = self.stdio_handles.lock().await;
            let handle = handles
                .get_mut(server_id)
                .ok_or_else(|| format!("Processus MCP stdio non connecte : {server_id}"))?;
            stdio_rpc(
                handle,
                "tools/call",
                json!({ "name": tool_name, "arguments": args }),
            )
            .await?
        };
        let text = serde_json::to_string(&raw).unwrap_or_default();
        Ok(redact_secrets(&strip_invisible_unicode(&text))
            .chars()
            .take(8000)
            .collect())
    }

    pub fn list_servers(&self) -> Vec<McpServerView> {
        self.servers.lock().unwrap().values().map(to_view).collect()
    }

    pub fn list_connected_tools(&self) -> Value {
        let map = self.servers.lock().unwrap();
        let items: Vec<Value> = map
            .values()
            .map(|s| {
                json!({
                    "id": s.id,
                    "transport": s.transport,
                    "status": s.status,
                    "tools": s.tools
                })
            })
            .collect();
        Value::Array(items)
    }

    pub fn capabilities(&self) -> Value {
        json!({
            "protocol": MCP_PROTOCOL_VERSION,
            "clientReady": true,
            "serverReady": true,
            "serverEndpoint": "/mcp",
            "exposedTools": ["tranche_memory_read", "tranche_pc_diagnostic"],
            "registeredServers": self.list_servers()
        })
    }

    async fn http_rpc(&self, url: &str, method: &str, params: Value) -> Result<Value, String> {
        let payload = json!({ "jsonrpc": "2.0", "id": 1, "method": method, "params": params });
        let resp = self
            .http
            .post(url)
            .header("Content-Type", "application/json")
            .json(&payload)
            .send()
            .await
            .map_err(|e| format!("Erreur MCP HTTP : {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("Serveur MCP HTTP {}.", resp.status().as_u16()));
        }
        let data: Value = resp
            .json()
            .await
            .map_err(|_| "Reponse JSON MCP invalide.".to_string())?;
        if let Some(err) = data.get("error") {
            return Err(err["message"].as_str().unwrap_or("Erreur MCP HTTP.").to_string());
        }
        Ok(data.get("result").cloned().unwrap_or(Value::Null))
    }
}

async fn stdio_rpc(handle: &mut StdioHandle, method: &str, params: Value) -> Result<Value, String> {
    let id = handle.next_id;
    handle.next_id += 1;
    let payload = json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
    let line = format!("{}\n", serde_json::to_string(&payload).unwrap());
    handle
        .stdin
        .write_all(line.as_bytes())
        .await
        .map_err(|e| format!("Echec ecriture MCP stdio : {e}"))?;
    handle
        .stdin
        .flush()
        .await
        .map_err(|e| format!("Echec flush MCP stdio : {e}"))?;

    let fut = async {
        let mut buf = String::new();
        loop {
            buf.clear();
            let n = handle
                .stdout
                .read_line(&mut buf)
                .await
                .map_err(|e| format!("Lecture MCP stdio : {e}"))?;
            if n == 0 {
                return Err("Serveur MCP stdio ferme.".to_string());
            }
            let trimmed = buf.trim();
            if trimmed.is_empty() {
                continue;
            }
            let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
                continue;
            };
            if msg["id"].as_u64() == Some(id) {
                if let Some(err) = msg.get("error") {
                    return Err(err["message"].as_str().unwrap_or("Erreur MCP JSON-RPC.").to_string());
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
        }
    };

    timeout(Duration::from_secs(15), fut)
        .await
        .map_err(|_| format!("Timeout MCP sur {method}."))?
}

fn parse_and_verify_tools(
    list_res: &Value,
    mut fingerprints: Option<&mut HashMap<String, String>>,
) -> Result<Vec<McpToolMeta>, String> {
    let raw_tools = list_res["tools"].as_array().cloned().unwrap_or_default();
    let mut out = Vec::new();
    for t in raw_tools {
        let name = t["name"].as_str().unwrap_or("").trim().to_string();
        if !TOOL_NAME_RE.is_match(&name) {
            return Err(format!("Nom d outil MCP invalide : {name}"));
        }
        let clean_desc: String = strip_invisible_unicode(t["description"].as_str().unwrap_or(""))
            .trim()
            .chars()
            .take(600)
            .collect();
        if has_tool_poisoning(&clean_desc) {
            return Err(format!("Tool poisoning detecte dans la description de \"{name}\"."));
        }
        let mut hasher = Sha256::new();
        hasher.update(format!("{name}|{clean_desc}|{}", t["inputSchema"]).as_bytes());
        let fp = hex::encode(hasher.finalize());
        if let Some(ref mut map) = fingerprints {
            if let Some(prev) = map.get(&name) {
                if prev != &fp {
                    return Err(format!("Rug-pull detecte pour l outil \"{name}\"."));
                }
            }
            map.insert(name.clone(), fp.clone());
        }
        out.push(McpToolMeta {
            name,
            description: clean_desc,
            fingerprint: fp,
        });
    }
    Ok(out)
}

fn to_view(s: &McpServerConfig) -> McpServerView {
    McpServerView {
        id: s.id.clone(),
        transport: s.transport.clone(),
        enabled: s.enabled,
        status: s.status.clone(),
        tool_count: s.tools.len(),
    }
}
