import type { Logger } from "pino";

export interface PlacetelCallRecord {
  readonly id: number;
  readonly type: "accepted" | "missed" | "voicemail" | "blocked";
  readonly from_number: string;
  readonly to_number: { readonly number?: string; readonly e164?: string } | string;
  readonly duration: number;
  readonly file_url: string | null;
  readonly received_at: string;
  readonly unread: boolean;
}

export interface PlacetelRoutingPlan {
  readonly id: number;
  readonly name: string;
  readonly description: string | null;
  readonly rings_for?: readonly string[];
}

export interface PlacetelPrompt {
  readonly id: number;
  readonly name: string;
  readonly description: string | null;
  readonly text: string | null;
}

export interface PlacetelRoutingObject {
  readonly id: number;
  readonly name: string | null;
  readonly api?: {
    readonly max_retries?: number;
    readonly backup_routing_plan_id?: number;
    readonly prompt_id?: number;
  };
  readonly plan?: {
    readonly id?: number;
  };
}

export interface PlacetelApiClientOptions {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly logger: Logger;
  readonly fetchFn?: typeof fetch;
}

export class PlacetelApiClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly logger: Logger;
  private readonly fetchFn: typeof fetch;

  public constructor(options: PlacetelApiClientOptions) {
    this.apiKey = options.apiKey;
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.logger = options.logger;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  public async findLatestVoicemail(params: {
    readonly dateYmd: string;
    readonly fromNational?: string;
    readonly toNational?: string;
    readonly afterIso?: string;
  }): Promise<PlacetelCallRecord | null> {
    const url = new URL(`${this.baseUrl}/calls`);
    url.searchParams.set("filter[date]", params.dateYmd);
    url.searchParams.set("filter[type]", "voicemail");
    if (params.fromNational) {
      url.searchParams.set("filter[from_number]", params.fromNational);
    }
    if (params.toNational) {
      url.searchParams.set("filter[to_number]", params.toNational);
    }
    url.searchParams.set("per_page", "25");

    const records = await this.requestJson<readonly PlacetelCallRecord[]>(url.toString(), {
      method: "GET",
    });

    const afterMs = params.afterIso ? Date.parse(params.afterIso) - 30_000 : null;
    for (const record of records) {
      if (afterMs !== null && !Number.isNaN(afterMs)) {
        const recMs = Date.parse(record.received_at);
        if (!Number.isNaN(recMs) && recMs < afterMs) {
          continue;
        }
      }
      return record;
    }

    return null;
  }

  public async listRoutingPlans(): Promise<readonly PlacetelRoutingPlan[]> {
    return this.requestJson<readonly PlacetelRoutingPlan[]>(
      `${this.baseUrl}/routing_plans?per_page=100`,
      { method: "GET" },
    );
  }

  public async getRouting(nationalNumberOrId: string): Promise<PlacetelRoutingObject> {
    return this.requestJson<PlacetelRoutingObject>(
      `${this.baseUrl}/routings/${encodeURIComponent(nationalNumberOrId)}`,
      { method: "GET" },
    );
  }

  public async listPrompts(): Promise<readonly PlacetelPrompt[]> {
    return this.requestJson<readonly PlacetelPrompt[]>(
      `${this.baseUrl}/prompts?per_page=100`,
      { method: "GET" },
    );
  }

  public async createPrompt(input: {
    readonly name: string;
    readonly text: string;
    readonly voice?: string;
    readonly description?: string;
  }): Promise<PlacetelPrompt> {
    return this.requestJson<PlacetelPrompt>(`${this.baseUrl}/prompts`, {
      method: "POST",
      body: JSON.stringify({
        name: input.name,
        voice: input.voice ?? "de-DE-Chirp3-HD-Erinome",
        text: input.text,
        description: input.description,
      }),
    });
  }

  public async updateRoutingToExternalApi(input: {
    readonly nationalNumber: string;
    readonly backupRoutingPlanId: number;
    readonly maxRetries?: number;
    readonly notifyExternalApi?: boolean;
  }): Promise<PlacetelRoutingObject> {
    return this.requestJson<PlacetelRoutingObject>(
      `${this.baseUrl}/routings/${encodeURIComponent(input.nationalNumber)}`,
      {
        method: "PUT",
        body: JSON.stringify({
          api: {
            max_retries: input.maxRetries ?? 3,
            backup_routing_plan_id: input.backupRoutingPlanId,
          },
          notify_external_api: input.notifyExternalApi ?? true,
        }),
      },
    );
  }

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const response = await this.fetchFn(url, {
      ...init,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });

    const remaining = response.headers.get("RateLimit-Remaining");
    if (remaining !== null && Number.parseInt(remaining, 10) <= 5) {
      this.logger.warn({ remaining }, "Placetel REST API rate limit running low");
    }

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `Placetel API ${init.method ?? "GET"} ${url} failed (${response.status}): ${errorText.slice(0, 200)}`,
      );
    }

    return (await response.json()) as T;
  }
}
