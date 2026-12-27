# Tranche AI — Version PC Windows (Natif Rust)

Tranche AI est un assistant IA personnel persistant, vocal et compatible MCP pour **PC Windows**, motorisé par un backend **natif Rust** léger et autonome (~5 Mo, sans Node.js).

> Vous cherchez l'application mobile ? Téléchargez l'APK Android sur **[Tranche-X1/tranche-ai-android](https://github.com/Tranche-X1/tranche-ai-android)**.

## Démarrage rapide (Sans rien installer)

1. Téléchargez `Tranche-AI-PC-Rust-v1.2.7.zip` dans **[Releases](https://github.com/Tranche-X1/tranche-ai-pc/releases/latest)**.
2. Extrayez l'archive dans le dossier de votre choix.
3. Double-cliquez sur **`start-tranche-rust.bat`** (interface web sur `http://127.0.0.1:3020`) ou **`start-tranche-overlay-rust.bat`** (barre vocale flottante transparente), sans aucune fenêtre console.
4. Ouvrez **Paramètres** pour enregistrer vos clés API dans le coffre local chiffré AES-256-GCM ou cliquer sur **Détecter IA locale** (LM Studio / Ollama).
5. Pour arrêter le serveur : double-cliquez sur **`stop-tranche-rust.bat`**.

## Fonctionnalités principales

### Moteurs IA hybrides (Cloud + Local)
- **Cloud multi-fournisseurs** : **Gemini** (avec auto-découverte des nouveaux modèles Flash en cas de 404), **Anthropic (Claude Sonnet / Haiku)**, **Groq** (auto-découverte modèle actif), **DeepSeek** et **OpenAI**.
- **Claude Code CLI (`claude -p`)** : exécute Claude Code en mode headless directement depuis Tranche AI PC.
- **IA Locale hors ligne** : compatible **LM Studio** et **Ollama**.
- **Analyse multimodale** : photos, PDF et documents texte via Gemini ou Anthropic.

### Voix et Compagnon
- **Voix Multi-TTS** : 7 voix **Gemini TTS**, voix neuronale **Azure Speech** et voix système locale.
- **Activation vocale « Hey Tranche »** : veille continue et dictée fluide.

### Plugins et Serveurs MCP
- **Claude Code MCP (`claude mcp serve`)** : connexion en un clic dans **Paramètres > Plugins**.
- **Microsoft Outlook** : lecture, résumé et envoi d'e-mails, agenda (OAuth PKCE).
- **Notion** : recherche et lecture de pages.
- **Serveurs MCP HTTPS externes** : protection anti-SSRF, anti-tool-poisoning et anti-rug-pull SHA-256.
- **Serveur MCP exposé** : endpoint `/mcp` JSON-RPC 2.0 protégé par authentification Gateway.

### Sécurité
- Coffre local chiffré **AES-256-GCM** (`data/vault.enc.json`, jamais versionné).
- Serveur Axum durci : CSP strict, `Cache-Control: no-store`, anti-CSRF `Sec-Fetch-Site`, rate-limiting par IP, comparaison temps constant (`subtle`) sur `TRANCHE_API_TOKEN` et journal d'audit.
- Confirmation humaine obligatoire avant toute action sensible.

## Compiler depuis les sources (Développeurs)

```bash
git clone https://github.com/Tranche-X1/tranche-ai-pc.git
cd tranche-ai-pc
cargo build --release
```

Le binaire compilé se trouve dans `target/release/tranche-ai-rust.exe`.

## Documentation et Licence

- Guide complet (API, IA locale, MCP, Android) : **[GUIDE_UTILISATION_TRANCHE_AI.md](./GUIDE_UTILISATION_TRANCHE_AI.md)**
- Politique de sécurité : **[SECURITY.md](./SECURITY.md)**
- Licence : **Apache License 2.0** — voir **[LICENSE](./LICENSE)**.
