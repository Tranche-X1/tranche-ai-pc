# Guide complet d'utilisation de Tranche AI (PC et Android)

Ce document regroupe toutes les procédures pour démarrer Tranche AI, créer vos clés API, utiliser l'IA locale hors ligne et connecter les serveurs MCP sur Windows et Android.

---

## 1. Démarrage rapide

### Sur Windows (PC)
- **Lancer l'interface complète** : exécutez `start-tranche.bat` (serveur local sur `http://127.0.0.1:3020`).
- **Lancer la barre vocale flottante** : exécutez `start-tranche-overlay.bat`.
- **Redémarrer ou arrêter** : utilisez `restart-tranche.bat` ou `stop-tranche.bat`.
- **Accéder aux paramètres** : cliquez sur l'icône engrenage en haut à droite.
- **Note Docker** : les fichiers `Dockerfile` et `docker-compose.yml` du dépôt ne sont **pas utilisés sur Windows** en usage normal. Ils sont optionnels et servent uniquement à déployer le serveur web sur Linux, macOS, un NAS ou Docker Desktop (sans les fonctions natives Windows comme Pilot Windows, la barre vocale ou Claude Code CLI).

### Sur Android (APK autonome)
- **Installation** : installez la dernière release `Tranche-AI-vX.Y.Z.apk` depuis GitHub (`Tranche-X1/tranche-ai-android`).
- **Mises à jour intégrées** : ouvrez **Paramètres > Mises à jour (Android)** puis cliquez sur **Vérifier les mises à jour** et **Télécharger l'APK**. Vous n'avez pas besoin de vider le cache à chaque mise à jour.
- **Permissions** : autorisez le microphone pour la dictée et le réveil vocal, ainsi que les notifications dans **Paramètres > Notifications**.
- **Réveil vocal** : activez **Veille vocale** puis prononcez `Hey Tranche` ou `Ok Tranche`.
- **Pièces jointes** : utilisez le bouton `+` pour envoyer des photos, PDF ou documents texte.

---

## 2. Créer et configurer les clés API

Toutes les clés saisies sur PC sont chiffrées en **AES-256-GCM** dans le coffre local (`data/vault.enc.json`). Sur Android, elles sont enregistrées uniquement sur l'appareil.

### 2.1 Google Gemini (Cloud, Multimodal, Recherche Web et Voix TTS)
1. Rendez-vous sur https://aistudio.google.com/apikey.
2. Connectez-vous avec votre compte Google et cliquez sur **Create API key**.
3. Copiez la clé commençant par `AIza...`.
4. Dans Tranche AI : **Paramètres > Général > Gemini API Key** puis **Enregistrer**.
- *Avantages* : analyse d'images et de PDF, recherche Google intégrée et voix naturelles Gemini sur Android.

