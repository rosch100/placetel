# Placetel PROFI Anruf-Spamfilter

TypeScript/Node.js Call-Control-Middleware für **Placetel PROFI** (Hybrid-Architektur):

- **Whitelist zuerst**: Kontakte aus **Google Contacts** (`contacts.readonly`, rein lesend, 15-Min-Incremental-Sync), lokale manuelle Freigaben und ein automatisches **14-Tage-Rückruf-Fenster** (nach ausgehenden Anrufen) werden sofort über den bestehenden Placetel-`RoutingPlan` durchgestellt.
- **Echtzeit-Spam-Scoring (`score_threshold`)**: Unbekannte Anrufer werden in < 400 ms über lokale Signale + **PhoneBlock** (datenschutzfreundliche SHA-1-Abfrage inkl. `/10`- und `/100`-Nummernblock-Erkennung, 300-ms-Timeout, 24h-Cache) bewertet.
- **Placetel-Anrufbeantworter**: Anrufe ab `SPAM_THRESHOLD` (Default `40`) oder auf der lokalen Blacklist werden direkt per Call-Control-XML (`<Forward voicemail="true" .../>`) an den **Placetel-AB** mit eigener Screening-Ansage umgeleitet – ohne Klingeln und ohne Eingriff auf dem Handy.
- **Dual-Channel-Freigabe (E-Mail & Slack)**: Nach einer AB-Umleitung informieren beide Kanäle parallel mit Score-Aufschlüsselung, AB-Audio-Link (`GET /calls`) und idempotenten 1-Klick-Aktionen (**Dauerhaft freigeben**, **7 Tage freigeben**, **Als Spam sperren**). E-Mail-Links öffnen eine Bestätigungsseite (`GET` → `POST`), um Fehlauslösungen durch Mail-Scanner zu verhindern.
- **Fail-Open-Pilot**: Start auf **einer Pilot-Rufnummer**; Placetels `backup_routing_plan_id` zeigt auf den regulären Routingplan (klingelt normal bei Middleware-Ausfall).

## Voraussetzungen

- Node.js >= 22 (oder Docker / Docker Compose)
- Öffentlich erreichbare HTTPS-URL (Reverse Proxy / TLS-Terminierung vor Port `3000`)

## Lokale Entwicklung & Tests

```bash
npm install
npm run typecheck
npm run lint
npm test
npm run build
```

## Einrichtung für den Pilot-Start

1. **Umgebungsvariablen anlegen**:
   ```bash
   cp .env.example .env
   ```
   Alle Secrets & IDs in `.env` ausfüllen (niemals committen).

2. **Google Contacts OAuth (`contacts.readonly`)**:
   - In Google Cloud ein OAuth-2.0-Client-ID-Paar anlegen (People API aktivieren, Redirect URI `http://127.0.0.1:49152/callback`).
   - OAuth Consent Screen auf **Production** (oder Workspace **Internal**) stellen, damit der Refresh Token nicht nach 7 Tagen abläuft.
   - Einmalig ausführen:
     ```bash
     GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:auth
     ```
   - Ausgegebenen `GOOGLE_REFRESH_TOKEN` in `.env` eintragen.

3. **PhoneBlock API-Token**:
   - Kostenlosen Account auf `phoneblock.net` anlegen, Bearer-Token generieren und als `PHONEBLOCK_API_TOKEN` setzen.

4. **Slack-App & SMTP**:
   - Slack-App mit Bot-Scope `chat:write` erstellen, in den Ziel-Channel einladen (`SLACK_CHANNEL_ID`), `SLACK_BOT_TOKEN` & `SLACK_SIGNING_SECRET` setzen und unter **Interactivity & Shortcuts** die Request URL `https://<DOMAIN>/webhook/slack/actions` hinterlegen.
   - SMTP-Zugangsdaten + `NOTIFY_EMAIL_FROM` / `NOTIFY_EMAIL_TO` sowie `ACTION_TOKEN_SECRET` (`openssl rand -hex 32`) setzen.

5. **Service starten & Healthcheck prüfen**:
   ```bash
   docker compose up -d --build
   curl -fsS https://<DOMAIN>/healthz
   ```

6. **Placetel PROFI anbinden (Pilot-Nummer, Fail-Open)**:
   - Im Placetel-Webportal unter **Einstellungen → Externe APIs** die URL `https://<DOMAIN>/webhook/placetel` und das `PLACETEL_WEBHOOK_SECRET` hinterlegen.
   - Dry-Run prüfen:
     ```bash
     npm run pilot:setup
     ```
   - Nach Kontrolle der Routing-Plan-IDs anwenden:
     ```bash
     npm run pilot:setup -- --apply
     ```

## Endpunkte

- `GET /healthz` – Status, Pilot-Nummer & Google-Cache-Statistik
- `POST /webhook/placetel` – Placetel Call Control & Notify API (`X-PLACETEL-SIGNATURE`)
- `POST /webhook/slack/actions` – Slack Block Kit Button-Handler (`X-Slack-Signature`)
- `GET /actions/:token` & `POST /actions/:token` – E-Mail-Freigabe mit Bestätigungsseite
