#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod claude_code;
mod connectors;
mod llm;
mod mcp;
mod memory;
mod security;
mod vault;
mod voice;

use axum::{
    extract::{ConnectInfo, DefaultBodyLimit, Path as AxumPath, Query, State},
    http::{header, HeaderMap, HeaderValue, Method, Request, StatusCode},
    middleware::{self, Next},
    response::{
        sse::{Event, KeepAlive, Sse},
        Html, IntoResponse, Response,
    },
    routing::{delete, get, post},
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::convert::Infallible;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::broadcast;
use tokio_stream::wrappers::BroadcastStream;
use tokio_stream::StreamExt;
use tower_http::cors::CorsLayer;
use tower_http::services::ServeDir;
use tracing_subscriber::EnvFilter;

use crate::agent::AgentEngine;
use crate::connectors::Connectors;
use crate::llm::{LlmRouter, MediaAttachment, RequestKeys, VALID_PROVIDERS, VALID_TASK_MODES};
use crate::mcp::McpRegistry;
use crate::memory::{ChatMessage, MemoryManager, SessionStore};
use crate::security::{check_gateway_auth, is_allowed_cors_origin, RateLimiter};
use crate::vault::{AuditLog, KeyVault};

#[derive(Clone)]
struct AppState {
    port: u16,
    vault: Arc<KeyVault>,
    audit: Arc<AuditLog>,
    memory: Arc<MemoryManager>,
    sessions: Arc<SessionStore>,
    llm: Arc<LlmRouter>,
    mcp: Arc<McpRegistry>,
    connectors: Arc<Connectors>,
    agent: Arc<AgentEngine>,
    read_limit: Arc<RateLimiter>,
    chat_limit: Arc<RateLimiter>,
    cfg_limit: Arc<RateLimiter>,
    sse_tx: broadcast::Sender<String>,
    pending_confirm: Arc<Mutex<HashMap<String, (String, Instant)>>>,
}

fn extract_request_keys(headers: &HeaderMap) -> RequestKeys {
    let hdr = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim()
            .to_string()
    };
    let pref = hdr("x-user-llm-provider").to_ascii_lowercase();
    RequestKeys {
        deepseek_key: hdr("x-user-deepseek-key"),
        deepseek_model: hdr("x-user-deepseek-model"),
        groq_key: hdr("x-user-groq-key"),
        groq_model: hdr("x-user-groq-model"),
        gemini_key: hdr("x-user-gemini-key"),
        gemini_model: hdr("x-user-gemini-model"),
        openai_key: hdr("x-user-openai-key"),
        anthropic_key: hdr("x-user-anthropic-key"),
        anthropic_model: hdr("x-user-anthropic-model"),
        notion_key: hdr("x-user-notion-key"),
        azure_speech_key: hdr("x-user-azure-speech-key"),
        azure_speech_region: hdr("x-user-azure-speech-region"),
        preferred_provider: if VALID_PROVIDERS.contains(&pref.as_str()) { pref } else { String::new() },
    }
}

fn auth_and_limit(
    _state: &AppState,
    addr: SocketAddr,
    headers: &HeaderMap,
    limiter: &RateLimiter,
    bucket: &str,
) -> Result<(), (StatusCode, Json<Value>)> {
    if !limiter.check(&format!("{bucket}:{}", addr.ip())) {
        return Err((
            StatusCode::TOO_MANY_REQUESTS,
            Json(json!({ "success": false, "error": "Trop de requetes. Patientez une minute." })),
        ));
    }
    if let Err(msg) = check_gateway_auth(addr.ip(), headers) {
        return Err((
            StatusCode::UNAUTHORIZED,
            Json(json!({ "success": false, "error": msg })),
        ));
    }
    Ok(())
}

