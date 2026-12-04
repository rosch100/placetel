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

export type FritzListKind = "blocklist" | "whitelist";
export type FritzLinkSyncState = "synced" | "pending_add" | "pending_delete";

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
  readonly voicemail_path: string | null;
  readonly voicemail_mime: string | null;
  readonly has_voicemail_message: number;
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

export interface FritzPhonebookLinkRow {
  readonly e164: string;
  readonly phonebook_id: number;
  readonly entry_uid: string | null;
  readonly list_kind: FritzListKind;
  readonly sync_state: FritzLinkSyncState;
  readonly display_name: string;
  readonly updated_at: string;
}

export interface VoicemailDownloadTokenRow {
  readonly token_hash: string;
  readonly call_id: string;
  readonly file_path: string;
  readonly mime_type: string;
  readonly expires_at: string;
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

  public findGoogleContactByE164(e164: string): GoogleContactRow | null {
    const row = this.db
      .prepare<[string], GoogleContactRow>(
        "SELECT e164, resource_name, display_name, company_stem, updated_at FROM google_contacts_cache WHERE e164 = ?",
      )
      .get(e164);
    return row ?? null;
  }

  public listAllGoogleContacts(): readonly GoogleContactRow[] {
    return this.db
      .prepare<[], GoogleContactRow>(
        "SELECT e164, resource_name, display_name, company_stem, updated_at FROM google_contacts_cache ORDER BY e164 ASC",
      )
      .all();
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

  public listActiveWhitelistedOverrides(nowIso: string): readonly NumberOverrideRow[] {
    return this.db
      .prepare<[string], NumberOverrideRow>(
        `SELECT e164, status, source, note, expires_at, created_at, updated_at
         FROM number_overrides
         WHERE status IN ('whitelisted_manual', 'whitelisted_temp')
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY e164 ASC`,
      )
      .all(nowIso);
  }

  public listExpiredTempOverrides(nowIso: string): readonly NumberOverrideRow[] {
    return this.db
      .prepare<[string], NumberOverrideRow>(
        `SELECT e164, status, source, note, expires_at, created_at, updated_at
         FROM number_overrides
         WHERE status = 'whitelisted_temp'
           AND expires_at IS NOT NULL
           AND expires_at <= ?`,
      )
      .all(nowIso);
  }

  public deleteOverride(e164: string): void {
    this.db.prepare<[string]>("DELETE FROM number_overrides WHERE e164 = ?").run(e164);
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

  public upsertOutboundTempWhitelist(
    e164: string,
    expiresAtIso: string,
    nowIso: string,
  ): boolean {
    const existing = this.getActiveOverride(e164, nowIso);
    if (existing?.status === "whitelisted_manual" || existing?.status === "blacklisted") {
      return false;
    }
    if (
      existing?.status === "whitelisted_temp" &&
      existing.expires_at !== null &&
      existing.expires_at > expiresAtIso
    ) {
      return false;
    }
    this.upsertOverride({
      e164,
      status: "whitelisted_temp",
      source: "outbound_callback",
      note: "Automatisch nach ausgehendem Anruf freigegeben",
      expiresAt: expiresAtIso,
      nowIso,
    });
    return true;
  }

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
    readonly voicemailPath?: string | null;
    readonly voicemailMime?: string | null;
    readonly hasVoicemailMessage?: boolean;
    readonly slackChannel?: string | null;
    readonly slackTs?: string | null;
    readonly notifiedAtIso?: string | null;
    readonly nowIso: string;
  }): void {
    this.db
      .prepare<
        [
          string | null,
          string | null,
          string | null,
          number | null,
          string | null,
          string | null,
          string | null,
          string,
          string,
        ]
      >(
        `UPDATE call_events
         SET voicemail_url = COALESCE(?, voicemail_url),
             voicemail_path = COALESCE(?, voicemail_path),
             voicemail_mime = COALESCE(?, voicemail_mime),
             has_voicemail_message = COALESCE(?, has_voicemail_message),
             slack_channel = COALESCE(?, slack_channel),
             slack_ts = COALESCE(?, slack_ts),
             notified_at = COALESCE(?, notified_at),
             updated_at = ?
         WHERE call_id = ?`,
      )
      .run(
        input.voicemailUrl ?? null,
        input.voicemailPath ?? null,
        input.voicemailMime ?? null,
        input.hasVoicemailMessage === undefined ? null : input.hasVoicemailMessage ? 1 : 0,
        input.slackChannel ?? null,
        input.slackTs ?? null,
        input.notifiedAtIso ?? null,
        input.nowIso,
        input.callId,
      );
  }

