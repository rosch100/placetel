import type { Logger } from "pino";
import { generateActionToken } from "../approvals/tokens.js";
import type { AppConfig } from "../config.js";
import type { ApprovalActionType, SpamfilterRepository } from "../db/repositories.js";
import { formatPhoneForDisplay, normalizePhoneNumber } from "../phone/normalize.js";
import type { ScoreBreakdownItem } from "../spam/scorer.js";
import type { StoredVoicemailAudio } from "../voicemail/audio.js";
import { generateVoicemailDownloadToken } from "../voicemail/download-tokens.js";
import type { EmailActionLinks, EmailNotifier, EmailVoicemailAttachment } from "./email.js";
import type { SlackNotifier } from "./slack.js";

export interface NotificationDispatcherOptions {
  readonly config: AppConfig;
  readonly repo: SpamfilterRepository;
  readonly slackNotifier: SlackNotifier;
  readonly emailNotifier: EmailNotifier;
  readonly logger: Logger;
  readonly nowFn?: () => Date;
}

export interface ScreeningVoicemailDispatchInput {
  readonly callId: string;
  readonly audio: StoredVoicemailAudio | null;
}

export class NotificationDispatcher {
  private readonly config: AppConfig;
  private readonly repo: SpamfilterRepository;
  private readonly slackNotifier: SlackNotifier;
  private readonly emailNotifier: EmailNotifier;
  private readonly logger: Logger;
  private readonly nowFn: () => Date;

  public constructor(options: NotificationDispatcherOptions) {
    this.config = options.config;
    this.repo = options.repo;
    this.slackNotifier = options.slackNotifier;
    this.emailNotifier = options.emailNotifier;
    this.logger = options.logger;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  public async dispatchScreeningVoicemail(
    input: ScreeningVoicemailDispatchInput,
  ): Promise<boolean> {
    const call = this.repo.getCallEvent(input.callId);
    if (!call || call.notified_at !== null) {
      return false;
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();

    if (call.decision === "voicemail_blacklist") {
      this.repo.updateCallNotificationMetadata({
        callId: input.callId,
        voicemailPath: input.audio?.relativePath ?? null,
        voicemailMime: input.audio?.mimeType ?? null,
        hasVoicemailMessage: input.audio?.hasMessage ?? false,
        notifiedAtIso: nowIso,
        nowIso,
      });
      return false;
    }

    const hasMessage = input.audio?.hasMessage ?? false;
    const durationSec = input.audio ? Math.round(input.audio.durationSec) : call.duration_sec;
    const spamScore = call.spam_score ?? 0;
    const isHighSpam = spamScore >= this.config.scoring.highSpamThreshold;

    if (
      isHighSpam &&
      this.config.scoring.silentHighSpamWithoutVoicemail &&
      !hasMessage
    ) {
      this.logger.info(
        { callId: input.callId, spamScore },
        "Suppressing notification for high-spam screening call without spoken message",
      );
      this.repo.updateCallNotificationMetadata({
        callId: input.callId,
        voicemailUrl: null,
        voicemailPath: input.audio?.relativePath ?? null,
        voicemailMime: input.audio?.mimeType ?? null,
        hasVoicemailMessage: false,
        notifiedAtIso: nowIso,
        nowIso,
      });
      return false;
    }

    let voicemailUrl: string | null = null;
    let attachment: EmailVoicemailAttachment | null = null;

    if (input.audio && hasMessage) {
      voicemailUrl = this.createDownloadUrl(input.callId, input.audio, now);
      attachment = {
        filename: input.audio.filename,
        path: input.audio.absolutePath,
        contentType: input.audio.mimeType,
      };
    }

    const breakdown = parseBreakdown(call.score_breakdown_json);
    const normalized = normalizePhoneNumber(call.from_e164 ?? call.from_raw, "DE");
    const callerDisplay = formatPhoneForDisplay(normalized);
    const timestampLabel = formatGermanTimestamp(new Date(call.created_at), this.config.timezone);

    const actionLinks = call.from_e164
      ? this.createActionLinks(input.callId, call.from_e164, now)
      : null;

    const [slackResult, emailResult] = await Promise.allSettled([
      this.slackNotifier.postVoicemailAlert({
        callId: input.callId,
        callerDisplay,
        callerE164: call.from_e164,
        calledNumber: call.to_number,
        timestampLabel,
        spamScore,
        breakdown,
        voicemailUrl,
        durationSec,
      }),
      this.emailNotifier.sendVoicemailAlert({
        callId: input.callId,
        callerDisplay,
        callerE164: call.from_e164,
        calledNumber: call.to_number,
        timestampLabel,
        spamScore,
        breakdown,
        voicemailUrl,
        durationSec,
        attachment,
        actionLinks,
      }),
    ]);

    let slackChannel: string | null = null;
    let slackTs: string | null = null;

    if (slackResult.status === "fulfilled") {
      slackChannel = slackResult.value.channel;
      slackTs = slackResult.value.ts;
    } else {
      this.logger.error(
        { err: slackResult.reason, callId: input.callId },
        "Slack notification failed for screening voicemail",
      );
    }

    if (emailResult.status === "rejected") {
      this.logger.error(
        { err: emailResult.reason, callId: input.callId },
        "E-Mail notification failed for screening voicemail",
      );
    }

    this.repo.updateCallNotificationMetadata({
      callId: input.callId,
      voicemailUrl,
      voicemailPath: input.audio?.relativePath ?? null,
      voicemailMime: input.audio?.mimeType ?? null,
      hasVoicemailMessage: hasMessage,
      slackChannel,
      slackTs,
      notifiedAtIso: nowIso,
      nowIso,
    });

    return true;
  }

  private createDownloadUrl(
    callId: string,
    audio: StoredVoicemailAudio,
    now: Date,
  ): string {
    const nowIso = now.toISOString();
    const expiresAtIso = new Date(
      now.getTime() + this.config.voicemail.downloadTokenTtlDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    const { rawToken, tokenHash } = generateVoicemailDownloadToken(this.config.actionTokens.secret);
    this.repo.insertVoicemailDownloadToken({
      tokenHash,
      callId,
      filePath: audio.relativePath,
      mimeType: audio.mimeType,
      expiresAtIso,
      nowIso,
    });

    return `${this.config.publicBaseUrl}/voicemails/${encodeURIComponent(rawToken)}`;
  }

  private createActionLinks(
    callId: string,
    e164: string,
    now: Date,
  ): EmailActionLinks {
    const nowIso = now.toISOString();
    const expiresAtIso = new Date(
      now.getTime() + this.config.actionTokens.ttlDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    const makeLink = (action: ApprovalActionType): string => {
      const { rawToken, tokenHash } = generateActionToken(this.config.actionTokens.secret);
      this.repo.insertApprovalAction({
        tokenHash,
        callId,
        e164,
        action,
        expiresAtIso,
        nowIso,
      });
      return `${this.config.publicBaseUrl}/actions/${encodeURIComponent(rawToken)}`;
    };

    return {
      approvePermanentUrl: makeLink("approve_permanent"),
      approve7dUrl: makeLink("approve_7d"),
      blockSpamUrl: makeLink("block_spam"),
    };
  }
}

function parseBreakdown(raw: string | null): readonly ScoreBreakdownItem[] {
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

function formatGermanTimestamp(date: Date, timezone: string): string {
  const formatted = new Intl.DateTimeFormat("de-DE", {
    timeZone: timezone,
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
  return `${formatted} (${timezone})`;
}
