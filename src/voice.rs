use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use once_cell::sync::Lazy;
use regex::Regex;
use reqwest::Client;
use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use crate::llm::RequestKeys;
use crate::security::strip_invisible_unicode;
use crate::vault::KeyVault;

static AZURE_REGION_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"^[a-z0-9]{2,32}$").unwrap());
static AI_WORD_RE: Lazy<Regex> = Lazy::new(|| Regex::new(r"\bAI\b").unwrap());
static TTS_HTTP: Lazy<Client> = Lazy::new(|| {
    Client::builder()
        .timeout(Duration::from_secs(22))
        .build()
        .expect("tts http client")
});
static SKIP_INTERACTIONS_TTS: AtomicBool = AtomicBool::new(false);

struct VoiceDef {
    id: &'static str,
    gemini_voice: &'static str,
    label: &'static str,
    lang: &'static str,
    provider: &'static str,
}

const VOICE_CATALOG: &[VoiceDef] = &[
    VoiceDef { id: "gemini:Kore", gemini_voice: "Kore", label: "Kore (Gemini - Naturelle et douce)", lang: "fr-FR", provider: "gemini" },
    VoiceDef { id: "gemini:Puck", gemini_voice: "Puck", label: "Puck (Gemini - Dynamique)", lang: "fr-FR", provider: "gemini" },
    VoiceDef { id: "gemini:Aoede", gemini_voice: "Aoede", label: "Aoede (Gemini - Chaleureuse)", lang: "fr-FR", provider: "gemini" },
    VoiceDef { id: "gemini:Zephyr", gemini_voice: "Zephyr", label: "Zephyr (Gemini - Fluide)", lang: "fr-FR", provider: "gemini" },
    VoiceDef { id: "gemini:Charon", gemini_voice: "Charon", label: "Charon (Gemini - Grave et pose)", lang: "fr-FR", provider: "gemini" },
    VoiceDef { id: "gemini:Leda", gemini_voice: "Leda", label: "Leda (Gemini - Calme et claire)", lang: "fr-FR", provider: "gemini" },
    VoiceDef { id: "gemini:Fenrir", gemini_voice: "Fenrir", label: "Fenrir (Gemini - Expressif)", lang: "fr-FR", provider: "gemini" },
    VoiceDef { id: "en-US-AvaMultilingualNeural", gemini_voice: "", label: "Ava (Azure - Multilingue)", lang: "fr-FR", provider: "azure" },
    VoiceDef { id: "browser-default", gemini_voice: "", label: "Voix systeme locale (Gratuite)", lang: "fr-FR", provider: "browser" },
];

fn effective_gemini_key(req: &RequestKeys, vault: &KeyVault) -> String {
    if !req.gemini_key.trim().is_empty() {
        return req.gemini_key.trim().to_string();
    }
    let v = vault.get_secret("geminiKey");
    if !v.is_empty() {
        return v;
    }
    std::env::var("GEMINI_API_KEY").unwrap_or_default().trim().to_string()
}

fn effective_azure_key(req: &RequestKeys, vault: &KeyVault) -> String {
    if !req.azure_speech_key.trim().is_empty() {
        return req.azure_speech_key.trim().to_string();
    }
    let v = vault.get_secret("azureSpeechKey");
    if !v.is_empty() {
        return v;
    }
    std::env::var("AZURE_SPEECH_KEY").unwrap_or_default().trim().to_string()
}

fn effective_azure_region(req: &RequestKeys, vault: &KeyVault) -> Result<String, String> {
    let raw = if !req.azure_speech_region.trim().is_empty() {
        req.azure_speech_region.trim().to_string()
    } else {
        let p = vault.get_pref("azureSpeechRegion");
        if !p.is_empty() {
            p
        } else {
            std::env::var("AZURE_SPEECH_REGION").unwrap_or_else(|_| "francecentral".into())
        }
    };
    let clean = raw.trim().to_ascii_lowercase();
    if !AZURE_REGION_RE.is_match(&clean) {
        return Err("Region Azure Speech invalide.".into());
    }
    Ok(clean)
}

pub fn list_voices(req: &RequestKeys, vault: &KeyVault) -> Value {
    let gemini_ready = !effective_gemini_key(req, vault).is_empty();
    let azure_ready = !effective_azure_key(req, vault).is_empty();
    let voices: Vec<Value> = VOICE_CATALOG
        .iter()
        .map(|v| {
            let available = match v.provider {
                "browser" => true,
                "gemini" => gemini_ready,
                "azure" => azure_ready,
                _ => false,
            };
            json!({
                "id": v.id,
                "label": v.label,
                "lang": v.lang,
                "provider": v.provider,
                "available": available
            })
        })
        .collect();
    json!({
        "success": true,
        "geminiConfigured": gemini_ready,
        "azureConfigured": azure_ready,
        "voices": voices
    })
}

