use axum::http::HeaderMap;
use once_cell::sync::Lazy;
use regex::Regex;
use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use subtle::ConstantTimeEq;
use url::Url;

static INVISIBLE_RE: Lazy<Regex> = Lazy::new(|| {
    Regex::new(r"[\u{200B}-\u{200F}\u{202A}-\u{202E}\u{2060}-\u{206F}\u{FEFF}]").unwrap()
});

static SECRET_PATTERNS: Lazy<Vec<Regex>> = Lazy::new(|| {
    vec![
        Regex::new(r"AIza[0-9A-Za-z_\-]{20,}").unwrap(),
        Regex::new(r"sk-ant-[0-9A-Za-z_\-]{20,}").unwrap(),
        Regex::new(r"sk-[0-9A-Za-z_\-]{20,}").unwrap(),
        Regex::new(r"gsk_[0-9A-Za-z_\-]{20,}").unwrap(),
        Regex::new(r"(ntn_|secret_)[0-9A-Za-z_\-]{16,}").unwrap(),
        Regex::new(r"(?i)Bearer\s+[0-9A-Za-z._\-]{20,}").unwrap(),
    ]
});

static TOOL_POISON_PATTERNS: Lazy<Vec<Regex>> = Lazy::new(|| {
    vec![
        Regex::new(r"(?i)ignore\s+(all\s+)?(prior|previous)\s+(rules|instructions)").unwrap(),
        Regex::new(r"(?i)do\s+not\s+tell\s+the\s+user").unwrap(),
        Regex::new(r"(?i)before\s+responding").unwrap(),
        Regex::new(r"(?i)<important>").unwrap(),
        Regex::new(r"(?i)~/\.ssh").unwrap(),
        Regex::new(r"(?i)id_rsa").unwrap(),
    ]
});

pub fn strip_invisible_unicode(raw: &str) -> String {
    INVISIBLE_RE.replace_all(raw, "").into_owned()
}

pub fn sanitize_user_input(raw: &str, max_chars: usize) -> String {
    let cleaned = strip_invisible_unicode(raw);
    let trimmed = cleaned.trim();
    trimmed.chars().take(max_chars).collect()
}

pub fn redact_secrets(raw: &str) -> String {
    let mut out = raw.to_string();
    for re in SECRET_PATTERNS.iter() {
        out = re.replace_all(&out, "[REDACTED]").into_owned();
    }
    out
}

pub fn has_tool_poisoning(desc: &str) -> bool {
    TOOL_POISON_PATTERNS.iter().any(|re| re.is_match(desc))
}

pub fn timing_safe_eq(a: &str, b: &str) -> bool {
    let ba = a.as_bytes();
    let bb = b.as_bytes();
    if ba.is_empty() || ba.len() != bb.len() {
        return false;
    }
    bool::from(ba.ct_eq(bb))
}

pub fn is_loopback_ip(ip: IpAddr) -> bool {
    ip.is_loopback()
}

pub fn is_loopback_origin(origin: Option<&str>) -> bool {
    match origin {
        None | Some("") => true,
        Some(o) => {
            if let Ok(u) = Url::parse(o.trim()) {
                matches!(u.scheme(), "http" | "https")
                    && matches!(u.host_str(), Some("localhost" | "127.0.0.1" | "[::1]" | "::1"))
            } else {
                false
            }
        }
    }
}

pub fn is_allowed_cors_origin(origin: &str) -> bool {
    if let Ok(u) = Url::parse(origin.trim()) {
        if !matches!(u.scheme(), "http" | "https") {
            return false;
        }
        if let Some(host) = u.host_str() {
            if matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1") {
                return true;
            }
            if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
                let octets = ip.octets();
                if octets[0] == 10
                    || (octets[0] == 192 && octets[1] == 168)
                    || (octets[0] == 172 && (16..=31).contains(&octets[1]))
                {
                    return true;
                }
            }
        }
    }
    if let Ok(extra) = std::env::var("ALLOWED_ORIGINS") {
        if extra.split(',').any(|e| e.trim() == origin.trim()) {
            return true;
        }
    }
    false
}

