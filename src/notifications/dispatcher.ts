import type { Logger } from "pino";
import { generateActionToken } from "../approvals/tokens.js";
import type { AppConfig } from "../config.js";
import type { ApprovalActionType, SpamfilterRepository } from "../db/repositories.js";
import {
  formatPhoneForDisplay,
  normalizePhoneNumber,
  toPlacetelNational,
} from "../phone/normalize.js";
import type { PlacetelApiClient } from "../placetel/api-client.js";
import type { ScoreBreakdownItem } from "../spam/scorer.js";
import type { EmailActionLinks, EmailNotifier } from "./email.js";
import type { SlackNotifier } from "./slack.js";

export interface NotificationDispatcherOptions {
  readonly config: AppConfig;
  readonly repo: SpamfilterRepository;
  readonly placetelApi: PlacetelApiClient;
  readonly slackNotifier: SlackNotifier;
  readonly emailNotifier: EmailNotifier;
  readonly logger: Logger;
  readonly nowFn?: () => Date;
}

export class NotificationDispatcher {
  private readonly config: AppConfig;
  private readonly repo: SpamfilterRepository;
  private readonly placetelApi: PlacetelApiClient;
  private readonly slackNotifier: SlackNotifier;
  private readonly emailNotifier: EmailNotifier;
  private readonly logger: Logger;
  private readonly nowFn: () => Date;
  private readonly pendingJobs = new Set<Promise<void>>();

  public constructor(options: NotificationDispatcherOptions) {
    this.config = options.config;
    this.repo = options.repo;
    this.placetelApi = options.placetelApi;
    this.slackNotifier = options.slackNotifier;
    this.emailNotifier = options.emailNotifier;
    this.logger = options.logger;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  public enqueueVoicemailNotification(callId: string): void {
    const job = this.processVoicemailCall(callId)
      .catch((err: unknown) => {
        this.logger.error({ err, callId }, "Voicemail post-processing failed");
      })
      .finally(() => {
        this.pendingJobs.delete(job);
      });
    this.pendingJobs.add(job);
  }

  public async flush(): Promise<void> {
    await Promise.allSettled([...this.pendingJobs]);
  }

  private async processVoicemailCall(callId: string): Promise<void> {
    const initialCall = this.repo.getCallEvent(callId);
    if (!initialCall || initialCall.notified_at !== null) {
      return;
    }

    // Blacklisted callers are silently routed to voicemail without disturbing the user.
    if (initialCall.decision === "voicemail_blacklist") {
      return;
    }

    if (initialCall.decision !== "voicemail_spam") {
      return;
    }

    if (this.config.placetel.voicemailFetchDelayMs > 0) {
      await delay(this.config.placetel.voicemailFetchDelayMs);
    }

    const call = this.repo.getCallEvent(callId);
    if (!call || call.notified_at !== null) {
      return;
    }

    let voicemailUrl: string | null = call.voicemail_url;
    let voicemailDuration: number | null = call.duration_sec;

    try {
      const dateYmd = formatYmdInTimezone(new Date(call.created_at), this.config.timezone);
      const fromNational = call.from_e164 ? toPlacetelNational(call.from_e164) : undefined;
      const record = await this.placetelApi.findLatestVoicemail({
        dateYmd,
        fromNational,
        toNational: this.config.placetel.pilotNumberNational,
        afterIso: call.created_at,
      });
      if (record) {
        voicemailUrl = record.file_url;
        if (typeof record.duration === "number" && record.duration > 0) {
          voicemailDuration = record.duration;
        }
      }
    } catch (err: unknown) {
      this.logger.warn(
        { err, callId },
        "Could not fetch voicemail file_url from Placetel API; proceeding with notification",
      );
    }

    const spamScore = call.spam_score ?? 0;
    const isHighSpam = spamScore >= this.config.scoring.highSpamThreshold;

    if (
      isHighSpam &&
      this.config.scoring.silentHighSpamWithoutVoicemail &&
      !voicemailUrl
    ) {
      this.logger.info(
        { callId, spamScore },
        "Suppressing notification for high-spam call without voicemail recording",
      );
      this.repo.updateCallNotificationMetadata({
        callId,
        voicemailUrl: null,
        notifiedAtIso: this.nowFn().toISOString(),
        nowIso: this.nowFn().toISOString(),
      });
      return;
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();
    const breakdown = parseBreakdown(call.score_breakdown_json);
    const normalized = normalizePhoneNumber(call.from_e164 ?? call.from_raw, "DE");
    const callerDisplay = formatPhoneForDisplay(normalized);
    const timestampLabel = formatGermanTimestamp(new Date(call.created_at), this.config.timezone);

    const actionLinks = call.from_e164
      ? this.createActionLinks(callId, call.from_e164, now)
      : null;

    const [slackResult, emailResult] = await Promise.allSettled([
      this.slackNotifier.postVoicemailAlert({
        callId,
        callerDisplay,
        callerE164: call.from_e164,
        calledNumber: call.to_number,
        timestampLabel,
        spamScore,
        breakdown,
        voicemailUrl,
        durationSec: voicemailDuration,
      }),
      this.emailNotifier.sendVoicemailAlert({
        callId,
        callerDisplay,
        callerE164: call.from_e164,
        calledNumber: call.to_number,
        timestampLabel,
        spamScore,
        breakdown,
        voicemailUrl,
        durationSec: voicemailDuration,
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
        { err: slackResult.reason, callId },
        "Slack notification failed for voicemail call",
      );
    }

    if (emailResult.status === "rejected") {
      this.logger.error(
        { err: emailResult.reason, callId },
        "E-Mail notification failed for voicemail call",
      );
    }

    this.repo.updateCallNotificationMetadata({
      callId,
      voicemailUrl,
      slackChannel,
      slackTs,
      notifiedAtIso: nowIso,
      nowIso,
    });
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

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function formatYmdInTimezone(date: Date, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const year = parts.find((p) => p.type === "year")?.value ?? "1970";
  const month = parts.find((p) => p.type === "month")?.value ?? "01";
  const day = parts.find((p) => p.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

function formatGermanTimestamp(date: Date, timezone: string): string {
  const formatted = new Intl.DateTimeFormat("de-DE", {
    timeZone: timezone,
    dateStyle: "medium",
    timeStyle: "medium",
  }).format(date);
  return `${formatted} (${timezone})`;
}
