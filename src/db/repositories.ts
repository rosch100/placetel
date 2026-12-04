import type Database from "better-sqlite3";

export type OverrideStatus = "whitelisted_manual" | "whitelisted_temp" | "blacklisted";

export type CallDecision =
  | "allow_whitelist"
  | "allow_score"
  | "allow_non_pilot"
  | "allow_internal"
  | "voicemail_spam"
  | "voicemail_blacklist"
  | "outbound";

export type ApprovalActionType = "approve_permanent" | "approve_7d" | "block_spam";

export interface GoogleContactRow {
  readonly e164: string;
  readonly resource_name: string;
  readonly display_name: string;
  readonly company_stem: string | null;
  readonly updated_at: string;
}

export interface NumberOverrideRow {
  readonly e164: string;
  readonly status: OverrideStatus;
  readonly source: string;
  readonly note: string | null;
  readonly expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface SpamReputationRow {
  readonly e164: string;
  readonly votes: number;
  readonly votes_wildcard: number;
  readonly rating: string | null;
  readonly whitelisted: number;
  readonly blacklisted: number;
  readonly raw_json: string;
  readonly fetched_at: string;
  readonly expires_at: string;
}

export interface CallEventRow {
  readonly call_id: string;
  readonly from_raw: string;
  readonly from_e164: string | null;
  readonly block100_prefix: string | null;
  readonly to_number: string;
  readonly direction: "in" | "out";
  readonly spam_score: number | null;
  readonly score_breakdown_json: string | null;
  readonly decision: CallDecision;
  readonly hangup_type: string | null;
  readonly duration_sec: number | null;
  readonly voicemail_url: string | null;
  readonly slack_channel: string | null;
  readonly slack_ts: string | null;
  readonly notified_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ApprovalActionRow {
  readonly token_hash: string;
  readonly call_id: string;
  readonly e164: string;
  readonly action: ApprovalActionType;
  readonly expires_at: string;
  readonly consumed_at: string | null;
  readonly consumed_via: string | null;
  readonly created_at: string;
}

export interface GoogleContactEntryInput {
  readonly e164: string;
  readonly resourceName: string;
  readonly displayName: string;
  readonly companyStem: string | null;
}

export interface CallHistoryStats {
  readonly shortOrAbortedIn24h: number;
  readonly distinctBlock100CallersIn7d: number;
  readonly hasPriorAcceptedLongCall: boolean;
}

export class SpamfilterRepository {
  private readonly db: Database.Database;

  public constructor(db: Database.Database) {
    this.db = db;
  }

  // --- Google Contacts Cache ---

  public findGoogleContactByE164(e164: string): GoogleContactRow | null {
    const row = this.db
      .prepare<[string], GoogleContactRow>(
        "SELECT e164, resource_name, display_name, company_stem, updated_at FROM google_contacts_cache WHERE e164 = ?",
      )
      .get(e164);
    return row ?? null;
  }

  public hasGoogleContactWithCompanyStem(stem: string): boolean {
    const row = this.db
      .prepare<[string], { readonly found: number }>(
        "SELECT 1 AS found FROM google_contacts_cache WHERE company_stem = ? LIMIT 1",
      )
      .get(stem);
    return row !== undefined;
  }

  public countGoogleContacts(): number {
    const row = this.db
      .prepare<[], { readonly count: number }>(
        "SELECT COUNT(*) AS count FROM google_contacts_cache",
      )
      .get();
    return row?.count ?? 0;
  }

  public replaceAllGoogleContacts(entries: readonly GoogleContactEntryInput[], nowIso: string): void {
    const tx = this.db.transaction((items: readonly GoogleContactEntryInput[]) => {
      this.db.prepare("DELETE FROM google_contacts_cache").run();
      const insert = this.db.prepare<[string, string, string, string | null, string]>(
        `INSERT INTO google_contacts_cache (e164, resource_name, display_name, company_stem, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(e164) DO UPDATE SET
           resource_name = excluded.resource_name,
           display_name = excluded.display_name,
           company_stem = excluded.company_stem,
           updated_at = excluded.updated_at`,
      );
      for (const item of items) {
        insert.run(item.e164, item.resourceName, item.displayName, item.companyStem, nowIso);
      }
    });
    tx(entries);
  }

