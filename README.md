# Tranche AI — Version PC Windows

Tranche AI est un assistant IA personnel persistant, vocal et compatible MCP pour **PC Windows**.

> Vous cherchez l'application mobile ? Téléchargez l'APK Android sur le dépôt dédié : **[Tranche-X1/tranche-ai-android](https://github.com/Tranche-X1/tranche-ai-android)**.

## Fonctionnalités principales

### Moteurs IA hybrides (Cloud + Local)
- **Cloud multi-fournisseurs** : **Gemini**, **Anthropic (Claude Sonnet / Haiku)**, **DeepSeek**, **Groq** et **OpenAI**, avec bascule automatique selon la complexité et les quotas.
- **Claude Code CLI (`claude -p`)** : exécute Claude Code en mode headless directement depuis Tranche AI PC.
- **IA Locale hors ligne** : compatible **LM Studio** et **Ollama** avec délestage automatique selon la VRAM GPU disponible.
- **Analyse multimodale** : photos, PDF et documents texte via Gemini ou Anthropic.

### Voix, Compagnon et Contrôle PC
- **Activation vocale « Hey Tranche »** : barre vocale flottante (`start-tranche-overlay.bat`) et dictée rapide.
- **Voice ID local** : authentification biométrique vocale locale (WeSpeaker ONNX) pour n'obéir qu'à votre voix.
- **Synthèse vocale** : Azure Neural Voices et voix système.
- **Mode Pilot Windows** : inspection et pilotage sécurisé des fenêtres avec kill-switch souris / Échap et confirmation humaine.

### Plugins et Serveurs MCP
- **Claude Code MCP (`claude mcp serve`)** : connexion en un clic dans **Paramètres > Plugins** pour utiliser les outils de Claude Code dans Tranche AI.
- **Microsoft Outlook** : lecture, résumé et envoi d'e-mails, gestion de l'agenda (OAuth PKCE / Device Code).
- **Notion** : recherche, lecture et création de pages.
- **Serveurs MCP externes** : ajout de serveurs MCP HTTPS personnalisés avec protection anti-SSRF, anti-tool-poisoning et anti-rug-pull.
- **Serveur MCP exposé** : Tranche AI peut être interrogé en MCP via `/mcp` ou `npm run mcp:serve`.

### Sécurité
- Clés API stockées localement dans un coffre chiffré **AES-256-GCM** (`data/vault.enc.json`, jamais versionné).
- Gateway Express 5 durci : CSP, CORS, rate-limiting, authentification distante `TRANCHE_API_TOKEN` et journal d'audit.
- Confirmation humaine explicite obligatoire avant toute action sensible.

## Démarrage rapide (Windows)

1. Clonez le dépôt :
   ```bash
   git clone https://github.com/Tranche-X1/tranche-ai-pc.git
   cd tranche-ai-pc
   ```
2. Copiez `.env.example` en `.env` (optionnel, les clés peuvent aussi être saisies dans l'interface).
3. Installez les dépendances :
   ```bash
   npm install
   ```
4. Vérifiez la syntaxe :
   ```bash
   npm run check
   ```
5. Démarrez Tranche AI :
   - Interface complète : `npm start` ou `start-tranche.bat` (`http://127.0.0.1:3020`)
   - Barre vocale flottante : `start-tranche-overlay.bat`

## Documentation complète

Consultez le guide détaillé pour créer toutes vos clés API, configurer l'IA locale et connecter les MCP :
**[GUIDE_UTILISATION_TRANCHE_AI.md](./GUIDE_UTILISATION_TRANCHE_AI.md)**

## Architecture

- `src/core/` : noyau agentique, coffre AES-256-GCM, contexte BYOK et routeur LLM hybride.
- `src/gateway/` : serveur Express 5 sécurisé et journal d'audit.
- `src/connectors/` : connecteurs Outlook et Claude Code CLI/MCP.
- `src/mcp/` : client MCP, serveur MCP, registre et couche de sécurité MCP.
- `src/skills/` : DeepSeek, Notion, Parakeet ASR, Voice TTS, Voice ID, Pilot Windows et recherche web.
- `src/majordome/` : e-mails, agenda et assistant shopping.
- `public/` : interface web et pont mobile Capacitor.
- `memory/` : mémoire transparente éditable (`SOUL.md`, `MEMORY.md`, `SKILLS.md`).