fn escape_xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn trim_pcm16_silence(pcm: &[u8]) -> &[u8] {
    let sample_count = pcm.len() / 2;
    if sample_count < 4800 {
        return pcm;
    }
    let threshold: i32 = 240;
    let mut first = 0usize;
    let mut last = sample_count.saturating_sub(1);
    while first < sample_count {
        let s = i16::from_le_bytes([pcm[first * 2], pcm[first * 2 + 1]]) as i32;
        if s.abs() > threshold {
            break;
        }
        first += 1;
    }
    while last > first {
        let s = i16::from_le_bytes([pcm[last * 2], pcm[last * 2 + 1]]) as i32;
        if s.abs() > threshold {
            break;
        }
        last -= 1;
    }
    if first >= last {
        return pcm;
    }
    // Garde 120 ms de marge naturelle (2880 echantillons a 24 kHz) sans toucher aux pauses internes
    let start = first.saturating_sub(1440);
    let end = (last + 2880).min(sample_count);
    &pcm[start * 2..end * 2]
}

fn pcm24k_to_wav_b64(pcm_b64: &str) -> Option<String> {
    let raw_pcm = B64.decode(pcm_b64).ok()?;
    let pcm = trim_pcm16_silence(&raw_pcm);
    let pcm_len = pcm.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + pcm_len).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes());
    wav.extend_from_slice(&24000u32.to_le_bytes());
    wav.extend_from_slice(&48000u32.to_le_bytes());
    wav.extend_from_slice(&2u16.to_le_bytes());
    wav.extend_from_slice(&16u16.to_le_bytes());
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&pcm_len.to_le_bytes());
    wav.extend_from_slice(pcm);
    Some(B64.encode(wav))
}

fn extract_interactions_audio(data: &Value) -> Option<String> {
    if let Some(d) = data["output_audio"]["data"].as_str() {
        return Some(d.to_string());
    }
    if let Some(steps) = data["steps"].as_array() {
        for step in steps.iter().rev() {
            if step["type"].as_str() != Some("model_output") {
                continue;
            }
            if let Some(items) = step["content"].as_array() {
                for item in items.iter().rev() {
                    if item["type"].as_str() == Some("audio") {
                        if let Some(d) = item["data"].as_str() {
                            return Some(d.to_string());
                        }
                    }
                }
            }
        }
    }
    if let Some(outputs) = data["outputs"].as_array() {
        for item in outputs.iter().rev() {
            if item["type"].as_str() == Some("audio") {
                if let Some(d) = item["data"].as_str() {
                    return Some(d.to_string());
                }
            }
        }
    }
    None
}

