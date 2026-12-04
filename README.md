# Placetel FREE Anruf-Spamfilter (FRITZ!Box + TypeScript Companion)

Leichtgewichtiger Anruf-Spamfilter für **Placetel FREE** **ohne Asterisk** und **ohne separaten SIP-Server**:

- **FRITZ!Box (≥ FRITZ!OS 7.29)** registriert das Placetel-VoIP-Ziel (`08041 43901 33`, Pilot `Roland`) direkt als SIP-Client und übernimmt das Pre-Ring-Routing auf einen dedizierten internen **Screening-AB (`TAM 0`)**.
- **Normale verpasste Anrufe** landen weiterhin auf dem gewohnten **Placetel-AB**; bei einem Ausfall der FRITZ!Box fällt Placetel FREE automatisch auf die **Placetel-Mailbox** zurück.
- **TypeScript/Node.js Companion (LAN-Docker)** verbindet sich rein lokal per **TR-064** (`X_AVM-DE_OnTel` + `X_AVM-DE_TAM`) und **CallMonitor** (TCP Port 1012) mit der FRITZ!Box — **keine offenen Ports am Router nötig**:
  - **Google Contacts** (`contacts.readonly`, `local_only`, 15-Min.-Incremental-Sync mit `syncToken` + `410`-Recovery)
  - **PhoneBlock Live-Scoring** (`sha1`, `prefix10`, `prefix100`, 24h-Cache) + lokale Signale (Ausland, Sondergassen, Ping/Abbruch, `/100`-Burst, Nachtzeit, Firmen-Stammnummer, frühere Gespräche `> 30 s`)
  - **Selbstlernender Modus A (`blocklist_learning`, Default)**: Neue Spammer (`Score >= 40`) werden sofort per TR-064 in das FRITZ!Box-Telefonbuch `Spam-Blocklist` eingetragen; ab dem 2. Versuch landen sie lautlos auf `TAM 0`. Alternativ umschaltbar auf **Modus B (`whitelist_first`)**.
  - **14-Tage-Rückruf-Schutz** nach ausgehenden Anrufen.
  - **Screening-AB Audio-Pipeline**: Holt neue `TAM 0`-Aufnahmen per TR-064, prüft echte Sprachdauer/Stille (`>= 2 s`), konvertiert WAV → MP3 (`ffmpeg`), unterdrückt stumme High-Spam-Aufleger (`Score >= 75`) und liefert signierte Download-Links (`/voicemails/:token`).
  - **Parallele 1-Klick-Freigabe in Slack & E-Mail**: Block-Kit-Buttons + SMTP-Mail (inkl. MP3-Anhang und `GET`-Bestätigungsseite gegen E-Mail-Scanner), idempotent synchronisiert mit sofortigem **TR-064-Writeback** in die FRITZ!Box (inkl. Retry-Queue bei temporärer Unerreichbarkeit).

## Einrichtung

Siehe die vollständige Schritt-für-Schritt-Anleitung in [`docs/fritzbox-setup.md`](docs/fritzbox-setup.md).

## Entwicklung & Tests

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

## Hilfsskripte

- `npm run google:auth` — einmaliger OAuth2-Flow (`contacts.readonly`) zur Erzeugung von `GOOGLE_REFRESH_TOKEN`.
- `npm run fritz:check` — prüft TR-064-Verbindung, Telefonbücher (`Spam-Blocklist` / `Whitelist`), Screening-AB (`TAM 0`) und CallMonitor (Port `1012`).