async fn security_headers(req: Request<axum::body::Body>, next: Next) -> Response {
    let path = req.uri().path().to_string();
    let is_api = path.starts_with("/api") || path == "/mcp";
    let is_asset = path == "/" || path.ends_with(".html") || path.ends_with(".css") || path.ends_with(".js");
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    h.insert(
        header::HeaderName::from_static("permissions-policy"),
        HeaderValue::from_static("camera=(), geolocation=(), microphone=(self)"),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static("default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"),
    );
    if is_api {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    } else if is_asset {
        h.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-cache"));
    }
    res
}

async fn api_health(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if !state.read_limit.check(&format!("read:{}", addr.ip())) {
        return (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "success": false, "error": "Limite atteinte." })));
    }
    let req_keys = extract_request_keys(&headers);
    let local_status = state.llm.probe_local().await;
    let providers = state.llm.available_providers(&req_keys);
    let requested = state.llm.requested_provider(&req_keys);
    let diag = state.connectors.pc_diagnostic();

    (
        StatusCode::OK,
        Json(json!({
            "success": true,
            "name": "Tranche AI (Rust Natif)",
            "phase": "Rust Native v1.2.7",
            "llm": {
                "ok": true,
                "requestedProvider": requested,
                "lastUsedProvider": state.llm.last_used_provider(),
                "localStatus": local_status,
                "providers": providers
            },
            "pc": diag,
            "voice": {
                "azureSpeechConfigured": !state.vault.get_secret("azureSpeechKey").is_empty(),
                "azureSpeechRegion": state.vault.get_pref("azureSpeechRegion"),
                "voiceId": { "sidecarOnline": false, "enrolled": false, "enforce": false }
            },
            "mcp": state.mcp.capabilities(),
            "skills": [
                { "id": "web_search", "name": "Recherche Web", "status": "active" },
                { "id": "notion", "name": "Notion", "status": "active" },
                { "id": "outlook", "name": "Microsoft Outlook", "status": "active" },
                { "id": "claude_code", "name": "Claude Code MCP & CLI", "status": "active" },
                { "id": "diagnostics", "name": "Diagnostic PC Rust Natif", "status": "active" }
            ]
        })),
    )
}

async fn api_app_version() -> impl IntoResponse {
    Json(json!({
        "success": true,
        "configured": true,
        "current": { "versionCode": 27, "versionName": "1.2.7-rust" },
        "updateAvailable": false,
        "latest": { "versionCode": 27, "versionName": "1.2.7-rust" }
    }))
}

async fn api_get_settings(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    let summary = state.vault.public_summary();
    (StatusCode::OK, Json(json!({ "success": true, "configured": summary.configured, "prefs": summary.prefs })))
}

#[derive(Deserialize)]
struct SettingsUpdateReq {
    #[serde(default)]
    secrets: HashMap<String, Value>,
    #[serde(default)]
    prefs: HashMap<String, Value>,
}

fn value_map_to_strings(raw: &HashMap<String, Value>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    for (k, v) in raw {
        let s = match v {
            Value::String(s) => s.clone(),
            Value::Bool(b) => b.to_string(),
            Value::Number(n) => n.to_string(),
            _ => continue,
        };
        out.insert(k.clone(), s);
    }
    out
}

async fn api_post_settings(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<SettingsUpdateReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    let secrets_map = value_map_to_strings(&body.secrets);
    let prefs_map = value_map_to_strings(&body.prefs);
    if let Some(p) = prefs_map.get("provider") {
        let _ = state.llm.set_active_provider(p);
    }
    let summary = state.vault.update(&secrets_map, &prefs_map);
    state.audit.append(
        "settings.vault.update",
        json!({ "prefs": prefs_map.keys().collect::<Vec<_>>(), "secretsCount": secrets_map.len() }),
    );
    (StatusCode::OK, Json(json!({ "success": true, "configured": summary.configured, "prefs": summary.prefs })))
}

#[derive(Deserialize)]
struct ProviderReq {
    provider: String,
}