pub async fn synthesize_speech(
    req: &RequestKeys,
    vault: &KeyVault,
    text: &str,
    voice_id: &str,
) -> Result<Value, String> {
    let voice = VOICE_CATALOG
        .iter()
        .find(|v| v.id == voice_id && v.provider != "browser")
        .ok_or_else(|| "Voix TTS non autorisee.".to_string())?;

    let clean_raw: String = strip_invisible_unicode(text)
        .trim()
        .chars()
        .take(1500)
        .collect();
    if clean_raw.is_empty() {
        return Err("Texte TTS vide.".into());
    }

    let http = &*TTS_HTTP;

    if voice.provider == "gemini" {
        let api_key = effective_gemini_key(req, vault);
        if api_key.is_empty() {
            return Err("Cle GEMINI_API_KEY manquante pour Gemini TTS.".into());
        }
        let clean_text = AI_WORD_RE.replace_all(&clean_raw, "A.I.").into_owned();

        // 1. Essai Interactions API (gemini-3.8-flash-tts) seulement si pas marque 404
        if !SKIP_INTERACTIONS_TTS.load(Ordering::Relaxed) {
            let tts_model = std::env::var("GEMINI_TTS_MODEL")
                .unwrap_or_else(|_| "gemini-3.8-flash-tts".into());
            let inter_body = json!({
                "model": tts_model,
                "input": [{
                    "type": "user_input",
                    "content": [{
                        "type": "text",
                        "text": clean_text,
                        "annotations": [{
                            "type": "speech_metadata",
                            "style": "warm, natural, clear French personal assistant, natural cadence with brief respectful pauses at commas and periods"
                        }]
                    }]
                }],
                "response_format": { "type": "audio" },
                "generation_config": {
                    "speech_config": [{ "voice": voice.gemini_voice }]
                }
            });
            if let Ok(resp) = http
                .post("https://generativelanguage.googleapis.com/v1beta/interactions")
                .header("x-goog-api-key", &api_key)
                .json(&inter_body)
                .send()
                .await
            {
                if resp.status().is_success() {
                    if let Ok(data) = resp.json::<Value>().await {
                        if let Some(audio_b64) = extract_interactions_audio(&data) {
                            return Ok(json!({
                                "success": true,
                                "audioBase64": audio_b64,
                                "mimeType": "audio/wav",
                                "voiceId": voice.id,
                                "provider": "gemini"
                            }));
                        }
                    }
                } else if resp.status().as_u16() == 404 || resp.status().as_u16() == 400 {
                    SKIP_INTERACTIONS_TTS.store(true, Ordering::Relaxed);
                }
            }
        }

        // 2. Repli generateContent TTS (gemini-2.5-flash-preview-tts)
        let gen_body = json!({
            "contents": [{ "parts": [{ "text": clean_text }] }],
            "generationConfig": {
                "responseModalities": ["AUDIO"],
                "speechConfig": {
                    "voiceConfig": {
                        "prebuiltVoiceConfig": { "voiceName": voice.gemini_voice }
                    }
                }
            }
        });
        let resp = http
            .post("https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash-preview-tts:generateContent")
            .header("x-goog-api-key", &api_key)
            .json(&gen_body)
            .send()
            .await
            .map_err(|e| format!("Erreur Gemini TTS : {e}"))?;
        let status = resp.status();
        let data: Value = resp.json().await.unwrap_or(Value::Null);
        if !status.is_success() {
            return Err(format!("Erreur Gemini TTS HTTP {}.", status.as_u16()));
        }
        let inline = &data["candidates"][0]["content"]["parts"][0]["inlineData"];
        let raw_b64 = inline["data"]
            .as_str()
            .ok_or_else(|| "Audio Gemini TTS introuvable.".to_string())?;
        let mime = inline["mimeType"].as_str().unwrap_or("audio/wav");
        let (final_b64, final_mime) = if mime.contains("L16") || mime.contains("pcm") {
            (pcm24k_to_wav_b64(raw_b64).unwrap_or_else(|| raw_b64.to_string()), "audio/wav")
        } else {
            (raw_b64.to_string(), mime)
        };
        return Ok(json!({
            "success": true,
            "audioBase64": final_b64,
            "mimeType": final_mime,
            "voiceId": voice.id,
            "provider": "gemini"
        }));
    }

    // Azure Speech Neural Voices
    let key = effective_azure_key(req, vault);
    if key.is_empty() {
        return Err("Cle AZURE_SPEECH_KEY manquante.".into());
    }
    let region = effective_azure_region(req, vault)?;
    let escaped = escape_xml(&clean_raw);
    let ssml_body = AI_WORD_RE
        .replace_all(&escaped, "<lang xml:lang=\"en-US\">A.I.</lang>")
        .into_owned();
    let ssml = format!(
        "<speak version=\"1.0\" xmlns=\"http://www.w3.org/2001/10/synthesis\" xml:lang=\"{}\"><voice name=\"{}\">{}</voice></speak>",
        voice.lang, voice.id, ssml_body
    );
    let url = format!("https://{region}.tts.speech.microsoft.com/cognitiveservices/v1");
    let resp = http
        .post(&url)
        .header("Ocp-Apim-Subscription-Key", key)
        .header("Content-Type", "application/ssml+xml")
        .header("X-Microsoft-OutputFormat", "audio-24khz-48kbitrate-mono-mp3")
        .header("User-Agent", "TrancheAI-Rust/1.2.7")
        .body(ssml)
        .send()
        .await
        .map_err(|e| format!("Erreur Azure Speech : {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Erreur Azure Speech TTS HTTP {}.", resp.status().as_u16()));
    }
    let bytes = resp.bytes().await.map_err(|e| e.to_string())?;
    Ok(json!({
        "success": true,
        "audioBase64": B64.encode(&bytes),
        "mimeType": "audio/mpeg",
        "voiceId": voice.id,
        "provider": "azure"
    }))
}

pub async fn transcribe_audio(
    req: &RequestKeys,
    vault: &KeyVault,
    audio_base64: &str,
    mime_type: &str,
) -> Result<Value, String> {
    let clean_b64 = audio_base64.trim();
    if clean_b64.is_empty() {
        return Err("Audio vide.".into());
    }
    let mime = if mime_type.trim().is_empty() { "audio/wav" } else { mime_type.trim() };
    let api_key = effective_gemini_key(req, vault);
    if api_key.is_empty() {
        return Err("Cle GEMINI_API_KEY requise pour la transcription vocale.".into());
    }
    let model = std::env::var("GEMINI_MODEL").unwrap_or_else(|_| "gemini-3.5-flash-lite".into());
    let url = format!(
        "https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent"
    );
    let body = json!({
        "contents": [{
            "role": "user",
            "parts": [
                { "text": "Transcris exactement ce qui est dit dans cet audio en francais. Reponds uniquement par le texte transcrit, sans commentaire." },
                { "inlineData": { "mimeType": mime, "data": clean_b64 } }
            ]
        }],
        "generationConfig": { "temperature": 0.0, "maxOutputTokens": 400 }
    });
    let http = Client::builder()
        .timeout(Duration::from_secs(25))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = http
        .post(&url)
        .header("x-goog-api-key", &api_key)
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Erreur transcription Gemini : {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Transcription HTTP {}.", resp.status().as_u16()));
    }
    let data: Value = resp.json().await.unwrap_or(Value::Null);
    let text = data["candidates"][0]["content"]["parts"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|p| p["text"].as_str())
                .collect::<Vec<_>>()
                .join("")
        })
        .unwrap_or_default()
        .trim()
        .to_string();
    Ok(json!({ "success": true, "text": text, "provider": "gemini-stt" }))
}
