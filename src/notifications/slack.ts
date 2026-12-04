import crypto from "node:crypto";
import type { Logger } from "pino";
import type { SlackMessageUpdater } from "../approvals/service.js";
import type { AppConfig } from "../config.js";
import type { ApprovalActionType, CallEventRow } from "../db/repositories.js";
import type { ScoreBreakdownItem } from "../spam/scorer.js";

const SLACK_MAX_TIMESTAMP_SKEW_SEC = 5 * 60;

export interface SlackCallNotificationInput {
  readonly callId: string;
  readonly callerDisplay: string;
  readonly callerE164: string | null;
  readonly calledNumber: string;
  readonly timestampLabel: string;
  readonly spamScore: number;
  readonly breakdown: readonly ScoreBreakdownItem[];
  readonly voicemailUrl: string | null;
  readonly durationSec: number | null;
}

export interface SlackPostedMessage {
  readonly channel: string;
  readonly ts: string;
}

export interface SlackActionValuePayload {
  readonly callId: string;
  readonly e164: string;
  readonly action: ApprovalActionType;
}

interface SlackApiResponse {
  readonly ok: boolean;
  readonly error?: string;
  readonly channel?: string;
  readonly ts?: string;
}

export function computeSlackSignature(
  rawBody: string,
  timestampSec: string,
  signingSecret: string,
): string {
  const basestring = `v0:${timestampSec}:${rawBody}`;
  const hex = crypto.createHmac("sha256", signingSecret).update(basestring, "utf8").digest("hex");
  return `v0=${hex}`;
}