async fn api_set_provider(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<ProviderReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    match state.llm.set_active_provider(&body.provider) {
        Ok(p) => (StatusCode::OK, Json(json!({ "success": true, "provider": p }))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))),
    }
}

async fn api_get_memory(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(file): AxumPath<String>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    match state.memory.read_file(&file) {
        Ok(content) => (StatusCode::OK, Json(json!({ "success": true, "file": file, "content": content }))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))),
    }
}

#[derive(Deserialize)]
struct MemoryWriteReq {
    content: String,
}

async fn api_put_memory(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(file): AxumPath<String>,
    Json(body): Json<MemoryWriteReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    match state.memory.write_file(&file, &body.content) {
        Ok(()) => {
            state.audit.append("memory.write", json!({ "file": file }));
            (StatusCode::OK, Json(json!({ "success": true, "file": file })))
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))),
    }
}

async fn api_list_sessions(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    (StatusCode::OK, Json(json!({ "success": true, "sessions": state.sessions.list() })))
}

#[derive(Deserialize)]
struct CreateSessionReq {
    #[serde(default)]
    title: String,
}

async fn api_create_session(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<CreateSessionReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    let sess = state.sessions.create(&body.title);
    (StatusCode::CREATED, Json(json!({ "success": true, "session": sess })))
}

async fn api_delete_session(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    if state.sessions.delete(&id) {
        (StatusCode::OK, Json(json!({ "success": true, "deleted": id })))
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "success": false, "error": "Session introuvable." })))
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ChatReq {
    #[serde(default)]
    message: String,
    #[serde(default)]
    session_id: String,
    #[serde(default)]
    history: Vec<ChatMessage>,
    #[serde(default)]
    task_mode: String,
    #[serde(default)]
    confirmed_tools: Vec<String>,
    #[serde(default)]
    attachments: Vec<MediaAttachment>,
    #[serde(default)]
    source: String,
}

fn is_explicit_confirmation(msg: &str) -> bool {
    let low = msg.trim().to_ascii_lowercase();
    matches!(
        low.as_str(),
        "oui" | "ok" | "yes" | "je confirme" | "confirme" | "valide" | "vas-y" | "go"
    )
}

async fn api_chat(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<ChatReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.chat_limit, "chat") {
        return e;
    }
    let req_keys = extract_request_keys(&headers);
    let task_mode = if VALID_TASK_MODES.contains(&body.task_mode.as_str()) {
        body.task_mode.as_str()
    } else {
        "auto"
    };

    let sess = if !body.session_id.is_empty() {
        if !SessionStore::is_valid_id(&body.session_id) {
            return (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": "Identifiant session invalide." })));
        }
        state.sessions.get(&body.session_id)
    } else {
        None
    };

    let history = sess
        .as_ref()
        .map(|s| s.messages.clone())
        .unwrap_or_else(|| body.history.iter().rev().take(12).rev().cloned().collect());
    let summary = sess.as_ref().map(|s| s.summary.clone()).unwrap_or_default();

    let mut confirmed = body.confirmed_tools.clone();
    let confirm_key = sess.as_ref().map(|s| s.id.clone()).unwrap_or_else(|| "default".into());
    {
        let mut pend = state.pending_confirm.lock().unwrap();
        if let Some((tool, exp)) = pend.get(&confirm_key).cloned() {
            if Instant::now() > exp {
                pend.remove(&confirm_key);
            } else if is_explicit_confirmation(&body.message) {
                if !confirmed.contains(&tool) {
                    confirmed.push(tool);
                }
                pend.remove(&confirm_key);
            }
        }
    }

    match state
        .agent
        .run_loop(&req_keys, &body.message, &history, &summary, task_mode, &confirmed, &body.attachments)
        .await
    {
        Ok(res) => {
            if let Some(ref p) = res.pending_confirmation {
                state.pending_confirm.lock().unwrap().insert(
                    confirm_key,
                    (p.tool.clone(), Instant::now() + Duration::from_secs(180)),
                );
            }
            if let Some(s) = sess {
                state.sessions.append_turn(&s.id, &body.message, &res.reply);
            }
            if body.source == "overlay" {
                let _ = state.sse_tx.send(
                    json!({
                        "userText": body.message,
                        "reply": res.reply,
                        "provider": res.provider
                    })
                    .to_string(),
                );
            }
            state.audit.append("chat.ok", json!({ "provider": res.provider, "steps": res.steps }));
            (
                StatusCode::OK,
                Json(json!({
                    "success": true,
                    "reply": res.reply,
                    "steps": res.steps,
                    "toolTrace": res.tool_trace,
                    "provider": res.provider,
                    "taskMode": task_mode,
                    "failover": res.failover,
                    "metrics": res.metrics
                })),
            )
        }
        Err(err) => {
            state.audit.append("chat.error", json!({ "error": err }));
            (StatusCode::SERVICE_UNAVAILABLE, Json(json!({ "success": false, "error": err })))
        }
    }
}

