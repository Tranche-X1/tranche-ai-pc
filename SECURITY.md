# Politique de sécurité — Tranche AI

## Protections actives

- **Coffre chiffré local** : les clés API sur PC sont chiffrées en AES-256-GCM dans `data/vault.enc.json` et ne sont jamais versionnées.
- **Durcissement Gateway PC** : en-têtes CSP stricts, CORS restreint, rate-limiting, authentification distante par jeton `TRANCHE_API_TOKEN` et journal d'audit local.
- **Sécurité MCP** : protection anti-SSRF, anti-tool-poisoning, empreintes SHA-256 anti-rug-pull et isolation des processus stdio.
- **APK Android durci** : obfusqué via R8, HTTPS strict (`cleartext: false`), sauvegardes désactivées (`allowBackup: false`), vérification SHA-256 des modèles locaux.
- **Approbation humaine** : confirmation explicite requise avant toute action externe ou destructive.

## Signaler une vulnérabilité

Si vous découvrez une faille de sécurité, évitez de créer une Issue publique contenant un exploit actif.
Contactez le mainteneur directement via GitHub Security Advisories sur ce dépôt afin de coordonner un correctif responsable.
