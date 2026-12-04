import nodemailer, { type Transporter } from "nodemailer";
import type { AppConfig } from "../config.js";
import type { ScoreBreakdownItem } from "../spam/scorer.js";

export interface EmailActionLinks {
  readonly approvePermanentUrl: string;
  readonly approve7dUrl: string;
  readonly blockSpamUrl: string;
}

export interface EmailVoicemailAttachment {
  readonly filename: string;
  readonly path: string;
  readonly contentType: string;
}

export interface EmailCallNotificationInput {
  readonly callId: string;
  readonly callerDisplay: string;
  readonly callerE164: string | null;
  readonly calledNumber: string;
  readonly timestampLabel: string;
  readonly spamScore: number;
  readonly breakdown: readonly ScoreBreakdownItem[];
  readonly voicemailUrl: string | null;
  readonly durationSec: number | null;
  readonly attachment: EmailVoicemailAttachment | null;
  readonly actionLinks: EmailActionLinks | null;
}

export interface MailSender {
  sendMail(mail: {
    readonly from: string;
    readonly to: string;
    readonly subject: string;
    readonly text: string;
    readonly html: string;
    readonly attachments?: EmailVoicemailAttachment[];
  }): Promise<unknown>;
}

export class EmailNotifier {
  private readonly from: string;
  private readonly to: string;
  private readonly sender: MailSender;

  public constructor(config: AppConfig["email"], customSender?: MailSender) {
    this.from = config.from;
    this.to = config.to;
    this.sender = customSender ?? createSmtpTransport(config);
  }

  public async sendVoicemailAlert(input: EmailCallNotificationInput): Promise<void> {
    const subject = `[Screening-AB] Anruf von ${input.callerDisplay} (Spam-Score ${input.spamScore}/100)`;
    const text = buildPlainTextBody(input);
    const html = buildHtmlBody(input);

    await this.sender.sendMail({
      from: this.from,
      to: this.to,
      subject,
      text,
      html,
      attachments: input.attachment ? [input.attachment] : undefined,
    });
  }
}

function createSmtpTransport(config: AppConfig["email"]): Transporter {
  return nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth:
      config.user && config.pass
        ? {
            user: config.user,
            pass: config.pass,
          }
        : undefined,
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildPlainTextBody(input: EmailCallNotificationInput): string {
  const lines: string[] = [
    "Ein eingehender Anruf wurde auf den FRITZ!Box-Screening-AB umgeleitet.",
    "",
    `Anrufer: ${input.callerDisplay}`,
    `Angerufene Nummer: ${input.calledNumber}`,
    `Zeitpunkt: ${input.timestampLabel}`,
    `Spam-Score: ${input.spamScore} / 100`,
    input.voicemailUrl
      ? `AB-Aufnahme: ${input.voicemailUrl}${input.durationSec !== null ? ` (${input.durationSec} s)` : ""}${input.attachment ? " (auch im Anhang)" : ""}`
      : "AB-Status: Keine Sprachnachricht erkannt",
    "",
    "Bewertung:",
    ...input.breakdown.map(
      (item) => `- ${item.label}: ${item.delta >= 0 ? `+${item.delta}` : item.delta}`,
    ),
  ];

  if (input.actionLinks) {
    lines.push(
      "",
      "Aktionen (öffnen eine Bestätigungsseite; FRITZ!Box wird sofort per TR-064 aktualisiert):",
      `- Dauerhaft freigeben (Whitelist): ${input.actionLinks.approvePermanentUrl}`,
      `- 7 Tage freigeben: ${input.actionLinks.approve7dUrl}`,
      `- Als Spam sperren: ${input.actionLinks.blockSpamUrl}`,
    );
  } else {
    lines.push("", "Hinweis: Unterdrückte Rufnummern können nicht auf die Whitelist gesetzt werden.");
  }

  return lines.join("\n");
}

function buildHtmlBody(input: EmailCallNotificationInput): string {
  const breakdownHtml = input.breakdown
    .map(
      (item) =>
        `<li>${escapeHtml(item.label)}: <strong>${item.delta >= 0 ? `+${item.delta}` : item.delta}</strong></li>`,
    )
    .join("");

  const voicemailHtml = input.voicemailUrl
    ? `<p><strong>AB-Aufnahme:</strong> <a href="${escapeHtml(input.voicemailUrl)}">Sprachnachricht anhören</a>${input.durationSec !== null ? ` (${input.durationSec} s)` : ""}${input.attachment ? " – zusätzlich als Datei im Anhang" : ""}</p>`
    : "<p><strong>AB-Status:</strong> Keine Sprachnachricht erkannt.</p>";

  const actionsHtml = input.actionLinks
    ? `<p style="margin-top:20px;">
         <a href="${escapeHtml(input.actionLinks.approvePermanentUrl)}" style="display:inline-block;padding:10px 16px;background:#16a34a;color:#ffffff;text-decoration:none;border-radius:6px;margin-right:8px;">Dauerhaft freigeben</a>
         <a href="${escapeHtml(input.actionLinks.approve7dUrl)}" style="display:inline-block;padding:10px 16px;background:#2563eb;color:#ffffff;text-decoration:none;border-radius:6px;margin-right:8px;">7 Tage freigeben</a>
         <a href="${escapeHtml(input.actionLinks.blockSpamUrl)}" style="display:inline-block;padding:10px 16px;background:#dc2626;color:#ffffff;text-decoration:none;border-radius:6px;">Als Spam sperren</a>
       </p>
       <p style="font-size:12px;color:#64748b;">Hinweis: Jeder Link öffnet eine kurze Bestätigungsseite (Schutz vor E-Mail-Scannern) und synchronisiert danach sofort per TR-064 in die FRITZ!Box.</p>`
    : '<p style="font-size:13px;color:#64748b;">Hinweis: Unterdrückte Rufnummern können nicht auf die Whitelist gesetzt werden.</p>';

  return `<!DOCTYPE html>
<html lang="de">
<body style="font-family:system-ui,-apple-system,sans-serif;color:#0f172a;line-height:1.5;max-width:600px;">
  <h2 style="margin-bottom:8px;">Anruf auf Screening-AB (FRITZ!Box) umgeleitet</h2>
  <table style="border-collapse:collapse;width:100%;margin-bottom:12px;">
    <tr><td style="padding:4px 8px 4px 0;color:#475569;">Anrufer:</td><td><strong>${escapeHtml(input.callerDisplay)}</strong></td></tr>
    <tr><td style="padding:4px 8px 4px 0;color:#475569;">Angerufene Nummer:</td><td>${escapeHtml(input.calledNumber)}</td></tr>
    <tr><td style="padding:4px 8px 4px 0;color:#475569;">Zeitpunkt:</td><td>${escapeHtml(input.timestampLabel)}</td></tr>
    <tr><td style="padding:4px 8px 4px 0;color:#475569;">Spam-Score:</td><td><strong>${input.spamScore} / 100</strong></td></tr>
  </table>
  ${voicemailHtml}
  <p><strong>Bewertung:</strong></p>
  <ul>${breakdownHtml}</ul>
  ${actionsHtml}
</body>
</html>`;
}