async fn api_audit(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    (StatusCode::OK, Json(json!({ "success": true, "events": state.audit.read_recent(50) })))
}

async fn api_events(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Sse<impl tokio_stream::Stream<Item = Result<Event, Infallible>>>, (StatusCode, Json<Value>)> {
    if let Err(msg) = check_gateway_auth(addr.ip(), &headers) {
        return Err((StatusCode::UNAUTHORIZED, Json(json!({ "success": false, "error": msg }))));
    }
    let rx = state.sse_tx.subscribe();
    let stream = BroadcastStream::new(rx).filter_map(|item| match item {
        Ok(data) => Some(Ok(Event::default().event("voice_turn").data(data))),
        Err(_) => None,
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::new().interval(Duration::from_secs(25))))
}

async fn api_mcp_rpc(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.chat_limit, "mcp") {
        return e;
    }
    let id = body.get("id").cloned().unwrap_or(Value::Null);
    let method = body["method"].as_str().unwrap_or("");
    let result = match method {
        "initialize" => json!({
            "protocolVersion": crate::mcp::MCP_PROTOCOL_VERSION,
            "capabilities": { "tools": {} },
            "serverInfo": { "name": "tranche-ai-rust", "version": "1.2.7" }
        }),
        "tools/list" => json!({
            "tools": [
                { "name": "tranche_pc_diagnostic", "description": "Diagnostic CPU et RAM du PC", "inputSchema": { "type": "object", "properties": {} } },
                { "name": "tranche_memory_read", "description": "Lit un fichier memoire (MEMORY.md, SOUL.md, SKILLS.md)", "inputSchema": { "type": "object", "properties": { "file": { "type": "string" } } } }
            ]
        }),
        "tools/call" => {
            let name = body["params"]["name"].as_str().unwrap_or("");
            match name {
                "tranche_pc_diagnostic" => json!({ "content": [{ "type": "text", "text": state.connectors.pc_diagnostic().to_string() }] }),
                "tranche_memory_read" => {
                    let f = body["params"]["arguments"]["file"].as_str().unwrap_or("MEMORY.md");
                    let txt = state.memory.read_file(f).unwrap_or_default();
                    json!({ "content": [{ "type": "text", "text": txt }] })
                }
                _ => return (StatusCode::OK, Json(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Outil inconnu" } }))),
            }
        }
        _ => return (StatusCode::OK, Json(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "Methode MCP inconnue" } }))),
    };
    (StatusCode::OK, Json(json!({ "jsonrpc": "2.0", "id": id, "result": result })))
}

async fn api_mcp_list(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    (StatusCode::OK, Json(json!({ "success": true, "servers": state.mcp.list_servers() })))
}

#[derive(Deserialize)]
struct RegisterMcpReq {
    id: String,
    #[serde(default)]
    url: String,
}

