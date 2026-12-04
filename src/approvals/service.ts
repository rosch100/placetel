import type { Logger } from "pino";
import type {
  ApprovalActionType,
  CallEventRow,
  OverrideStatus,
  SpamfilterRepository,
} from "../db/repositories.js";
import { assertNever } from "../utils/exhaustive.js";
import { hashActionToken } from "./tokens.js";

export type ApprovalChannel = "email" | "slack";

export interface SlackMessageUpdater {
  updateCallDecisionStatus(input: {
    readonly channel: string;
    readonly ts: string;
    readonly call: CallEventRow;
    readonly statusText: string;
  }): Promise<void>;
}

export interface ApprovalPhonebookSyncHook {
  onOverrideChanged(
    e164: string,
    status: OverrideStatus,
    displayName?: string,
  ): Promise<void>;
}

export type ApprovalOutcome =
  | {
      readonly kind: "applied";
      readonly e164: string;
      readonly action: ApprovalActionType;
      readonly overrideStatus: OverrideStatus;
      readonly expiresAt: string | null;
      readonly via: ApprovalChannel;
      readonly statusLabel: string;
    }
  | {
      readonly kind: "already_handled";
      readonly e164: string;
      readonly previousAction: ApprovalActionType;
      readonly handledVia: string;
      readonly handledAt: string;
      readonly statusLabel: string;
    }
  | { readonly kind: "expired" }
  | { readonly kind: "not_found" };

export type TokenPreviewOutcome =
  | {
      readonly kind: "ready";
      readonly e164: string;
      readonly action: ApprovalActionType;
      readonly actionLabel: string;
      readonly callId: string;
      readonly spamScore: number | null;
    }
  | {
      readonly kind: "already_handled";
      readonly e164: string;
      readonly handledVia: string;
      readonly handledAt: string;
      readonly statusLabel: string;
    }
  | { readonly kind: "expired" }
  | { readonly kind: "not_found" };

export function describeApprovalAction(action: ApprovalActionType): string {
  switch (action) {
    case "approve_permanent":
      return "Dauerhaft freigeben (Whitelist)";
    case "approve_7d":
      return "Temporär für 7 Tage freigeben";
    case "block_spam":
      return "Als Spam sperren (Blacklist)";
    default:
      return assertNever(action, "describeApprovalAction");
  }
}

export function describeAppliedStatus(action: ApprovalActionType, via: string): string {
  switch (action) {
    case "approve_permanent":
      return `Dauerhaft freigegeben (Whitelist, via ${via})`;
    case "approve_7d":
      return `Temporär für 7 Tage freigegeben (via ${via})`;
    case "block_spam":
      return `Als Spam gesperrt (Blacklist, via ${via})`;
    default:
      return assertNever(action, "describeAppliedStatus");
  }
}

export function isApprovalActionType(value: string): value is ApprovalActionType {
  return value === "approve_permanent" || value === "approve_7d" || value === "block_spam";
}

export interface ApprovalServiceOptions {
  readonly repo: SpamfilterRepository;
  readonly tokenSecret: string;
  readonly logger: Logger;
  readonly slackUpdater?: SlackMessageUpdater;
  readonly phonebookSync?: ApprovalPhonebookSyncHook;
  readonly nowFn?: () => Date;
}

export class ApprovalService {
  private readonly repo: SpamfilterRepository;
  private readonly tokenSecret: string;
  private readonly logger: Logger;
  private readonly slackUpdater: SlackMessageUpdater | undefined;
  private readonly phonebookSync: ApprovalPhonebookSyncHook | undefined;
  private readonly nowFn: () => Date;

