import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import type { GoogleContactEntryInput, SpamfilterRepository } from "../db/repositories.js";
import { extractCompanyStem, normalizePhoneNumber } from "../phone/normalize.js";

const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_CONNECTIONS_URL = "https://people.googleapis.com/v1/people/me/connections";
const SYNC_TOKEN_KEY = "google_contacts_sync_token";
const LAST_FULL_SYNC_KEY = "google_contacts_last_full_sync";

interface GoogleTokenResponse {
  readonly access_token: string;
  readonly expires_in: number;
  readonly token_type: string;
}

interface GooglePerson {
  readonly resourceName?: string;
  readonly metadata?: {
    readonly deleted?: boolean;
  };
  readonly names?: ReadonlyArray<{
    readonly displayName?: string;
  }>;
  readonly phoneNumbers?: ReadonlyArray<{
    readonly value?: string;
  }>;
}

interface GoogleConnectionsResponse {
  readonly connections?: readonly GooglePerson[];
  readonly nextPageToken?: string;
  readonly nextSyncToken?: string;
}

export interface GoogleSyncResult {
  readonly mode: "full" | "incremental";
  readonly fetchedPeople: number;
  readonly indexedNumbers: number;
  readonly deletedPeople: number;
}

export interface GoogleContactsSyncOptions {
  readonly config: AppConfig["google"];
  readonly repo: SpamfilterRepository;
  readonly logger: Logger;
  readonly fetchFn?: typeof fetch;
  readonly tokenUrl?: string;
  readonly connectionsUrl?: string;
  readonly nowFn?: () => Date;
}

export class GoogleContactsSyncService {
  private readonly config: AppConfig["google"];
  private readonly repo: SpamfilterRepository;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly tokenUrl: string;
  private readonly connectionsUrl: string;
  private readonly nowFn: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private syncInFlight: Promise<GoogleSyncResult> | null = null;