  public applyGoogleContactDeltas(
    deletedResourceNames: readonly string[],
    updatedResourceNames: readonly string[],
    entries: readonly GoogleContactEntryInput[],
    nowIso: string,
  ): void {
    const tx = this.db.transaction(() => {
      const deleteByResource = this.db.prepare<[string]>(
        "DELETE FROM google_contacts_cache WHERE resource_name = ?",
      );
      for (const resourceName of deletedResourceNames) {
        deleteByResource.run(resourceName);
      }
      for (const resourceName of updatedResourceNames) {
        deleteByResource.run(resourceName);
      }
      const insert = this.db.prepare<[string, string, string, string | null, string]>(
        `INSERT INTO google_contacts_cache (e164, resource_name, display_name, company_stem, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(e164) DO UPDATE SET
           resource_name = excluded.resource_name,
           display_name = excluded.display_name,
           company_stem = excluded.company_stem,
           updated_at = excluded.updated_at`,
      );
      for (const item of entries) {
        insert.run(item.e164, item.resourceName, item.displayName, item.companyStem, nowIso);
      }
    });
    tx();
  }

  // --- Number Overrides (Whitelist / Blacklist) ---

  public getActiveOverride(e164: string, nowIso: string): NumberOverrideRow | null {
    const row = this.db
      .prepare<[string], NumberOverrideRow>(
        `SELECT e164, status, source, note, expires_at, created_at, updated_at
         FROM number_overrides
         WHERE e164 = ?`,
      )
      .get(e164);

    if (!row) {
      return null;
    }

    if (row.expires_at !== null && row.expires_at <= nowIso) {
      return null;
    }

    return row;
  }