export function verifySlackSignature(input: {
  readonly rawBody: string;
  readonly signatureHeader: string | undefined;
  readonly timestampHeader: string | undefined;
  readonly signingSecret: string;
  readonly nowMs?: number;
}): boolean {
  if (!input.signatureHeader || !input.timestampHeader) {
    return false;
  }

  const timestampSec = Number.parseInt(input.timestampHeader, 10);
  if (Number.isNaN(timestampSec)) {
    return false;
  }

  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - timestampSec) > SLACK_MAX_TIMESTAMP_SKEW_SEC) {
    return false;
  }

  const expected = computeSlackSignature(
    input.rawBody,
    input.timestampHeader,
    input.signingSecret,
  );
  const providedBuf = Buffer.from(input.signatureHeader.trim(), "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (providedBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

export interface SlackNotifierOptions {
  readonly config: AppConfig["slack"];
  readonly logger: Logger;
  readonly fetchFn?: typeof fetch;
}

export class SlackNotifier implements SlackMessageUpdater {
  private readonly config: AppConfig["slack"];
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;

  public constructor(options: SlackNotifierOptions) {
    this.config = options.config;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async postVoicemailAlert(input: SlackCallNotificationInput): Promise<SlackPostedMessage> {
    const blocks = buildCallAlertBlocks(input, null);
    const fallbackText = `Placetel-AB Umleitung: ${input.callerDisplay} (Spam-Score ${input.spamScore}/100)`;

    const data = await this.callSlackApi("chat.postMessage", {
      channel: this.config.channelId,
      text: fallbackText,
      blocks,
    });

    if (!data.channel || !data.ts) {
      throw new Error("Slack chat.postMessage response missing channel or ts");
    }

    return { channel: data.channel, ts: data.ts };
  }

  public async updateCallDecisionStatus(input: {
    readonly channel: string;
    readonly ts: string;
    readonly call: CallEventRow;
    readonly statusText: string;
  }): Promise<void> {
    const breakdown = parseBreakdownJson(input.call.score_breakdown_json);
    const blocks = buildCallAlertBlocks(
      {
        callId: input.call.call_id,
        callerDisplay: input.call.from_e164 ?? input.call.from_raw,
        callerE164: input.call.from_e164,
        calledNumber: input.call.to_number,
        timestampLabel: input.call.created_at,
        spamScore: input.call.spam_score ?? 0,
        breakdown,
        voicemailUrl: input.call.voicemail_url,
        durationSec: input.call.duration_sec,
      },
      input.statusText,
    );

    await this.callSlackApi("chat.update", {
      channel: input.channel,
      ts: input.ts,
      text: `${input.call.from_e164 ?? input.call.from_raw}: ${input.statusText}`,
      blocks,
    });
  }

  private async callSlackApi(
    method: "chat.postMessage" | "chat.update",
    payload: Record<string, unknown>,
  ): Promise<SlackApiResponse> {
    const response = await this.fetchFn(`${this.config.apiBaseUrl}/${method}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.config.botToken}`,
        "Content-Type": "application/json; charset=utf-8",
      },
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      throw new Error(`Slack API ${method} HTTP ${response.status}`);
    }

    const data = (await response.json()) as SlackApiResponse;
    if (!data.ok) {
      this.logger.error({ method, slackError: data.error }, "Slack API returned ok=false");
      throw new Error(`Slack API ${method} failed: ${data.error ?? "unknown_error"}`);
    }

    return data;
  }
}

function buildCallAlertBlocks(
  input: SlackCallNotificationInput,
  resolvedStatusText: string | null,
): readonly Record<string, unknown>[] {
  const reasonsLines =
    input.breakdown.length > 0
      ? input.breakdown
          .map((item) => `• ${item.label}: ${item.delta >= 0 ? `+${item.delta}` : item.delta}`)
          .join("\n")
      : "• Keine Details";

  const voicemailLine = input.voicemailUrl
    ? `*AB-Aufnahme:* <${input.voicemailUrl}|Sprachnachricht anhören>${input.durationSec !== null ? ` (${input.durationSec} s)` : ""}`
    : `*AB-Status:* Auf Placetel-AB umgeleitet (keine Sprachnachricht erkannt)`;

  const blocks: Record<string, unknown>[] = [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: `Anruf auf Placetel-AB umgeleitet (Score ${input.spamScore}/100)`,
        emoji: false,
      },
    },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Anrufer:*\n${input.callerDisplay}` },
        { type: "mrkdwn", text: `*Angerufene Nummer:*\n${input.calledNumber}` },
        { type: "mrkdwn", text: `*Zeitpunkt:*\n${input.timestampLabel}` },
        { type: "mrkdwn", text: `*Spam-Score:*\n${input.spamScore} / 100` },
      ],
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `${voicemailLine}\n\n*Bewertung:*\n${reasonsLines}`,
      },
    },
  ];

  if (resolvedStatusText) {
    blocks.push({
      type: "context",
      elements: [{ type: "mrkdwn", text: `*Status:* ${resolvedStatusText}` }],
    });
  } else if (input.callerE164 !== null) {
    const callerE164 = input.callerE164;
    const makeValue = (action: ApprovalActionType): string =>
      JSON.stringify({
        callId: input.callId,
        e164: callerE164,
        action,
      } satisfies SlackActionValuePayload);

    blocks.push({
      type: "actions",
      elements: [
        {
          type: "button",
          style: "primary",
          text: { type: "plain_text", text: "Dauerhaft freigeben", emoji: false },
          action_id: "spamfilter_approve_permanent",
          value: makeValue("approve_permanent"),
        },
        {
          type: "button",
          text: { type: "plain_text", text: "7 Tage freigeben", emoji: false },
          action_id: "spamfilter_approve_7d",
          value: makeValue("approve_7d"),
        },
        {
          type: "button",
          style: "danger",
          text: { type: "plain_text", text: "Als Spam sperren", emoji: false },
          action_id: "spamfilter_block_spam",
          value: makeValue("block_spam"),
        },
      ],
    });
  } else {
    blocks.push({
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: "Hinweis: Unterdrückte Rufnummern können nicht auf die Whitelist gesetzt werden.",
        },
      ],
    });
  }

  return blocks;
}

function parseBreakdownJson(raw: string | null): readonly ScoreBreakdownItem[] {
  if (!raw) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as readonly ScoreBreakdownItem[]) : [];
  } catch {
    return [];
  }
}