  public constructor(options: GoogleContactsSyncOptions) {
    this.config = options.config;
    this.repo = options.repo;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.tokenUrl = options.tokenUrl ?? GOOGLE_TOKEN_URL;
    this.connectionsUrl = options.connectionsUrl ?? GOOGLE_CONNECTIONS_URL;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  public startScheduler(): void {
    if (this.timer) {
      return;
    }
    const intervalMs = this.config.syncIntervalMinutes * 60 * 1000;
    this.timer = setInterval(() => {
      void this.syncNow().catch((err: unknown) => {
        this.logger.error({ err }, "Scheduled Google Contacts sync failed");
      });
    }, intervalMs);
    this.timer.unref();
  }

  public stopScheduler(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  public async syncNow(forceFull = false): Promise<GoogleSyncResult> {
    if (this.syncInFlight) {
      return this.syncInFlight;
    }

    const promise = this.runSync(forceFull).finally(() => {
      this.syncInFlight = null;
    });
    this.syncInFlight = promise;
    return promise;
  }

  private async runSync(forceFull: boolean): Promise<GoogleSyncResult> {
    const accessToken = await this.fetchAccessToken();
    const syncToken = forceFull ? null : this.repo.getSyncState(SYNC_TOKEN_KEY);
    const shouldFullReconcile = this.isFullReconcileDue();

    if (!syncToken || shouldFullReconcile) {
      return this.performFullSync(accessToken);
    }

    try {
      return await this.performIncrementalSync(accessToken, syncToken);
    } catch (err: unknown) {
      if (err instanceof ExpiredSyncTokenError) {
        this.logger.warn("Google People API syncToken expired (HTTP 410), falling back to full sync");
        this.repo.deleteSyncState(SYNC_TOKEN_KEY);
        return this.performFullSync(accessToken);
      }
      throw err;
    }
  }

  private isFullReconcileDue(): boolean {
    const lastFull = this.repo.getSyncState(LAST_FULL_SYNC_KEY);
    if (!lastFull) {
      return true;
    }
    const lastFullMs = Date.parse(lastFull);
    if (Number.isNaN(lastFullMs)) {
      return true;
    }
    const maxAgeMs = this.config.fullReconcileDays * 24 * 60 * 60 * 1000;
    return this.nowFn().getTime() - lastFullMs >= maxAgeMs;
  }

  private async fetchAccessToken(): Promise<string> {
    const body = new URLSearchParams({
      client_id: this.config.clientId,
      client_secret: this.config.clientSecret,
      refresh_token: this.config.refreshToken,
      grant_type: "refresh_token",
    });

    const response = await this.fetchFn(this.tokenUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });

    if (!response.ok) {
      throw new Error(`Google OAuth token refresh failed with status ${response.status}`);
    }

    const data = (await response.json()) as Partial<GoogleTokenResponse>;
    if (!data.access_token) {
      throw new Error("Google OAuth token response missing access_token");
    }
    return data.access_token;
  }

  private async performFullSync(accessToken: string): Promise<GoogleSyncResult> {
    const allPeople: GooglePerson[] = [];
    let pageToken: string | undefined;
    let nextSyncToken: string | undefined;

    do {
      const url = new URL(this.connectionsUrl);
      url.searchParams.set("personFields", "names,phoneNumbers,metadata");
      url.searchParams.set("pageSize", "1000");
      url.searchParams.set("requestSyncToken", "true");
      if (pageToken) {
        url.searchParams.set("pageToken", pageToken);
      }

      const page = await this.fetchConnectionsPage(url.toString(), accessToken);
      if (page.connections) {
        allPeople.push(...page.connections);
      }
      pageToken = page.nextPageToken;
      if (page.nextSyncToken) {
        nextSyncToken = page.nextSyncToken;
      }
    } while (pageToken);

    const entries = extractContactEntries(allPeople);
    const nowIso = this.nowFn().toISOString();
    this.repo.replaceAllGoogleContacts(entries, nowIso);
    this.repo.setSyncState(LAST_FULL_SYNC_KEY, nowIso, nowIso);
    if (nextSyncToken) {
      this.repo.setSyncState(SYNC_TOKEN_KEY, nextSyncToken, nowIso);
    }

    this.logger.info(
      { mode: "full", fetchedPeople: allPeople.length, indexedNumbers: entries.length },
      "Google Contacts full sync completed",
    );

    return {
      mode: "full",
      fetchedPeople: allPeople.length,
      indexedNumbers: entries.length,
      deletedPeople: 0,
    };
  }

  private async performIncrementalSync(
    accessToken: string,
    syncToken: string,
  ): Promise<GoogleSyncResult> {
    const changedPeople: GooglePerson[] = [];
    let pageToken: string | undefined;
    let nextSyncToken: string | undefined;

    do {
      const url = new URL(this.connectionsUrl);
      url.searchParams.set("personFields", "names,phoneNumbers,metadata");
      url.searchParams.set("pageSize", "1000");
      url.searchParams.set("syncToken", syncToken);
      if (pageToken) {
        url.searchParams.set("pageToken", pageToken);
      }

      const page = await this.fetchConnectionsPage(url.toString(), accessToken);
      if (page.connections) {
        changedPeople.push(...page.connections);
      }
      pageToken = page.nextPageToken;
      if (page.nextSyncToken) {
        nextSyncToken = page.nextSyncToken;
      }
    } while (pageToken);

    const deletedResourceNames: string[] = [];
    const updatedPeople: GooglePerson[] = [];
    for (const person of changedPeople) {
      if (!person.resourceName) {
        continue;
      }
      if (person.metadata?.deleted) {
        deletedResourceNames.push(person.resourceName);
      } else {
        updatedPeople.push(person);
      }
    }

    const updatedResourceNames = updatedPeople
      .map((p) => p.resourceName)
      .filter((r): r is string => Boolean(r));
    const entries = extractContactEntries(updatedPeople);
    const nowIso = this.nowFn().toISOString();

    this.repo.applyGoogleContactDeltas(
      deletedResourceNames,
      updatedResourceNames,
      entries,
      nowIso,
    );
    if (nextSyncToken) {
      this.repo.setSyncState(SYNC_TOKEN_KEY, nextSyncToken, nowIso);
    }

    this.logger.info(
      {
        mode: "incremental",
        fetchedPeople: changedPeople.length,
        indexedNumbers: entries.length,
        deletedPeople: deletedResourceNames.length,
      },
      "Google Contacts incremental sync completed",
    );

    return {
      mode: "incremental",
      fetchedPeople: changedPeople.length,
      indexedNumbers: entries.length,
      deletedPeople: deletedResourceNames.length,
    };
  }

  private async fetchConnectionsPage(
    url: string,
    accessToken: string,
  ): Promise<GoogleConnectionsResponse> {
    const response = await this.fetchFn(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        Accept: "application/json",
      },
    });

    if (response.status === 410) {
      throw new ExpiredSyncTokenError();
    }

    if (!response.ok) {
      throw new Error(`Google People API request failed with status ${response.status}`);
    }

    return (await response.json()) as GoogleConnectionsResponse;
  }
}

class ExpiredSyncTokenError extends Error {
  public constructor() {
    super("Google People API syncToken expired");
    this.name = "ExpiredSyncTokenError";
  }
}

export function extractContactEntries(people: readonly GooglePerson[]): GoogleContactEntryInput[] {
  const results: GoogleContactEntryInput[] = [];
  for (const person of people) {
    if (!person.resourceName || person.metadata?.deleted) {
      continue;
    }
    const displayName = person.names?.[0]?.displayName?.trim() || "Unbenannter Kontakt";
    for (const phone of person.phoneNumbers ?? []) {
      if (!phone.value) {
        continue;
      }
      const normalized = normalizePhoneNumber(phone.value, "DE");
      if (normalized.kind === "valid") {
        results.push({
          e164: normalized.e164,
          resourceName: person.resourceName,
          displayName,
          companyStem: extractCompanyStem(normalized.e164),
        });
      }
    }
  }
  return results;
}
