import crypto from "node:crypto";
import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import type { SpamfilterRepository } from "../db/repositories.js";

export type PhoneBlockRating =
  | "A_LEGITIMATE"
  | "B_MISSED"
  | "C_PING"
  | "D_POLL"
  | "E_ADVERTISING"
  | "F_GAMBLE"
  | "G_FRAUD";

export interface PhoneBlockResult {
  readonly votes: number;
  readonly votesWildcard: number;
  readonly rating: string | null;
  readonly whiteListed: boolean;
  readonly blackListed: boolean;
  readonly fromCache: boolean;
}

interface PhoneBlockApiPayload {
  readonly votes?: number;
  readonly votesWildcard?: number;
  readonly rating?: string | null;
  readonly whiteListed?: boolean;
  readonly blackListed?: boolean;
}

export function sha1UpperHex(value: string): string {
  return crypto.createHash("sha1").update(value, "utf8").digest("hex").toUpperCase();
}

export interface PhoneBlockClientOptions {
  readonly config: AppConfig["phoneblock"];
  readonly repo: SpamfilterRepository;
  readonly logger: Logger;
  readonly fetchFn?: typeof fetch;
  readonly nowFn?: () => Date;
}

export class PhoneBlockClient {
  private readonly config: AppConfig["phoneblock"];
  private readonly repo: SpamfilterRepository;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => Date;

  public constructor(options: PhoneBlockClientOptions) {
    this.config = options.config;
    this.repo = options.repo;
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? (() => new Date());
  }

  public async lookup(e164: string): Promise<PhoneBlockResult | null> {
    const now = this.nowFn();
    const nowIso = now.toISOString();

    const cached = this.repo.getValidReputationCache(e164, nowIso);
    if (cached) {
      return {
        votes: cached.votes,
        votesWildcard: cached.votes_wildcard,
        rating: cached.rating,
        whiteListed: cached.whitelisted === 1,
        blackListed: cached.blacklisted === 1,
        fromCache: true,
      };
    }

    const url = new URL(`${this.config.baseUrl}/check`);
    url.searchParams.set("sha1", sha1UpperHex(e164));
    if (e164.length > 5) {
      url.searchParams.set("prefix10", sha1UpperHex(e164.slice(0, -1)));
    }
    if (e164.length > 6) {
      url.searchParams.set("prefix100", sha1UpperHex(e164.slice(0, -2)));
    }
    url.searchParams.set("format", "json");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.config.timeoutMs);

    try {
      const response = await this.fetchFn(url.toString(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.config.apiToken}`,
          Accept: "application/json",
          "User-Agent": "placetel-anruf-spamfilter/0.1.0",
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        this.logger.warn(
          { status: response.status },
          "PhoneBlock lookup returned non-OK status; falling back to local signals",
        );
        return null;
      }

      const payload = (await response.json()) as PhoneBlockApiPayload;
      const result: PhoneBlockResult = {
        votes: typeof payload.votes === "number" ? payload.votes : 0,
        votesWildcard: typeof payload.votesWildcard === "number" ? payload.votesWildcard : 0,
        rating: typeof payload.rating === "string" ? payload.rating : null,
        whiteListed: payload.whiteListed === true,
        blackListed: payload.blackListed === true,
        fromCache: false,
      };

      const expiresAtIso = new Date(
        now.getTime() + this.config.cacheTtlHours * 60 * 60 * 1000,
      ).toISOString();

      this.repo.upsertReputationCache({
        e164,
        votes: result.votes,
        votesWildcard: result.votesWildcard,
        rating: result.rating,
        whitelisted: result.whiteListed,
        blacklisted: result.blackListed,
        rawJson: JSON.stringify(payload),
        fetchedAtIso: nowIso,
        expiresAtIso,
      });

      return result;
    } catch (err: unknown) {
      const isAbort = err instanceof Error && err.name === "AbortError";
      this.logger.warn(
        { timeoutMs: this.config.timeoutMs, aborted: isAbort },
        "PhoneBlock lookup timed out or failed; falling back to local signals",
      );
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
