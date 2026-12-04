import type { Logger } from "pino";
import type { FritzFilterMode } from "../config.js";
import type {
  FritzListKind,
  OverrideStatus,
  SpamfilterRepository,
} from "../db/repositories.js";
import { toPlacetelNational } from "../phone/normalize.js";
import { assertNever } from "../utils/exhaustive.js";
import type { FritzTr064Api } from "./tr064-client.js";

export interface FritzPhonebookSyncOptions {
  readonly tr064: FritzTr064Api;
  readonly repo: SpamfilterRepository;
  readonly filterMode: FritzFilterMode;
  readonly managedPhonebookName: string;
  readonly logger: Logger;
  readonly nowFn?: () => Date;
}

export interface FritzSyncSummary {
  readonly added: number;
  readonly deleted: number;
  readonly pending: number;
}

export class FritzPhonebookSyncService {
  private readonly tr064: FritzTr064Api;
  private readonly repo: SpamfilterRepository;
  private readonly filterMode: FritzFilterMode;
  private readonly managedPhonebookName: string;
  private readonly logger: Logger;
  private readonly nowFn: () => Date;
  private cachedPhonebookId: number | null = null;

  public constructor(options: FritzPhonebookSyncOptions) {
    this.tr064 = options.tr064;
    this.repo = options.repo;
    this.filterMode = options.filterMode;
    this.managedPhonebookName = options.managedPhonebookName;
    this.logger = options.logger;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  public getListKind(): FritzListKind {
    switch (this.filterMode) {
      case "blocklist_learning":
        return "blocklist";
      case "whitelist_first":
        return "whitelist";
      default:
        return assertNever(this.filterMode, "FritzPhonebookSyncService.getListKind");
    }
  }

  public async resolveManagedPhonebookId(forceRefresh = false): Promise<number> {
    if (this.cachedPhonebookId !== null && !forceRefresh) {
      return this.cachedPhonebookId;
    }

    const found = await this.tr064.findPhonebookByName(this.managedPhonebookName);
    if (!found) {
      throw new Error(
        `FRITZ!Box-Telefonbuch "${this.managedPhonebookName}" nicht gefunden. Bitte in der FRITZ!Box anlegen.`,
      );
    }

    this.cachedPhonebookId = found.id;
    return found.id;
  }

  /**
   * Called after manual approval/blocking (Slack or E-Mail) or automatic outbound callback whitelist.
   */
  public async onOverrideChanged(
    e164: string,
    status: OverrideStatus,
    displayName?: string,
  ): Promise<void> {
    switch (this.filterMode) {
      case "blocklist_learning":
        switch (status) {
          case "blacklisted":
            await this.ensureEntryPresent(e164, displayName ?? `Spam ${e164}`);
            return;
          case "whitelisted_manual":
          case "whitelisted_temp":
            await this.ensureEntryAbsent(e164);
            return;
          default:
            return assertNever(status, "onOverrideChanged.blocklist_learning");
        }

      case "whitelist_first":
        switch (status) {
          case "whitelisted_manual":
          case "whitelisted_temp":
            await this.ensureEntryPresent(e164, displayName ?? `Freigegeben ${e164}`);
            return;
          case "blacklisted":
            await this.ensureEntryAbsent(e164);
            return;
          default:
            return assertNever(status, "onOverrideChanged.whitelist_first");
        }

      default:
        return assertNever(this.filterMode, "onOverrideChanged.filterMode");
    }
  }

  /**
   * In Modus A (blocklist_learning), adds a newly scored spam caller (>= threshold)
   * to the managed FRITZ!Box Spam-Blocklist so subsequent calls go silently to TAM 0.
   */
  public async syncLearnedSpamCaller(e164: string, score: number): Promise<void> {
    if (this.filterMode !== "blocklist_learning") {
      return;
    }
    const nowIso = this.nowFn().toISOString();
    const override = this.repo.getActiveOverride(e164, nowIso);
    if (override?.status === "whitelisted_manual" || override?.status === "whitelisted_temp") {
      return;
    }
    if (this.repo.findGoogleContactByE164(e164) !== null) {
      return;
    }

    await this.ensureEntryPresent(e164, `Spam (Score ${score}) ${e164}`);
  }

  /**
   * Reconciles the complete Whitelist phonebook in Modus B (Google Contacts + active whitelist overrides).
   */
  public async reconcileFullWhitelist(): Promise<FritzSyncSummary> {
    if (this.filterMode !== "whitelist_first") {
      return { added: 0, deleted: 0, pending: this.repo.listPendingFritzPhonebookLinks().length };
    }

    const nowIso = this.nowFn().toISOString();
    const desired = new Map<string, string>();

    for (const contact of this.repo.listAllGoogleContacts()) {
      const override = this.repo.getActiveOverride(contact.e164, nowIso);
      if (override?.status === "blacklisted") {
        continue;
      }
      desired.set(contact.e164, contact.display_name);
    }

    for (const override of this.repo.listActiveWhitelistedOverrides(nowIso)) {
      if (!desired.has(override.e164)) {
        desired.set(override.e164, override.note ?? `Freigegeben ${override.e164}`);
      }
    }

    const existingLinks = this.repo.listFritzPhonebookLinks("whitelist");
    const existingByE164 = new Map(existingLinks.map((link) => [link.e164, link]));

    let added = 0;
    let deleted = 0;

    for (const [e164, label] of desired) {
      const existing = existingByE164.get(e164);
      if (!existing || existing.sync_state !== "synced") {
        await this.ensureEntryPresent(e164, label);
        added += 1;
      }
    }

    for (const link of existingLinks) {
      if (!desired.has(link.e164)) {
        await this.ensureEntryAbsent(link.e164);
        deleted += 1;
      }
    }

    return {
      added,
      deleted,
      pending: this.repo.listPendingFritzPhonebookLinks().length,
    };
  }

  public async cleanupExpiredTempOverrides(): Promise<number> {
    const nowIso = this.nowFn().toISOString();
    const expired = this.repo.listExpiredTempOverrides(nowIso);
    let cleaned = 0;

    for (const item of expired) {
      this.repo.deleteOverride(item.e164);
      cleaned += 1;

      if (
        this.filterMode === "whitelist_first" &&
        this.repo.findGoogleContactByE164(item.e164) === null
      ) {
        await this.ensureEntryAbsent(item.e164);
      }
    }

    if (cleaned > 0) {
      this.logger.info({ cleaned }, "Cleaned up expired temporary whitelist overrides");
    }
    return cleaned;
  }

  public async processPendingSyncs(): Promise<FritzSyncSummary> {
    const pendingLinks = this.repo.listPendingFritzPhonebookLinks();
    let added = 0;
    let deleted = 0;

    for (const link of pendingLinks) {
      switch (link.sync_state) {
        case "pending_add": {
          const ok = await this.ensureEntryPresent(link.e164, link.display_name);
          if (ok) {
            added += 1;
          }
          break;
        }
        case "pending_delete": {
          const ok = await this.ensureEntryAbsent(link.e164);
          if (ok) {
            deleted += 1;
          }
          break;
        }
        case "synced":
          break;
        default:
          assertNever(link.sync_state, "processPendingSyncs");
      }
    }

    return {
      added,
      deleted,
      pending: this.repo.listPendingFritzPhonebookLinks().length,
    };
  }

  public async ensureEntryPresent(e164: string, displayName: string): Promise<boolean> {
    const nowIso = this.nowFn().toISOString();
    const listKind = this.getListKind();
    const existing = this.repo.getFritzPhonebookLink(e164);

    if (existing && existing.list_kind === listKind && existing.sync_state === "synced") {
      return true;
    }

    try {
      const phonebookId = await this.resolveManagedPhonebookId();
      const fritzNumber = toPlacetelNational(e164);
      const entryUid = await this.tr064.setPhonebookEntryUid(phonebookId, {
        uniqueId: existing?.entry_uid ?? undefined,
        realName: displayName.slice(0, 60),
        number: fritzNumber,
      });

      this.repo.upsertFritzPhonebookLink({
        e164,
        phonebookId,
        entryUid,
        listKind,
        syncState: "synced",
        displayName,
        nowIso,
      });

      this.logger.info(
        { e164, phonebookId, entryUid, listKind },
        "Synced entry to FRITZ!Box phonebook via TR-064",
      );
      return true;
    } catch (err: unknown) {
      this.logger.warn(
        { err, e164, listKind },
        "FRITZ!Box TR-064 phonebook add failed; queued for retry",
      );
      this.repo.upsertFritzPhonebookLink({
        e164,
        phonebookId: existing?.phonebook_id ?? this.cachedPhonebookId ?? -1,
        entryUid: existing?.entry_uid ?? null,
        listKind,
        syncState: "pending_add",
        displayName,
        nowIso,
      });
      return false;
    }
  }

  public async ensureEntryAbsent(e164: string): Promise<boolean> {
    const nowIso = this.nowFn().toISOString();
    const existing = this.repo.getFritzPhonebookLink(e164);
    if (!existing) {
      return true;
    }

    if (!existing.entry_uid) {
      this.repo.deleteFritzPhonebookLink(e164);
      return true;
    }

    try {
      const phonebookId =
        existing.phonebook_id >= 0 ? existing.phonebook_id : await this.resolveManagedPhonebookId();
      await this.tr064.deletePhonebookEntryUid(phonebookId, existing.entry_uid);
      this.repo.deleteFritzPhonebookLink(e164);

      this.logger.info(
        { e164, phonebookId, entryUid: existing.entry_uid },
        "Removed entry from FRITZ!Box phonebook via TR-064",
      );
      return true;
    } catch (err: unknown) {
      this.logger.warn(
        { err, e164, entryUid: existing.entry_uid },
        "FRITZ!Box TR-064 phonebook delete failed; queued for retry",
      );
      this.repo.upsertFritzPhonebookLink({
        e164,
        phonebookId: existing.phonebook_id,
        entryUid: existing.entry_uid,
        listKind: existing.list_kind,
        syncState: "pending_delete",
        displayName: existing.display_name,
        nowIso,
      });
      return false;
    }
  }
}