async fn api_mcp_register(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<RegisterMcpReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    match state.mcp.register_http(&body.id, &body.url) {
        Ok(srv) => {
            state.audit.append("mcp.server.register", json!({ "id": srv.id }));
            (StatusCode::CREATED, Json(json!({ "success": true, "server": srv })))
        }
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))),
    }
}

async fn api_mcp_connect(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    match state.mcp.connect_server(&id).await {
        Ok(srv) => (StatusCode::OK, Json(json!({ "success": true, "server": srv }))),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))),
    }
}

async fn api_mcp_delete(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    AxumPath(id): AxumPath<String>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    if state.mcp.remove_server(&id).await {
        (StatusCode::OK, Json(json!({ "success": true, "deleted": id })))
    } else {
        (StatusCode::NOT_FOUND, Json(json!({ "success": false, "error": "Serveur MCP introuvable." })))
    }
}

async fn api_claude_status(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    let mut v = state.mcp.claude_code_status();
    v["success"] = Value::Bool(true);
    (StatusCode::OK, Json(v))
}

async fn api_claude_connect(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    match state.mcp.connect_claude_code_preset().await {
        Ok(srv) => {
            let mut v = state.mcp.claude_code_status();
            v["success"] = Value::Bool(true);
            v["server"] = serde_json::to_value(srv).unwrap_or(Value::Null);
            (StatusCode::OK, Json(v))
        }
        Err(e) => {
            let mut v = state.mcp.claude_code_status();
            v["success"] = Value::Bool(false);
            v["error"] = Value::String(e);
            (StatusCode::BAD_REQUEST, Json(v))
        }
    }
}

async fn api_claude_disconnect(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    state.mcp.remove_server("claude-code").await;
    let mut v = state.mcp.claude_code_status();
    v["success"] = Value::Bool(true);
    (StatusCode::OK, Json(v))
}

async fn api_outlook_status(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    let mut v = state.connectors.outlook_status();
    v["success"] = Value::Bool(true);
    (StatusCode::OK, Json(v))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OutlookStartReq {
    #[serde(default)]
    client_id: String,
}

async fn api_outlook_pkce_start(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<OutlookStartReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    let mut v = state.connectors.outlook_pkce_start(&body.client_id, state.port);
    v["success"] = Value::Bool(true);
    (StatusCode::OK, Json(v))
}

#[derive(Deserialize)]
struct OutlookCallbackQuery {
    #[serde(default)]
    code: String,
    #[serde(default)]
    state: String,
    #[serde(default)]
    error_description: String,
}

async fn api_outlook_callback(
    State(state): State<AppState>,
    Query(q): Query<OutlookCallbackQuery>,
) -> impl IntoResponse {
    if !q.error_description.is_empty() {
        let safe = q.error_description.replace(['<', '>', '&', '"', '\''], "");
        return (StatusCode::BAD_REQUEST, Html(format!("<!doctype html><html><body style=\"background:#0b0f17;color:#f87171;font-family:sans-serif;padding:24px\"><h3>Erreur Outlook</h3><p>{safe}</p></body></html>")));
    }
    match state.connectors.outlook_pkce_callback(&q.code, &q.state, state.port).await {
        Ok(res) => {
            let email = res["email"].as_str().unwrap_or("Compte Microsoft lie.").replace(['<', '>', '&', '"', '\''], "");
            (StatusCode::OK, Html(format!("<!doctype html><html><body style=\"background:#0b0f17;color:#e2e8f0;font-family:sans-serif;padding:24px\"><h3>Outlook connecte</h3><p>{email}</p><p>Vous pouvez fermer cette fenetre.</p></body></html>")))
        }
        Err(e) => {
            let safe = e.replace(['<', '>', '&', '"', '\''], "");
            (StatusCode::BAD_REQUEST, Html(format!("<!doctype html><html><body style=\"background:#0b0f17;color:#f87171;font-family:sans-serif;padding:24px\"><h3>Echec Outlook</h3><p>{safe}</p></body></html>")))
        }
    }
}

async fn api_outlook_disconnect(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.cfg_limit, "cfg") {
        return e;
    }
    let mut v = state.connectors.outlook_disconnect();
    v["success"] = Value::Bool(true);
    (StatusCode::OK, Json(v))
}

