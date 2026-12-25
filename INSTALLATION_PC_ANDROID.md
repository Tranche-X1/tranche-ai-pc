# Guide d'Installation - Tranche AI (PC Windows et Mobile Android)

## 1. Installation sur PC Windows

### Etape 1 : Configurer les cles locales
1. Ouvrir le dossier `F:\Agent IA\Tranche AI`.
2. Copier `.env.example` en `.env`.
3. Renseigner vos cles utiles dans `.env` :
   - `GEMINI_API_KEY` (chat + voix humaine Gemini TTS)
   - `DEEPSEEK_API_KEY` et/ou `GROQ_API_KEY` (routage hybride)
   - `AZURE_SPEECH_KEY` et `AZURE_SPEECH_REGION=francecentral` (voix Azure)
   - `NOTION_API_KEY` (skill Notion)
   - `TRANCHE_API_TOKEN` (jeton aleatoire de 32 caracteres minimum pour l'acces distant)
   - `SESSION_SECRET` (generer avec `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`)

### Etape 2 : Demarrer le Gateway Tranche AI
Dans PowerShell depuis `F:\Agent IA\Tranche AI` :
```powershell
npm install
npm run check
npm start
```
Le Gateway demarre sur `http://127.0.0.1:3020`.

### Etape 3 : Installer l'application PC (icone Bureau)
1. Ouvrir `http://127.0.0.1:3020` dans Chrome ou Edge.
2. Cliquer sur l'icone **Installer Tranche AI** a droite de la barre d'adresse.
3. Tranche AI s'ouvre en fenetre autonome sans barre de navigateur et cree un raccourci Bureau.

---

## 2. Rendre Tranche AI accessible depuis Android (HTTPS obligatoire)

Android exige **HTTPS** pour autoriser le micro, la veille `"Hey Tranche"`, l'accelerometre et le gyroscope.

### Option recommandee : Docker + Nginx Proxy Manager (PC ou NAS UGREEN)
1. Dans `.env`, definir :
   ```env
   HOST=0.0.0.0
   PORT=3020
   TRANCHE_API_TOKEN=votre_jeton_secret_32_caracteres_minimum
   ALLOWED_ORIGINS=https://tranche.votre-domaine.fr
   ```
2. Lancer le conteneur :
   ```bash
   docker compose up -d --build
   ```
3. Dans **Nginx Proxy Manager** :
   - Ajouter un Proxy Host vers le port `3020` de la machine.
   - Activer **Block Common Exploits** et **Websockets Support**.
   - Onglet **SSL** : generer un certificat **Let's Encrypt** et cocher **Force SSL**.

### Alternative rapide sans ouvrir de port box : Tailscale / Cloudflare Tunnel
- Exposer `http://127.0.0.1:3020` derriere un tunnel HTTPS prive et ajouter l'URL obtenue dans `ALLOWED_ORIGINS`.

---

## 3. Installation sur Mobile Android

### Option A : Installation PWA directe (recommandee, 30 secondes)
1. Ouvrir `https://tranche.votre-domaine.fr` dans **Chrome Android**.
2. Toucher le menu `⋮` puis **Installer l'application** (ou **Ajouter a l'ecran d'accueil**).
3. Lancer l'icone **Tranche AI** depuis l'ecran d'accueil en mode plein ecran.
4. Ouvrir le tiroir **Parametres** (haut droit) :
   - Coller `TRANCHE_API_TOKEN` dans **Jeton Gateway**.
   - Choisir la voix Gemini ou Azure, activer **Lecture vocale** et **Veille vocale (Hey / Ok Tranche)**.
   - Cliquer sur **Enregistrer pour la session**.
5. Accepter l'autorisation micro demandee par Android.

### Option B : Compiler un APK natif Android (Capacitor)
Prerequis sur PC : Android Studio et JDK 17+.
Depuis `F:\Agent IA\Tranche AI` :
```powershell
npm install @capacitor/core @capacitor/cli @capacitor/android
npx cap add android
npx cap sync android
npx cap open android
```
Dans Android Studio :
1. Configurer l'URL HTTPS du Gateway dans `capacitor.config.json` (`server.url`).
2. Menu **Build -> Build Bundle(s) / APK(s) -> Build APK(s)**.
3. Installer l'APK genere sur votre telephone Android.

---

## 4. Checklist Securite avant exposition reseau

- Ne jamais commiter `.env` ni `data/` dans Git.
- Utiliser un `TRANCHE_API_TOKEN` d'au moins 32 caracteres aleatoires.
- Ne jamais exposer le port `3020` directement sur Internet sans reverse proxy HTTPS.
- Restreindre `ALLOWED_ORIGINS` uniquement a votre domaine HTTPS exact.
- Verifier que `capacitor.config.json` conserve `cleartext: false` et `webContentsDebuggingEnabled: false`.