  public listCallEventsWithOldVoicemails(cutoffIso: string): readonly CallEventRow[] {
    return this.db
      .prepare<[string], CallEventRow>(
        `SELECT * FROM call_events
         WHERE voicemail_path IS NOT NULL AND created_at < ?`,
      )
      .all(cutoffIso);
  }

  public clearCallVoicemailPath(callId: string, nowIso: string): void {
    this.db
      .prepare<[string, string]>(
        `UPDATE call_events SET voicemail_path = NULL, updated_at = ? WHERE call_id = ?`,
      )
      .run(nowIso, callId);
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
             OR (hangup_type = 'voicemail' AND has_voicemail_message = 0 AND voicemail_url IS NULL)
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

  public getFritzPhonebookLink(e164: string): FritzPhonebookLinkRow | null {
    const row = this.db
      .prepare<[string], FritzPhonebookLinkRow>(
        "SELECT * FROM fritz_phonebook_links WHERE e164 = ?",
      )
      .get(e164);
    return row ?? null;
  }

  public listFritzPhonebookLinks(listKind: FritzListKind): readonly FritzPhonebookLinkRow[] {
    return this.db
      .prepare<[FritzListKind], FritzPhonebookLinkRow>(
        "SELECT * FROM fritz_phonebook_links WHERE list_kind = ? ORDER BY e164 ASC",
      )
      .all(listKind);
  }

  public listPendingFritzPhonebookLinks(): readonly FritzPhonebookLinkRow[] {
    return this.db
      .prepare<[], FritzPhonebookLinkRow>(
        "SELECT * FROM fritz_phonebook_links WHERE sync_state != 'synced' ORDER BY updated_at ASC",
      )
      .all();
  }

  public upsertFritzPhonebookLink(input: {
    readonly e164: string;
    readonly phonebookId: number;
    readonly entryUid: string | null;
    readonly listKind: FritzListKind;
    readonly syncState: FritzLinkSyncState;
    readonly displayName: string;
    readonly nowIso: string;
  }): void {
    this.db
      .prepare<
        [string, number, string | null, FritzListKind, FritzLinkSyncState, string, string]
      >(
        `INSERT INTO fritz_phonebook_links
           (e164, phonebook_id, entry_uid, list_kind, sync_state, display_name, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(e164) DO UPDATE SET
           phonebook_id = excluded.phonebook_id,
           entry_uid = COALESCE(excluded.entry_uid, fritz_phonebook_links.entry_uid),
           list_kind = excluded.list_kind,
           sync_state = excluded.sync_state,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.e164,
        input.phonebookId,
        input.entryUid,
        input.listKind,
        input.syncState,
        input.displayName,
        input.nowIso,
      );
  }

  public deleteFritzPhonebookLink(e164: string): void {
    this.db.prepare<[string]>("DELETE FROM fritz_phonebook_links WHERE e164 = ?").run(e164);
  }

  public hasProcessedTamMessage(tamIndex: number, messageIndex: number): boolean {
    const row = this.db
      .prepare<[number, number], { readonly found: number }>(
        "SELECT 1 AS found FROM processed_fritz_tam_messages WHERE tam_index = ? AND message_index = ? LIMIT 1",
      )
      .get(tamIndex, messageIndex);
    return row !== undefined;
  }

  public markTamMessageProcessed(
    tamIndex: number,
    messageIndex: number,
    callId: string,
    nowIso: string,
  ): void {
    this.db
      .prepare<[number, number, string, string]>(
        `INSERT OR IGNORE INTO processed_fritz_tam_messages
           (tam_index, message_index, call_id, processed_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(tamIndex, messageIndex, callId, nowIso);
  }

  public insertVoicemailDownloadToken(input: {
    readonly tokenHash: string;
    readonly callId: string;
    readonly filePath: string;
    readonly mimeType: string;
    readonly expiresAtIso: string;
    readonly nowIso: string;
  }): void {
    this.db
      .prepare<[string, string, string, string, string, string]>(
        `INSERT INTO voicemail_download_tokens
           (token_hash, call_id, file_path, mime_type, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.tokenHash,
        input.callId,
        input.filePath,
        input.mimeType,
        input.expiresAtIso,
        input.nowIso,
      );
  }

  public getVoicemailDownloadTokenByHash(tokenHash: string): VoicemailDownloadTokenRow | null {
    const row = this.db
      .prepare<[string], VoicemailDownloadTokenRow>(
        "SELECT * FROM voicemail_download_tokens WHERE token_hash = ?",
      )
      .get(tokenHash);
    return row ?? null;
  }

  public deleteExpiredVoicemailTokens(nowIso: string): number {
    const res = this.db
      .prepare<[string]>("DELETE FROM voicemail_download_tokens WHERE expires_at <= ?")
      .run(nowIso);
    return res.changes;
  }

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