async fn api_voices(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> impl IntoResponse {
    let req_keys = extract_request_keys(&headers);
    Json(voice::list_voices(&req_keys, &state.vault))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TtsReq {
    #[serde(default)]
    text: String,
    #[serde(default)]
    voice_id: String,
}

async fn api_voice_tts(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<TtsReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.chat_limit, "tts") {
        return e;
    }
    let req_keys = extract_request_keys(&headers);
    let vid = if body.voice_id.is_empty() { "gemini:Kore" } else { body.voice_id.as_str() };
    match voice::synthesize_speech(&req_keys, &state.vault, &body.text, vid).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranscribeReq {
    #[serde(default)]
    audio_base64: String,
    #[serde(default)]
    mime_type: String,
}

async fn api_voice_transcribe(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Json(body): Json<TranscribeReq>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.chat_limit, "stt") {
        return e;
    }
    let req_keys = extract_request_keys(&headers);
    match voice::transcribe_audio(&req_keys, &state.vault, &body.audio_base64, &body.mime_type).await {
        Ok(v) => (StatusCode::OK, Json(v)),
        Err(e) => (StatusCode::BAD_REQUEST, Json(json!({ "success": false, "error": e }))),
    }
}

#[derive(Deserialize)]
struct LocalProbeQuery {
    #[serde(default)]
    url: String,
}

async fn api_local_probe(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
    Query(q): Query<LocalProbeQuery>,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    let clean_url = q.url.trim();
    if !clean_url.is_empty() {
        let mut prefs = HashMap::new();
        prefs.insert("localLlmUrl".into(), clean_url.to_string());
        state.vault.update(&HashMap::new(), &prefs);
    }
    let st = state.llm.probe_local().await;
    (StatusCode::OK, Json(json!({ "success": true, "localStatus": st })))
}

async fn api_diag_pc(
    State(state): State<AppState>,
    ConnectInfo(addr): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> impl IntoResponse {
    if let Err(e) = auth_and_limit(&state, addr, &headers, &state.read_limit, "read") {
        return e;
    }
    (StatusCode::OK, Json(json!({ "success": true, "report": state.connectors.pc_diagnostic() })))
}

#[tokio::main]
async fn main() {
    let _ = dotenvy::dotenv();
    tracing_subscriber::fmt()
        .with_env_filter(EnvFilter::from_default_env().add_directive("info".parse().unwrap()))
        .init();

    let port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(3020);
    let host = std::env::var("HOST").unwrap_or_else(|_| "127.0.0.1".into());
    let base_dir = {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
        if cwd.join("public").is_dir() {
            cwd
        } else {
            std::env::current_exe()
                .ok()
                .and_then(|exe| {
                    exe.ancestors()
                        .find(|a| a.join("public").is_dir())
                        .map(PathBuf::from)
                })
                .unwrap_or(cwd)
        }
    };
    let data_dir = base_dir.join(std::env::var("DATA_DIR").unwrap_or_else(|_| "data".into()));
    let memory_dir = base_dir.join(std::env::var("MEMORY_DIR").unwrap_or_else(|_| "memory".into()));
    let workspace_dir = base_dir.join("workspace");
    let public_dir = base_dir.join("public");

    let vault = Arc::new(KeyVault::load(data_dir.clone()));
    let audit = Arc::new(AuditLog::new(&data_dir));
    let memory = Arc::new(MemoryManager::new(memory_dir));
    let sessions = Arc::new(SessionStore::load(&data_dir));
    let llm = Arc::new(LlmRouter::new(vault.clone()));
    let mcp = Arc::new(McpRegistry::new());
    let connectors = Arc::new(Connectors::new(vault.clone(), workspace_dir));
    let agent = Arc::new(AgentEngine {
        llm: llm.clone(),
        memory: memory.clone(),
        mcp: mcp.clone(),
        connectors: connectors.clone(),
    });
    let (sse_tx, _) = broadcast::channel(32);

    let state = AppState {
        port,
        vault,
        audit,
        memory,
        sessions,
        llm,
        mcp,
        connectors,
        agent,
        read_limit: Arc::new(RateLimiter::new(60, 120)),
        chat_limit: Arc::new(RateLimiter::new(60, 30)),
        cfg_limit: Arc::new(RateLimiter::new(60, 20)),
        sse_tx,
        pending_confirm: Arc::new(Mutex::new(HashMap::new())),
    };

    let cors = CorsLayer::new()
        .allow_origin(tower_http::cors::AllowOrigin::predicate(|origin, _| {
            origin.to_str().map(is_allowed_cors_origin).unwrap_or(false)
        }))
        .allow_methods([Method::GET, Method::POST, Method::PUT, Method::PATCH, Method::DELETE, Method::OPTIONS])
        .allow_headers(tower_http::cors::Any);

    let app = Router::new()
        .route("/api/health", get(api_health))
        .route("/api/app/version", get(api_app_version))
        .route("/api/audit", get(api_audit))
        .route("/api/events", get(api_events))
        .route("/api/settings", get(api_get_settings).post(api_post_settings))
        .route("/api/provider", post(api_set_provider))
        .route("/api/memory/{file}", get(api_get_memory).put(api_put_memory))
        .route("/api/sessions", get(api_list_sessions).post(api_create_session))
        .route("/api/sessions/{id}", delete(api_delete_session))
        .route("/api/chat", post(api_chat).layer(DefaultBodyLimit::max(14 * 1024 * 1024)))
        .route("/mcp", post(api_mcp_rpc))
        .route("/api/mcp/servers", get(api_mcp_list).post(api_mcp_register))
        .route("/api/mcp/servers/{id}/connect", post(api_mcp_connect))
        .route("/api/mcp/servers/{id}", delete(api_mcp_delete))
        .route("/api/connectors/claude-code/status", get(api_claude_status))
        .route("/api/connectors/claude-code/connect", post(api_claude_connect))
        .route("/api/connectors/claude-code/disconnect", post(api_claude_disconnect))
        .route("/api/connectors/outlook/status", get(api_outlook_status))
        .route("/api/connectors/outlook/pkce-start", post(api_outlook_pkce_start))
        .route("/api/connectors/outlook/callback", get(api_outlook_callback))
        .route("/api/connectors/outlook/disconnect", post(api_outlook_disconnect))
        .route("/api/voice/voices", get(api_voices))
        .route("/api/voice/tts", post(api_voice_tts))
        .route("/api/voice/transcribe", post(api_voice_transcribe).layer(DefaultBodyLimit::max(14 * 1024 * 1024)))
        .route("/api/local/probe", get(api_local_probe))
        .route("/api/diagnostics/pc", get(api_diag_pc))
        .fallback_service(ServeDir::new(public_dir))
        .layer(DefaultBodyLimit::max(1024 * 1024))
        .layer(cors)
        .layer(middleware::from_fn(security_headers))
        .with_state(state);

    let bind_addr: SocketAddr = format!("{host}:{port}")
        .parse()
        .expect("HOST:PORT invalide");
    tracing::info!("Tranche AI Rust Natif demarre sur http://{bind_addr}");

    let listener = tokio::net::TcpListener::bind(bind_addr)
        .await
        .expect("Impossible d ouvrir le port TCP");
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await
    .expect("Erreur serveur Axum");
}