  public constructor(options: ApprovalServiceOptions) {
    this.repo = options.repo;
    this.tokenSecret = options.tokenSecret;
    this.logger = options.logger;
    this.slackUpdater = options.slackUpdater;
    this.phonebookSync = options.phonebookSync;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  public previewEmailToken(rawToken: string): TokenPreviewOutcome {
    const tokenHash = hashActionToken(rawToken, this.tokenSecret);
    const row = this.repo.getApprovalActionByHash(tokenHash);
    if (!row) {
      return { kind: "not_found" };
    }

    const nowIso = this.nowFn().toISOString();
    const consumed = row.consumed_at ? row : this.repo.getConsumedActionForCall(row.call_id);
    if (consumed?.consumed_at) {
      return {
        kind: "already_handled",
        e164: row.e164,
        handledVia: consumed.consumed_via ?? "unbekannt",
        handledAt: consumed.consumed_at,
        statusLabel: describeAppliedStatus(consumed.action, consumed.consumed_via ?? "unbekannt"),
      };
    }

    if (row.expires_at <= nowIso) {
      return { kind: "expired" };
    }

    const call = this.repo.getCallEvent(row.call_id);
    return {
      kind: "ready",
      e164: row.e164,
      action: row.action,
      actionLabel: describeApprovalAction(row.action),
      callId: row.call_id,
      spamScore: call?.spam_score ?? null,
    };
  }

  public async applyEmailToken(rawToken: string): Promise<ApprovalOutcome> {
    const tokenHash = hashActionToken(rawToken, this.tokenSecret);
    const row = this.repo.getApprovalActionByHash(tokenHash);
    if (!row) {
      return { kind: "not_found" };
    }

    const now = this.nowFn();
    const nowIso = now.toISOString();
    const consumed = row.consumed_at ? row : this.repo.getConsumedActionForCall(row.call_id);
    if (consumed?.consumed_at) {
      return {
        kind: "already_handled",
        e164: row.e164,
        previousAction: consumed.action,
        handledVia: consumed.consumed_via ?? "unbekannt",
        handledAt: consumed.consumed_at,
        statusLabel: describeAppliedStatus(consumed.action, consumed.consumed_via ?? "unbekannt"),
      };
    }

    if (row.expires_at <= nowIso) {
      return { kind: "expired" };
    }

    return this.executeApproval({
      callId: row.call_id,
      e164: row.e164,
      action: row.action,
      via: "email",
      now,
      updateSlackMessage: true,
    });
  }

  public async applySlackAction(input: {
    readonly callId: string;
    readonly e164: string;
    readonly action: ApprovalActionType;
  }): Promise<ApprovalOutcome> {
    const call = this.repo.getCallEvent(input.callId);
    if (!call) {
      return { kind: "not_found" };
    }

    const consumed = this.repo.getConsumedActionForCall(input.callId);
    if (consumed?.consumed_at) {
      return {
        kind: "already_handled",
        e164: input.e164,
        previousAction: consumed.action,
        handledVia: consumed.consumed_via ?? "unbekannt",
        handledAt: consumed.consumed_at,
        statusLabel: describeAppliedStatus(consumed.action, consumed.consumed_via ?? "unbekannt"),
      };
    }

    return this.executeApproval({
      callId: input.callId,
      e164: input.e164,
      action: input.action,
      via: "slack",
      now: this.nowFn(),
      updateSlackMessage: true,
    });
  }

  private async executeApproval(input: {
    readonly callId: string;
    readonly e164: string;
    readonly action: ApprovalActionType;
    readonly via: ApprovalChannel;
    readonly now: Date;
    readonly updateSlackMessage: boolean;
  }): Promise<ApprovalOutcome> {
    const nowIso = input.now.toISOString();
    let overrideStatus: OverrideStatus;
    let expiresAt: string | null = null;

    switch (input.action) {
      case "approve_permanent":
        overrideStatus = "whitelisted_manual";
        break;
      case "approve_7d":
        overrideStatus = "whitelisted_temp";
        expiresAt = new Date(input.now.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
        break;
      case "block_spam":
        overrideStatus = "blacklisted";
        break;
      default:
        return assertNever(input.action, "ApprovalService.executeApproval");
    }

    const statusLabel = describeAppliedStatus(input.action, input.via);

    this.repo.upsertOverride({
      e164: input.e164,
      status: overrideStatus,
      source: `manual_${input.via}`,
      note: statusLabel,
      expiresAt,
      nowIso,
    });

    this.repo.markAllCallActionsConsumed(input.callId, input.via, nowIso);

    if (this.phonebookSync) {
      try {
        await this.phonebookSync.onOverrideChanged(input.e164, overrideStatus, statusLabel);
      } catch (err: unknown) {
        this.logger.warn(
          { err, callId: input.callId, e164: input.e164 },
          "Immediate FRITZ!Box TR-064 sync after approval failed; retry scheduled",
        );
      }
    }

    if (input.updateSlackMessage && this.slackUpdater) {
      const call = this.repo.getCallEvent(input.callId);
      if (call?.slack_channel && call.slack_ts) {
        try {
          await this.slackUpdater.updateCallDecisionStatus({
            channel: call.slack_channel,
            ts: call.slack_ts,
            call,
            statusText: statusLabel,
          });
        } catch (err: unknown) {
          this.logger.warn(
            { err, callId: input.callId },
            "Failed to sync approval status back to Slack message",
          );
        }
      }
    }

    this.logger.info(
      {
        callId: input.callId,
        e164: input.e164,
        action: input.action,
        via: input.via,
      },
      "Caller approval action applied",
    );

    return {
      kind: "applied",
      e164: input.e164,
      action: input.action,
      overrideStatus,
      expiresAt,
      via: input.via,
      statusLabel,
    };
  }
}
