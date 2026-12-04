import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import type { SpamfilterRepository } from "../db/repositories.js";
import type { NotificationDispatcher } from "../notifications/dispatcher.js";
import {
  extractBlock100Prefix,
  extractCompanyStem,
  normalizePhoneNumber,
  type NormalizedPhone,
} from "../phone/normalize.js";
import type { PhoneBlockClient } from "../spam/phoneblock-client.js";
import { evaluateSpamScore, type ScoringResult } from "../spam/scorer.js";
import { assertNever } from "../utils/exhaustive.js";
import type { StoredVoicemailAudio, VoicemailAudioService } from "../voicemail/audio.js";
import type { FritzCallMonitorEvent } from "./callmonitor.js";
import type { FritzPhonebookSyncService } from "./phonebook-sync.js";
import type { FritzCallListEntry, FritzTamMessage, FritzTr064Api } from "./tr064-client.js";

const LAST_CALL_LIST_ID_KEY = "fritz_last_processed_call_id";

interface ActiveCallMonitorConnection {
  readonly callId: string;
  readonly direction: "in" | "out";
  readonly fromRaw: string;
  readonly toRaw: string;
  connected: boolean;
}

export interface FritzCompanionCoordinatorOptions {
  readonly config: AppConfig;
  readonly repo: SpamfilterRepository;
  readonly tr064: FritzTr064Api;
  readonly phoneBlock: PhoneBlockClient;
  readonly phonebookSync: FritzPhonebookSyncService;
  readonly audioService: VoicemailAudioService;
  readonly dispatcher: NotificationDispatcher;
  readonly logger: Logger;
  readonly nowFn?: () => Date;
}

export class FritzCompanionCoordinator {
  private readonly config: AppConfig;
  private readonly repo: SpamfilterRepository;
  private readonly tr064: FritzTr064Api;
  private readonly phoneBlock: PhoneBlockClient;
  private readonly phonebookSync: FritzPhonebookSyncService;
  private readonly audioService: VoicemailAudioService;
  private readonly dispatcher: NotificationDispatcher;
  private readonly logger: Logger;
  private readonly nowFn: () => Date;
  private readonly activeConnections = new Map<string, ActiveCallMonitorConnection>();