  public upsertOverride(input: {
    readonly e164: string;
    readonly status: OverrideStatus;
    readonly source: string;
    readonly note?: string | null;
    readonly expiresAt?: string | null;
    readonly nowIso: string;
  }): NumberOverrideRow {
    this.db
      .prepare<[string, OverrideStatus, string, string | null, string | null, string, string]>(
        `INSERT INTO number_overrides (e164, status, source, note, expires_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(e164) DO UPDATE SET
           status = excluded.status,
           source = excluded.source,
           note = excluded.note,
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.e164,
        input.status,
        input.source,
        input.note ?? null,
        input.expiresAt ?? null,
        input.nowIso,
        input.nowIso,
      );

    const saved = this.db
      .prepare<[string], NumberOverrideRow>(
        `SELECT e164, status, source, note, expires_at, created_at, updated_at
         FROM number_overrides
         WHERE e164 = ?`,
      )
      .get(input.e164);
    if (!saved) {
      throw new Error(`Failed to read saved override for ${input.e164}`);
    }
    return saved;
  }

  /**
   * Sets a temporary outbound-callback whitelist without downgrading an existing
   * permanent manual whitelist or overriding an explicit blacklist.
   */
  public upsertOutboundTempWhitelist(
    e164: string,
    expiresAtIso: string,
    nowIso: string,
  ): void {
    const existing = this.getActiveOverride(e164, nowIso);
    if (existing?.status === "whitelisted_manual" || existing?.status === "blacklisted") {
      return;
    }
    if (
      existing?.status === "whitelisted_temp" &&
      existing.expires_at !== null &&
      existing.expires_at > expiresAtIso
    ) {
      return;
    }
    this.upsertOverride({
      e164,
      status: "whitelisted_temp",
      source: "outbound_callback",
      note: "Automatisch nach ausgehendem Anruf freigegeben",
      expiresAt: expiresAtIso,
      nowIso,
    });
  }

  // --- Spam Reputation Cache (PhoneBlock) ---

  public getValidReputationCache(e164: string, nowIso: string): SpamReputationRow | null {
    const row = this.db
      .prepare<[string, string], SpamReputationRow>(
        `SELECT e164, votes, votes_wildcard, rating, whitelisted, blacklisted, raw_json, fetched_at, expires_at
         FROM spam_reputation_cache
         WHERE e164 = ? AND expires_at > ?`,
      )
      .get(e164, nowIso);
    return row ?? null;
  }

  public upsertReputationCache(input: {
    readonly e164: string;
    readonly votes: number;
    readonly votesWildcard: number;
    readonly rating: string | null;
    readonly whitelisted: boolean;
    readonly blacklisted: boolean;
    readonly rawJson: string;
    readonly fetchedAtIso: string;
    readonly expiresAtIso: string;
  }): void {
    this.db
      .prepare<[string, number, number, string | null, number, number, string, string, string]>(
        `INSERT INTO spam_reputation_cache
           (e164, votes, votes_wildcard, rating, whitelisted, blacklisted, raw_json, fetched_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(e164) DO UPDATE SET
           votes = excluded.votes,
           votes_wildcard = excluded.votes_wildcard,
           rating = excluded.rating,
           whitelisted = excluded.whitelisted,
           blacklisted = excluded.blacklisted,
           raw_json = excluded.raw_json,
           fetched_at = excluded.fetched_at,
           expires_at = excluded.expires_at`,
      )
      .run(
        input.e164,
        input.votes,
        input.votesWildcard,
        input.rating,
        input.whitelisted ? 1 : 0,
        input.blacklisted ? 1 : 0,
        input.rawJson,
        input.fetchedAtIso,
        input.expiresAtIso,
      );
  }

  // --- Call Events ---

  public upsertCallEvent(input: {
    readonly callId: string;
    readonly fromRaw: string;
    readonly fromE164: string | null;
    readonly block100Prefix: string | null;
    readonly toNumber: string;
    readonly direction: "in" | "out";
    readonly spamScore: number | null;
    readonly scoreBreakdownJson: string | null;
    readonly decision: CallDecision;
    readonly nowIso: string;
  }): void {
    this.db
      .prepare<
        [
          string,
          string,
          string | null,
          string | null,
          string,
          "in" | "out",
          number | null,
          string | null,
          CallDecision,
          string,
          string,
        ]
      >(
        `INSERT INTO call_events
           (call_id, from_raw, from_e164, block100_prefix, to_number, direction, spam_score, score_breakdown_json, decision, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(call_id) DO UPDATE SET
           spam_score = COALESCE(excluded.spam_score, call_events.spam_score),
           score_breakdown_json = COALESCE(excluded.score_breakdown_json, call_events.score_breakdown_json),
           decision = excluded.decision,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.callId,
        input.fromRaw,
        input.fromE164,
        input.block100Prefix,
        input.toNumber,
        input.direction,
        input.spamScore,
        input.scoreBreakdownJson,
        input.decision,
        input.nowIso,
        input.nowIso,
      );
  }

  public getCallEvent(callId: string): CallEventRow | null {
    const row = this.db
      .prepare<[string], CallEventRow>("SELECT * FROM call_events WHERE call_id = ?")
      .get(callId);
    return row ?? null;
  }

  public updateCallHangup(
    callId: string,
    hangupType: string,
    durationSec: number,
    nowIso: string,
  ): void {
    this.db
      .prepare<[string, number, string, string]>(
        `UPDATE call_events
         SET hangup_type = ?, duration_sec = ?, updated_at = ?
         WHERE call_id = ?`,
      )
      .run(hangupType, durationSec, nowIso, callId);
  }

  public updateCallNotificationMetadata(input: {
    readonly callId: string;
    readonly voicemailUrl?: string | null;
    readonly slackChannel?: string | null;
    readonly slackTs?: string | null;
    readonly notifiedAtIso?: string | null;
    readonly nowIso: string;
  }): void {
    this.db
      .prepare<[string | null, string | null, string | null, string | null, string, string]>(
        `UPDATE call_events
         SET voicemail_url = COALESCE(?, voicemail_url),
             slack_channel = COALESCE(?, slack_channel),
             slack_ts = COALESCE(?, slack_ts),
             notified_at = COALESCE(?, notified_at),
             updated_at = ?
         WHERE call_id = ?`,
      )
      .run(
        input.voicemailUrl ?? null,
        input.slackChannel ?? null,
        input.slackTs ?? null,
        input.notifiedAtIso ?? null,
        input.nowIso,
        input.callId,
      );
  }

  public getCallHistoryStats(
    e164: string,
    block100Prefix: string | null,
    now: Date,
  ): CallHistoryStats {
    const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
    const since7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    const shortRow = this.db
      .prepare<[string, string], { readonly count: number }>(
        `SELECT COUNT(*) AS count
         FROM call_events
         WHERE direction = 'in'
           AND from_e164 = ?
           AND created_at >= ?
           AND (
             (duration_sec IS NOT NULL AND duration_sec < 5)
             OR (hangup_type = 'voicemail' AND voicemail_url IS NULL)
             OR hangup_type IN ('missed', 'canceled')
           )`,
      )
      .get(e164, since24h);

    let distinctBlock100CallersIn7d = 0;
    if (block100Prefix !== null) {
      const burstRow = this.db
        .prepare<[string, string], { readonly count: number }>(
          `SELECT COUNT(DISTINCT from_e164) AS count
           FROM call_events
           WHERE direction = 'in'
             AND block100_prefix = ?
             AND from_e164 IS NOT NULL
             AND decision NOT IN ('allow_whitelist', 'allow_internal')
             AND created_at >= ?`,
        )
        .get(block100Prefix, since7d);
      distinctBlock100CallersIn7d = burstRow?.count ?? 0;
    }

    const acceptedRow = this.db
      .prepare<[string], { readonly found: number }>(
        `SELECT 1 AS found
         FROM call_events
         WHERE direction = 'in'
           AND from_e164 = ?
           AND hangup_type = 'accepted'
           AND duration_sec > 30
         LIMIT 1`,
      )
      .get(e164);

    return {
      shortOrAbortedIn24h: shortRow?.count ?? 0,
      distinctBlock100CallersIn7d,
      hasPriorAcceptedLongCall: acceptedRow !== undefined,
    };
  }

  // --- Approval Action Tokens ---

  public insertApprovalAction(input: {
    readonly tokenHash: string;
    readonly callId: string;
    readonly e164: string;
    readonly action: ApprovalActionType;
    readonly expiresAtIso: string;
    readonly nowIso: string;
  }): void {
    this.db
      .prepare<[string, string, string, ApprovalActionType, string, string]>(
        `INSERT INTO approval_actions (token_hash, call_id, e164, action, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tokenHash,
        input.callId,
        input.e164,
        input.action,
        input.expiresAtIso,
        input.nowIso,
      );
  }

  public getApprovalActionByHash(tokenHash: string): ApprovalActionRow | null {
    const row = this.db
      .prepare<[string], ApprovalActionRow>(
        "SELECT * FROM approval_actions WHERE token_hash = ?",
      )
      .get(tokenHash);
    return row ?? null;
  }

  public getConsumedActionForCall(callId: string): ApprovalActionRow | null {
    const row = this.db
      .prepare<[string], ApprovalActionRow>(
        `SELECT * FROM approval_actions
         WHERE call_id = ? AND consumed_at IS NOT NULL
         ORDER BY consumed_at DESC
         LIMIT 1`,
      )
      .get(callId);
    return row ?? null;
  }

  public markAllCallActionsConsumed(
    callId: string,
    consumedVia: string,
    nowIso: string,
  ): void {
    this.db
      .prepare<[string, string, string]>(
        `UPDATE approval_actions
         SET consumed_at = COALESCE(consumed_at, ?),
             consumed_via = COALESCE(consumed_via, ?)
         WHERE call_id = ?`,
      )
      .run(nowIso, consumedVia, callId);
  }

  // --- Sync State ---

  public getSyncState(key: string): string | null {
    const row = this.db
      .prepare<[string], { readonly value: string }>(
        "SELECT value FROM sync_state WHERE key = ?",
      )
      .get(key);
    return row?.value ?? null;
  }

  public setSyncState(key: string, value: string, nowIso: string): void {
    this.db
      .prepare<[string, string, string]>(
        `INSERT INTO sync_state (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`,
      )
      .run(key, value, nowIso);
  }

  public deleteSyncState(key: string): void {
    this.db.prepare<[string]>("DELETE FROM sync_state WHERE key = ?").run(key);
  }
}