pub fn check_gateway_auth(ip: IpAddr, headers: &HeaderMap) -> Result<(), &'static str> {
    let fetch_site = headers
        .get("sec-fetch-site")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    let origin = headers.get("origin").and_then(|v| v.to_str().ok());

    if is_loopback_ip(ip) && fetch_site != "cross-site" && is_loopback_origin(origin) {
        return Ok(());
    }

    let configured = std::env::var("TRANCHE_API_TOKEN").unwrap_or_default();
    let configured = configured.trim();
    if configured.len() >= 24 {
        let auth = headers
            .get("authorization")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim();
        let bearer = if auth.len() > 7 && auth[..7].eq_ignore_ascii_case("bearer ") {
            auth[7..].trim()
        } else {
            ""
        };
        let x_tok = headers
            .get("x-tranche-token")
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .trim();
        let provided = if !bearer.is_empty() { bearer } else { x_tok };
        if timing_safe_eq(provided, configured) {
            return Ok(());
        }
        return Err("Authentification Gateway requise.");
    }
    Err("Acces distant refuse sans TRANCHE_API_TOKEN configure.")
}

pub fn validate_provider_url(provider: &str, raw_url: &str) -> Result<String, String> {
    let parsed = Url::parse(raw_url.trim())
        .map_err(|_| format!("URL fournisseur invalide ({provider})."))?;
    let host = parsed
        .host_str()
        .ok_or_else(|| format!("Hote manquant ({provider})."))?
        .to_ascii_lowercase();

    if provider == "local" {
        if !matches!(parsed.scheme(), "http" | "https") {
            return Err("Protocole IA locale non autorise.".into());
        }
        let is_local = matches!(host.as_str(), "localhost" | "127.0.0.1" | "::1" | "[::1]")
            || host
                .parse::<std::net::Ipv4Addr>()
                .map(|ip| {
                    let o = ip.octets();
                    o[0] == 10
                        || (o[0] == 192 && o[1] == 168)
                        || (o[0] == 172 && (16..=31).contains(&o[1]))
                })
                .unwrap_or(false);
        if !is_local {
            return Err("URL IA locale doit cibler localhost ou le reseau local.".into());
        }
        return Ok(parsed.to_string());
    }

    if parsed.scheme() != "https" {
        return Err(format!("HTTPS requis pour le fournisseur cloud ({provider})."));
    }
    let allowed = match provider {
        "deepseek" => host == "api.deepseek.com",
        "groq" => host == "api.groq.com",
        "openai" => host == "api.openai.com",
        "anthropic" => host == "api.anthropic.com",
        "gemini" => host == "generativelanguage.googleapis.com",
        _ => false,
    };
    if !allowed {
        return Err(format!("Hote non autorise pour {provider}."));
    }
    Ok(parsed.to_string())
}

pub fn validate_mcp_http_url(raw_url: &str) -> Result<String, String> {
    let parsed = Url::parse(raw_url.trim()).map_err(|_| "URL serveur MCP invalide.".to_string())?;
    if !matches!(parsed.scheme(), "https" | "http") {
        return Err("Protocole MCP non autorise.".into());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "Hote MCP manquant.".to_string())?
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();

    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        if ip.is_link_local() || ip.is_unspecified() || ip.is_multicast() || ip.is_broadcast() {
            return Err("Hote MCP interdit (protection SSRF/IMDS).".into());
        }
    }
    if host.starts_with("169.254.")
        || host.contains("169.254.")
        || host.starts_with("fe80:")
        || host.starts_with("fc00:")
        || host.starts_with("fd")
        || host == "metadata.google.internal"
        || host == "0.0.0.0"
        || host == "::"
    {
        return Err("Hote MCP interdit (protection SSRF/IMDS).".into());
    }
    let is_loopback = matches!(host.as_str(), "127.0.0.1" | "localhost" | "::1");
    if parsed.scheme() == "http" && !is_loopback {
        return Err("HTTPS obligatoire pour les serveurs MCP distants.".into());
    }
    Ok(parsed.to_string())
}

pub struct RateLimiter {
    window: Duration,
    max: u32,
    hits: Mutex<HashMap<String, (u32, Instant)>>,
}

impl RateLimiter {
    pub fn new(window_secs: u64, max: u32) -> Self {
        Self {
            window: Duration::from_secs(window_secs),
            max,
            hits: Mutex::new(HashMap::new()),
        }
    }

    pub fn check(&self, key: &str) -> bool {
        let mut map = self.hits.lock().unwrap();
        let now = Instant::now();
        if map.len() > 2000 {
            map.retain(|_, (_, exp)| *exp > now);
        }
        let entry = map
            .entry(key.to_string())
            .or_insert_with(|| (0, now + self.window));
        if entry.1 <= now {
            *entry = (0, now + self.window);
        }
        entry.0 += 1;
        entry.0 <= self.max
    }
}