  public constructor(options: FritzCompanionCoordinatorOptions) {
    this.config = options.config;
    this.repo = options.repo;
    this.tr064 = options.tr064;
    this.phoneBlock = options.phoneBlock;
    this.phonebookSync = options.phonebookSync;
    this.audioService = options.audioService;
    this.dispatcher = options.dispatcher;
    this.logger = options.logger;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  public async handleCallMonitorEvent(event: FritzCallMonitorEvent): Promise<void> {
    switch (event.kind) {
      case "RING": {
        if (!this.matchesPilotNumber(event.called)) {
          return;
        }
        const callId = `cm-${event.connectionId}-${this.nowFn().getTime()}`;
        this.activeConnections.set(event.connectionId, {
          callId,
          direction: "in",
          fromRaw: event.caller,
          toRaw: event.called,
          connected: false,
        });
        await this.evaluateAndRecordInboundCall({
          callId,
          fromRaw: event.caller,
          toRaw: event.called,
          hangupType: null,
          durationSec: null,
          fromScreeningTam: false,
        });
        return;
      }

      case "CALL": {
        if (!this.matchesPilotNumber(event.caller)) {
          return;
        }
        const callId = `cm-out-${event.connectionId}-${this.nowFn().getTime()}`;
        this.activeConnections.set(event.connectionId, {
          callId,
          direction: "out",
          fromRaw: event.caller,
          toRaw: event.called,
          connected: false,
        });
        await this.handleOutboundCall(callId, event.caller, event.called);
        return;
      }

      case "CONNECT": {
        const active = this.activeConnections.get(event.connectionId);
        if (active) {
          active.connected = true;
        }
        return;
      }

      case "DISCONNECT": {
        const active = this.activeConnections.get(event.connectionId);
        if (!active) {
          return;
        }
        this.activeConnections.delete(event.connectionId);
        const hangupType = active.connected ? "accepted" : "missed";
        this.repo.updateCallHangup(
          active.callId,
          hangupType,
          event.durationSec,
          this.nowFn().toISOString(),
        );
        return;
      }

      default:
        assertNever(event, "FritzCompanionCoordinator.handleCallMonitorEvent");
    }
  }

  public async pollTamMessages(): Promise<number> {
    const tamIndex = this.config.fritz.tamIndex;
    const messages = await this.tr064.getTamMessageList(tamIndex);
    let processedCount = 0;

    for (const message of messages) {
      if (this.repo.hasProcessedTamMessage(tamIndex, message.index)) {
        continue;
      }
      if (message.called && !this.matchesPilotNumber(message.called)) {
        continue;
      }

      await this.processTamMessage(tamIndex, message);
      processedCount += 1;
    }

    return processedCount;
  }

  public async pollCallList(): Promise<number> {
    const entries = await this.tr064.getCallList({ days: 2, max: 100 });
    const lastProcessedId = Number.parseInt(
      this.repo.getSyncState(LAST_CALL_LIST_ID_KEY) ?? "0",
      10,
    );

    const sorted = [...entries].sort(
      (a, b) => (Number.parseInt(a.id, 10) || 0) - (Number.parseInt(b.id, 10) || 0),
    );

    let maxSeenId = Number.isNaN(lastProcessedId) ? 0 : lastProcessedId;
    let processed = 0;

    for (const entry of sorted) {
      const numericId = Number.parseInt(entry.id, 10) || 0;
      if (numericId <= maxSeenId) {
        continue;
      }

      await this.processCallListEntry(entry);
      if (numericId > maxSeenId) {
        maxSeenId = numericId;
      }
      processed += 1;
    }

    if (maxSeenId > (Number.isNaN(lastProcessedId) ? 0 : lastProcessedId)) {
      this.repo.setSyncState(
        LAST_CALL_LIST_ID_KEY,
        String(maxSeenId),
        this.nowFn().toISOString(),
      );
    }

    return processed;
  }

  private async processCallListEntry(entry: FritzCallListEntry): Promise<void> {
    const callId = `fritz-call-${entry.id}`;

    // Type 3 = outgoing call -> 14-day callback auto-whitelist
    if (entry.type === 3) {
      const ownNumber = entry.callerNumber || entry.caller;
      const targetNumber = entry.called || entry.calledNumber;
      if (!this.matchesPilotNumber(ownNumber)) {
        return;
      }
      await this.handleOutboundCall(callId, ownNumber, targetNumber);
      return;
    }

    // Type 1 = incoming accepted, 2 = missed, 10 = rejected/blocked
    if (entry.type !== 1 && entry.type !== 2 && entry.type !== 10) {
      return;
    }

    const calledNumber = entry.calledNumber || entry.called;
    if (!this.matchesPilotNumber(calledNumber)) {
      return;
    }

    const hangupType =
      entry.type === 1 ? "accepted" : entry.type === 10 ? "blocked" : "missed";

    await this.evaluateAndRecordInboundCall({
      callId,
      fromRaw: entry.caller,
      toRaw: calledNumber,
      hangupType,
      durationSec: entry.durationSec,
      fromScreeningTam: false,
    });
  }

  private async processTamMessage(tamIndex: number, message: FritzTamMessage): Promise<void> {
    const nowIso = this.nowFn().toISOString();
    const callId = `fritz-tam-${tamIndex}-${message.index}`;
    const fromRaw = message.number || "anonymous";
    const toRaw = message.called || this.config.fritz.pilotNumberNational;

    let storedAudio: StoredVoicemailAudio | null = null;
    if (message.path) {
      try {
        const downloaded = await this.tr064.downloadTamAudio(message.path, message.sid);
        storedAudio = await this.audioService.storeVoicemail({
          callId,
          audioBuffer: downloaded.buffer,
          contentType: downloaded.contentType,
          fallbackDurationSec: message.durationSec,
        });
      } catch (err: unknown) {
        this.logger.warn(
          { err, tamIndex, messageIndex: message.index },
          "Could not download FRITZ!Box TAM audio; continuing with metadata notification",
        );
      }
    }

    await this.evaluateAndRecordInboundCall({
      callId,
      fromRaw,
      toRaw,
      hangupType: "voicemail",
      durationSec: storedAudio ? Math.round(storedAudio.durationSec) : message.durationSec,
      fromScreeningTam: true,
    });

    await this.dispatcher.dispatchScreeningVoicemail({
      callId,
      audio: storedAudio,
    });

    this.repo.markTamMessageProcessed(tamIndex, message.index, callId, nowIso);
  }

  private async evaluateAndRecordInboundCall(input: {
    readonly callId: string;
    readonly fromRaw: string;
    readonly toRaw: string;
    readonly hangupType: string | null;
    readonly durationSec: number | null;
    readonly fromScreeningTam: boolean;
  }): Promise<ScoringResult> {
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const normalized = normalizePhoneNumber(input.fromRaw, "DE");

    const { fromE164, block100Prefix, result } = await this.scorePhone(normalized, now);

    // If the call actually landed on the FRITZ!Box Screening-AB (TAM 0) in Modus B or via
    // CardDAV, record a voicemail decision while keeping the transparent score & breakdown.
    const storedDecision =
      input.fromScreeningTam &&
      result.decision !== "voicemail_blacklist" &&
      result.decision !== "voicemail_spam"
        ? "voicemail_spam"
        : result.decision;

    this.repo.upsertCallEvent({
      callId: input.callId,
      fromRaw: input.fromRaw,
      fromE164,
      block100Prefix,
      toNumber: input.toRaw,
      direction: "in",
      spamScore: result.score,
      scoreBreakdownJson: JSON.stringify(result.breakdown),
      decision: storedDecision,
      nowIso,
    });

    if (input.hangupType !== null && input.durationSec !== null) {
      this.repo.updateCallHangup(input.callId, input.hangupType, input.durationSec, nowIso);
    }

    if (
      fromE164 !== null &&
      (result.decision === "voicemail_spam" || result.decision === "voicemail_blacklist")
    ) {
      await this.phonebookSync.syncLearnedSpamCaller(fromE164, result.score);
    }

    return result;
  }

  private async handleOutboundCall(
    callId: string,
    fromRaw: string,
    toRaw: string,
  ): Promise<void> {
    const now = this.nowFn();
    const nowIso = now.toISOString();
    const normalizedTarget = normalizePhoneNumber(toRaw, "DE");

    this.repo.upsertCallEvent({
      callId,
      fromRaw,
      fromE164: normalizedTarget.kind === "valid" ? normalizedTarget.e164 : null,
      block100Prefix: null,
      toNumber: toRaw,
      direction: "out",
      spamScore: null,
      scoreBreakdownJson: null,
      decision: "outbound",
      nowIso,
    });

    if (normalizedTarget.kind !== "valid") {
      return;
    }

    const expiresAtIso = new Date(
      now.getTime() + this.config.scoring.outboundWhitelistDays * 24 * 60 * 60 * 1000,
    ).toISOString();

    const changed = this.repo.upsertOutboundTempWhitelist(
      normalizedTarget.e164,
      expiresAtIso,
      nowIso,
    );

    if (changed) {
      await this.phonebookSync.onOverrideChanged(
        normalizedTarget.e164,
        "whitelisted_temp",
        `Rückruf-Freigabe ${normalizedTarget.e164}`,
      );
      this.logger.info(
        { targetE164: normalizedTarget.e164, expiresAtIso },
        "Applied 14-day outbound callback whitelist and synced to FRITZ!Box",
      );
    }
  }

  private async scorePhone(
    normalized: NormalizedPhone,
    now: Date,
  ): Promise<{
    readonly fromE164: string | null;
    readonly block100Prefix: string | null;
    readonly result: ScoringResult;
  }> {
    const nowIso = now.toISOString();

    if (normalized.kind !== "valid") {
      const result = evaluateSpamScore({
        normalizedPhone: normalized,
        googleContactName: null,
        hasMatchingCompanyStem: false,
        activeOverride: null,
        phoneBlock: null,
        history: {
          shortOrAbortedIn24h: 0,
          distinctBlock100CallersIn7d: 0,
          hasPriorAcceptedLongCall: false,
        },
        now,
        timezone: this.config.timezone,
        scoringConfig: this.config.scoring,
      });
      return { fromE164: null, block100Prefix: null, result };
    }

    const fromE164 = normalized.e164;
    const block100Prefix = extractBlock100Prefix(fromE164);
    const activeOverride = this.repo.getActiveOverride(fromE164, nowIso);
    const googleContact = this.repo.findGoogleContactByE164(fromE164);

    let phoneBlockResult = null;
    let hasMatchingCompanyStem = false;
    let history = {
      shortOrAbortedIn24h: 0,
      distinctBlock100CallersIn7d: 0,
      hasPriorAcceptedLongCall: false,
    };

    if (!activeOverride && !googleContact) {
      const stem = extractCompanyStem(fromE164);
      hasMatchingCompanyStem = stem !== null && this.repo.hasGoogleContactWithCompanyStem(stem);
      history = this.repo.getCallHistoryStats(fromE164, block100Prefix, now);
      phoneBlockResult = await this.phoneBlock.lookup(fromE164);
    }

    const result = evaluateSpamScore({
      normalizedPhone: normalized,
      googleContactName: googleContact?.display_name ?? null,
      hasMatchingCompanyStem,
      activeOverride,
      phoneBlock: phoneBlockResult,
      history,
      now,
      timezone: this.config.timezone,
      scoringConfig: this.config.scoring,
    });

    return { fromE164, block100Prefix, result };
  }

  private matchesPilotNumber(rawCandidate: string): boolean {
    const trimmed = rawCandidate.trim();
    if (!trimmed) {
      return false;
    }

    const normalized = normalizePhoneNumber(trimmed, "DE");
    if (normalized.kind === "valid") {
      return normalized.e164 === this.config.fritz.pilotNumberE164;
    }

    const digitsOnly = trimmed.replace(/\D/g, "");
    const pilotDigits = this.config.fritz.pilotNumberNational.replace(/\D/g, "");
    return digitsOnly.length >= 6 && pilotDigits.endsWith(digitsOnly);
  }
}