### 2.2 Anthropic Claude API (PC et Android)
1. Rendez-vous sur https://console.anthropic.com/settings/keys.
2. Ajoutez un moyen de paiement ou des crédits dans **Billing** (facturation à l'usage, distincte de Claude Pro).
3. Cliquez sur **Create Key** et copiez la clé commençant par `sk-ant-...`.
4. Dans Tranche AI : **Paramètres > Général > Anthropic API Key (Claude)** puis **Enregistrer**.
5. Choisissez **Anthropic (Claude API)** dans **Fournisseur actif** ou laissez **Auto (Hybride)**.
- *Avantages* : modèle `claude-sonnet-4-6` (repli `claude-haiku-4-5`), compatible texte, images et PDF sur PC et Android.

### 2.3 Groq AI (Réponses ultra-rapides)
1. Rendez-vous sur https://console.groq.com/keys.
2. Cliquez sur **Create API Key** et copiez la clé commençant par `gsk_...`.
3. Collez-la dans **Paramètres > Général > Groq API Key** puis **Enregistrer**.

### 2.4 DeepSeek AI (Raisonnement et Code)
1. Rendez-vous sur https://platform.deepseek.com/api_keys.
2. Créez une nouvelle clé API (`sk-...`).
3. Collez-la dans **Paramètres > Général > DeepSeek API Key** puis **Enregistrer**.

### 2.5 OpenAI (PC uniquement via `.env`)
1. Rendez-vous sur https://platform.openai.com/api-keys et créez une clé `sk-...`.
2. Ajoutez `OPENAI_API_KEY=sk-...` dans le fichier `.env` à la racine du dossier PC puis redémarrez Tranche AI.

### 2.6 Notion (Recherche, lecture et création de pages)
1. Rendez-vous sur https://www.notion.so/profile/integrations.
2. Cliquez sur **Nouvelle intégration**, nommez-la `Tranche AI` et sélectionnez votre espace de travail.
3. Copiez le **Secret d'intégration interne** (`ntn_...` ou `secret_...`).
4. Collez-le dans **Paramètres > Général > Notion API Key** puis **Enregistrer**.
5. **Étape obligatoire dans Notion** : ouvrez chaque page ou base de données à rendre accessible, cliquez sur `...` en haut à droite > **Connexions** > sélectionnez **Tranche AI**.

### 2.7 Azure Speech (Voix neuronales sur PC)
1. Dans le portail Microsoft Azure, créez une ressource **Speech** (région recommandée : `francecentral`).
2. Copiez une des deux clés dans **Clés et point de terminaison**.
3. Renseignez **Azure Speech Key** et **Azure Speech Region** (`francecentral`) dans Tranche AI PC.

### 2.8 Jeton Gateway (`TRANCHE_API_TOKEN`)
- Utilisé uniquement si vous accédez à votre serveur PC à distance (réseau local ou tunnel HTTPS).
- Définissez une chaîne aléatoire de 24+ caractères dans `.env` (`TRANCHE_API_TOKEN=...`), puis reportez-la dans **Jeton Gateway** dans les paramètres du client.

---

## 3. Utiliser l'IA locale (100 % hors ligne)

### 3.1 Sur PC avec LM Studio ou Ollama
1. Installez **LM Studio** ou **Ollama** sur votre PC et chargez un modèle de votre choix.
2. Démarrez le serveur local compatible OpenAI :
   - LM Studio : port par défaut `1234` (`http://127.0.0.1:1234/v1/chat/completions`).
   - Ollama : configurez `LM_API_URL=http://127.0.0.1:11434/v1/chat/completions` et `LM_MODEL=...` dans `.env`.
3. Dans Tranche AI PC :
   - Choisissez **IA Locale** dans **Fournisseur actif** pour forcer le mode local, ou **Auto (Hybride)** pour laisser Tranche AI router automatiquement selon la complexité et la VRAM disponible.

### 3.2 Sur Android (LiteRT-LM embarqué)
1. Ouvrez **Paramètres > Général > Modèle IA local (Hors ligne)**.
2. Choisissez un modèle :
   - **Qwen2.5-1.5B (1.6 Go)** : recommandé pour les téléphones avec 8 Go de RAM, rapide et léger.
   - **NVIDIA Nemotron 3.5 Bolt E4B (4.4 Go)** : plus lourd, réservé aux appareils avec 12 Go+ de RAM.
3. Choisissez l'accélération matérielle :
   - **CPU** : recommandé, chauffe moins et préserve la batterie.
   - **GPU** : plus rapide mais peut faire chauffer l'appareil.
4. Cliquez sur **Télécharger le modèle** (vérification d'intégrité SHA-256 automatique).
5. Sélectionnez **IA Locale** (ou passez en mode avion) pour discuter hors ligne.
- *Note* : les modèles embarqués sont texte uniquement. Pour analyser des photos ou PDF sur mobile, utilisez **Gemini** ou **Anthropic**.

---

## 4. Connecter les MCP et services externes

Ouvrez **Paramètres > Plugins** pour gérer tous vos connecteurs.

### 4.1 Microsoft Outlook (E-mails et Agenda)
- **Sur PC** : cliquez sur **Connecter** sur la carte **Microsoft Outlook**, validez la connexion OAuth dans le navigateur.
- **Sur Android** : cliquez sur **Connecter**, copiez le code affiché, ouvrez la page Microsoft Device Login, collez le code et validez.
- *Fonctions disponibles* : lire et résumer les e-mails, consulter l'agenda, créer ou supprimer un événement (avec confirmation humaine).

### 4.2 Google : Gmail, Agenda et Drive (Android)
Chaque utilisateur doit configurer son propre Client ID OAuth dans Google Cloud Console :
1. Allez sur https://console.cloud.google.com et créez un projet (ex. `Tranche AI`).
2. Activez les APIs dans **API et services > Bibliothèque** :
   - **Gmail API**
   - **Google Calendar API**
   - **Google Drive API**
3. Configurez l'écran de consentement dans **Google Auth Platform > Audience** : ajoutez votre adresse e-mail dans **Utilisateurs tests**.
4. Créez un identifiant dans **Clients > Créer un client** :
   - Type : **Android**
   - Nom du package : `com.tranche.ai`
   - Activez l'option **Activer le schéma d'URI personnalisé** dans les paramètres avancés.
5. Copiez le Client ID (`xxxx.apps.googleusercontent.com`).
6. Dans Tranche AI Android : **Paramètres > Plugins > Google > Connecter**, collez le Client ID et validez la connexion Google.

### 4.3 Claude Code sur PC (MCP + Moteur CLI)
Permet à Tranche AI PC d'utiliser les outils locaux de Claude Code (fichiers, recherche de code, terminal) ou son moteur IA via votre compte Claude Code.

1. **Installer Claude Code sur le PC** :
   - Ouvrez PowerShell et exécutez :
     ```powershell
     irm https://claude.ai/install.ps1 | iex
     ```
   - Ou via npm :
     ```powershell
     npm install -g @anthropic-ai/claude-code
     ```
2. **Connecter votre compte** :
   ```powershell
   claude login
   ```
3. **Utiliser les outils Claude Code en MCP** :
   - Redémarrez Tranche AI PC.
   - Allez dans **Paramètres > Plugins > Claude Code MCP (PC)** et cliquez sur **Connecter**.
   - Tranche AI lance `claude mcp serve` de manière isolée et sécurisée.
4. **Utiliser Claude Code comme moteur IA** :
   - Dans **Paramètres > Général > Fournisseur actif**, sélectionnez **Claude Code CLI (PC)**.
5. **Et sur Android avec un compte Claude.ai ?**
   - Claude Code ne peut pas s'exécuter localement sur Android.
   - Anthropic n'autorise pas la connexion OAuth d'un compte Claude.ai dans une application tierce comme Tranche AI.
   - Pour piloter Claude Code depuis un téléphone avec votre abonnement Claude Pro ou Max, utilisez l'onglet **Code** de l'application officielle **Claude** avec `claude remote-control` lancé sur votre PC.
   - Dans **Tranche AI Android**, utilisez soit une **clé API Anthropic** en mode autonome, soit le relais vers votre **PC Tranche AI** connecté à Claude Code.

### 4.4 Ajouter un serveur MCP HTTPS personnalisé (PC et Android)
1. Allez dans **Paramètres > Plugins > Ajouter un serveur MCP HTTPS**.
2. Saisissez un identifiant court (ex. `mon-serveur`) et l'URL `https://...` de votre serveur MCP JSON-RPC.
3. Cliquez sur **+ Ajouter et connecter**.
- *Sécurité* : HTTPS obligatoire pour tout serveur distant, protection anti-SSRF, anti-tool-poisoning et vérification d'empreinte SHA-256 anti-rug-pull.

### 4.5 Exposer Tranche AI comme serveur MCP (PC)
- Tranche AI expose déjà un endpoint MCP JSON-RPC sur `/mcp` (protégé par authentification Gateway) et un script stdio via `npm run mcp:serve`.

---

## 5. Modes de tâche, Voix et Sécurité

### Modes de tâche
- **Auto** : choisit le meilleur moteur selon la complexité de la demande.
- **Rapide** : privilégie Groq puis Gemini pour une latence minimale.
- **Raisonnement** : privilégie Anthropic / DeepSeek pour le code et l'analyse complexe.
- **Local strict** : aucune donnée envoyée vers le cloud.

### Voice ID local (PC)
- Dans **Paramètres > Général**, activez **Voice ID local (WeSpeaker ONNX)** puis cliquez sur **Enregistrer mon empreinte vocale (3 s)**.
- Tranche AI n'obéira plus qu'à votre voix sur PC.

### Confirmation humaine obligatoire
- Toute action sensible (envoi d'e-mail, modification ou suppression d'agenda, appel d'outil MCP externe, Pilot Windows) demande toujours votre validation explicite (« oui » ou « je confirme ») avant exécution.
