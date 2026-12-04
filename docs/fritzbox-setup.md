# FRITZ!Box & Placetel FREE Einrichtung (Pilot `08041 43901 33` – Modus A `blocklist_learning`)

Diese Anleitung richtet zuerst **Stufe 0 (sofort lauffähiges Zero-Server-MVP)** direkt auf der FRITZ!Box ein und verbindet anschließend **Stufe 1 (TypeScript TR-064/CallMonitor-Companion im LAN-Docker)**. Es wird **kein Asterisk** und **kein extra SIP-Server** benötigt.

---

## Voraussetzungen

- **Placetel FREE** Account (`1501230588`), Pilot-Rufnummer **`08041 43901 33`** (VoIP-Ziel `Roland`, Durchwahl `20`). `Altanis` (`17`) und `Andreas` (`26`) bleiben unverändert.
- **FRITZ!Box** mit **FRITZ!OS ≥ 7.29** (empfohlen 8.x).
- **PhoneBlock-Konto** ([phoneblock.net](https://phoneblock.net)) mit CardDAV-Token und API-Token.
- Für Stufe 1: Always-On-Host im selben LAN (Docker, z.B. Raspberry Pi, Mini-PC oder NAS).

---

## Schritt 1: Placetel FREE vorbereiten (einmalig im Portal)

1. Unter **VoIP-Ziele → `Roland`** die SIP-Zugangsdaten auslesen:
   - `SIP-Benutzername`
   - `SIP-Passwort`
   - `SIP-Server` (`sip.placetel.de`)
2. Unter **Rufnummern → `08041 43901 33`**:
   - Ziel bleibt `Roland`.
   - **Keiner antwortet nach 25 Sekunden → Mailbox (Placetel-AB)** aktiv lassen.
   - Das sichert **beides**: normale verpasste Anrufe landen weiterhin auf dem **Placetel-AB**, und bei einem Ausfall der FRITZ!Box greift automatisch die **Placetel-Mailbox** als Fail-Safe.

---

## Schritt 2: Placetel-VoIP-Ziel exklusiv in der FRITZ!Box anmelden (Single Registration)

1. In der FRITZ!Box: **Telefonie → Eigene Rufnummern → Neue Rufnummer**.
2. Anbieter: **anderer Anbieter** (oder Placetel-Vorlage).
3. Rufnummer für die Anmeldung: `080414390133`, SIP-Benutzername, Passwort und Registrar `sip.placetel.de` eintragen.
4. **Wichtig (Single Registration)**: Die Placetel-Zugangsdaten für `Roland` dürfen danach auf keinem separaten Telefon/Softphone direkt bei `sip.placetel.de` mehr angemeldet sein (sonst klingelt dieses Endgerät bei Spam parallel an). Stattdessen DECT-Mobilteil, Tischtelefon oder FRITZ!App Fon / Softphone als **Telefoniegerät an der FRITZ!Box** anmelden.

---

## Schritt 3: Telefonbücher in der FRITZ!Box anlegen (Modus A `blocklist_learning`)

Unter **Telefonie → Telefonbuch → Neues Telefonbuch**:

1. **`Google Kontakte`** (Online-Telefonbuch → Google) anlegen, damit bekannte Kontakte mit Namen auf den Telefonen erscheinen.
2. **`PhoneBlock`** (Online-Telefonbuch → CardDAV-Anbieter):
   - CardDAV-URL: `https://phoneblock.net/phoneblock/contacts/`
   - Benutzername + CardDAV-Token aus PhoneBlock eintragen.
   - **Keine** Telefonzuordnung auswählen (damit Spam-Einträge nicht in der normalen Kontaktliste am Mobilteil stören).
3. **`Spam-Blocklist`** (lokales, leeres Telefonbuch — *nicht* Online!):
   - Dieses Buch wird in Stufe 1 vom TypeScript-Companion live über TR-064 (`SetPhonebookEntryUID` / `DeletePhonebookEntryUID`) gepflegt, sobald neue Spammer per Live-Scoring erkannt oder Nummern per 1-Klick freigegeben/gesperrt werden.

*(Hinweis für optionalen späteren Wechsel auf **Modus B `whitelist_first`**: In Modus B darf kein `PhoneBlock`-Telefonbuch in der FRITZ!Box aktiv sein; stattdessen legt man ein lokales Telefonbuch `Whitelist` an, das der Companion aus Google Contacts + Freigaben + 14d-Rückrufen per TR-064 synchronisiert, und richtet eine Rufumleitung „Nicht im Telefonbuch → TAM 0“ ein.)*

---

## Schritt 4: Dedizierten Screening-AB (`TAM 0`) einrichten — Placetel-AB bleibt für normale Anrufe!

1. **Telefonie → Anrufbeantworter → Neuen Anrufbeantworter einrichten** (Name z.B. `Screening-AB`, Index `0`).
2. Betriebsart: **Mitteilungen aufnehmen**, freundliche Screening-Ansage hinterlegen (z.B. identisch zur Placetel-Ansage `Altanis Bitte Nachricht hinterlassen`).
3. **Wichtig**: Diesem AB bei „Auf folgende Rufnummern reagieren“ **KEINE** Rufnummer direkt zuordnen!
   - Dadurch nimmt `TAM 0` **ausschließlich** Anrufe an, die per Rufumleitung dorthin geleitet werden.
   - Normale, nicht angenommene Anrufe klingeln normal weiter und landen nach 25 Sekunden auf dem gewohnten **Placetel-AB**.

---

## Schritt 5: Rufumleitungen in der FRITZ!Box anlegen (Stufe 0 sofort aktiv!)

Unter **Telefonie → Rufbehandlung → Rufumleitung → Neue Rufumleitung**:

1. **PhoneBlock-Spammer → Screening-AB**:
   - Anrufe von: **Telefonbuch → `PhoneBlock`**
   - Umleiten an: **Anrufbeantworter → `Screening-AB` (TAM 0)**
   - Art: **Sofort**
2. **Selbstgelernte Spam-Blocklist → Screening-AB**:
   - Anrufe von: **Telefonbuch → `Spam-Blocklist`**
   - Umleiten an: **Anrufbeantworter → `Screening-AB` (TAM 0)**
   - Art: **Sofort**
3. **Anonyme Anrufer → Screening-AB**:
   - Anrufe von: **Ohne Rufnummer (Anonym)** (auf Zielrufnummer `080414390133`)
   - Umleiten an: **Anrufbeantworter → `Screening-AB` (TAM 0)**
   - Art: **Sofort**

Ab diesem Punkt läuft **Stufe 0** bereits komplett autark auf der FRITZ!Box.

---

## Schritt 6: TR-064 & CallMonitor für Stufe 1 (TypeScript Companion) aktivieren

1. **System → FRITZ!Box-Benutzer → Benutzer hinzufügen**:
   - Benutzername z.B. `spamfilter-bot`, starkes Passwort vergeben.
   - Berechtigungen: **FRITZ!Box-Einstellungen** (erforderlich für TR-064 Telefonie/AB) — **„Zugang auch aus dem Internet erlaubt“ AUS lassen** (rein lokaler LAN-Zugriff!).
2. **Heimnetz → Netzwerk → Netzwerkeinstellungen**:
   - Prüfen, dass **„Zugriff für Anwendungen zulassen“ (TR-064)** aktiviert ist.
3. **CallMonitor aktivieren (empfohlen, optional)**:
   - An einem angeschlossenen Telefon **`#96*5*`** wählen (Display zeigt „CallMonitor aktiviert“). Damit erkennt der Companion ausgehende Anrufe (14-Tage-Rückruf-Schutz) und eingehende Gespräche in Echtzeit. (Deaktivieren wäre `#96*4*`; ohne CallMonitor greift automatisch TR-064 `GetCallList`-Polling.)

---

## Schritt 7: TypeScript Companion im LAN-Docker starten & prüfen

```bash
cp .env.example .env
# .env ausfüllen (FRITZ_USER, FRITZ_PASSWORD, GOOGLE_*, PHONEBLOCK_API_TOKEN, SLACK_*, SMTP_*, ACTION_TOKEN_SECRET)

# Einmalig Google OAuth Refresh Token erzeugen (contacts.readonly):
npm run google:auth

# TR-064, Telefonbücher, TAM 0 und CallMonitor prüfen:
npm run fritz:check

# Companion im Docker starten (optional mit --profile tunnel für Cloudflare Tunnel):
docker compose up -d --build
# bzw. mit Cloudflare Tunnel für Slack-Buttons & E-Mail-Links ohne offene Ports:
docker compose --profile tunnel up -d --build
```

---

## Live-Abnahme-Checkliste (`08041 43901 33`)

1. `curl http://127.0.0.1:3000/healthz` liefert `ok: true`, `mode: "blocklist_learning"`, `googleContactsCount > 0`.
2. **Bekannter Google-Kontakt** ruft an → Telefon klingelt sofort; bei Nichtannahme nach 25 s greift der **Placetel-AB**.
3. **Unterdrückter Anruf (`#31#`)** → Telefon klingelt **nicht**, FRITZ!Box `Screening-AB` (TAM 0) nimmt sofort an, Nachricht trifft inkl. MP3 in **Slack & E-Mail** ein.
4. **Test-Spammer** / manuell per Button **„Als Spam sperren“** → erscheint sofort im FRITZ!Box-Telefonbuch `Spam-Blocklist` (nächster Anruf landet lautlos auf TAM 0); Klick auf **„Dauerhaft freigeben“** entfernt ihn sofort wieder.
5. **Ausgehender Anruf** an unbekannte Testnummer → 14-Tage-Rückruf-Schutz wird aktiv (falls vorher gesperrt, sofort freigegeben).
6. **Ausfall-Test Companion**: `docker compose stop spamfilter` → Telefonie, FRITZ!Box-Rufumleitungen und Placetel-AB laufen 100 % weiter.
7. **Ausfall-Test FRITZ!Box**: Registrierung kurz trennen → Placetel FREE fällt sauber auf die **Placetel-Mailbox** zurück.
