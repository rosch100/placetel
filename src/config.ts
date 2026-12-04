import { z } from "zod";
import { normalizePhoneNumber } from "./phone/normalize.js";

const booleanFromEnv = z
  .union([z.boolean(), z.string()])
  .transform((val) => {
    if (typeof val === "boolean") {
      return val;
    }
    const normalized = val.trim().toLowerCase();
    return normalized === "true" || normalized === "1" || normalized === "yes";
  });

const envSchema = z.object({
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("0.0.0.0"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
  PUBLIC_BASE_URL: z.string().url().transform((u) => u.replace(/\/+$/, "")),
  SQLITE_PATH: z.string().min(1).default("./data/spamfilter.db"),
  TIMEZONE: z.string().min(1).default("Europe/Berlin"),

  // Placetel PROFI
  PLACETEL_API_KEY: z.string().min(1),
  PLACETEL_API_BASE_URL: z
    .string()
    .url()
    .default("https://api.placetel.de/v2")
    .transform((u) => u.replace(/\/+$/, "")),
  PLACETEL_WEBHOOK_SECRET: z.string().min(1),
  PILOT_NUMBER: z.string().min(3),
  NORMAL_ROUTING_PLAN_ID: z.coerce.number().int().positive(),
  SCREENING_PROMPT_ID: z.coerce.number().int().positive(),
  VOICEMAIL_AS_ATTACHMENT: booleanFromEnv.default(true),
  VOICEMAIL_FETCH_DELAY_MS: z.coerce.number().int().min(0).max(60_000).default(8_000),

  // Spam-Scoring (score_threshold)
  SPAM_THRESHOLD: z.coerce.number().int().min(1).max(100).default(40),
  HIGH_SPAM_THRESHOLD: z.coerce.number().int().min(1).max(100).default(75),
  SILENT_HIGH_SPAM_WITHOUT_VOICEMAIL: booleanFromEnv.default(true),
  ALLOWED_COUNTRIES: z
    .string()
    .default("DE,AT,CH")
    .transform((raw) =>
      raw
        .split(",")
        .map((c) => c.trim().toUpperCase())
        .filter((c) => c.length === 2),
    ),
  OUTBOUND_WHITELIST_DAYS: z.coerce.number().int().min(1).max(365).default(14),
  NIGHT_WINDOW_ENABLED: booleanFromEnv.default(true),
  NIGHT_WINDOW_START_HOUR: z.coerce.number().int().min(0).max(23).default(21),
  NIGHT_WINDOW_END_HOUR: z.coerce.number().int().min(0).max(23).default(7),

  // PhoneBlock
  PHONEBLOCK_API_TOKEN: z.string().min(1),
  PHONEBLOCK_BASE_URL: z
    .string()
    .url()
    .default("https://phoneblock.net/phoneblock/api")
    .transform((u) => u.replace(/\/+$/, "")),
  PHONEBLOCK_TIMEOUT_MS: z.coerce.number().int().min(50).max(2_000).default(300),
  PHONEBLOCK_CACHE_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),

  // Google Contacts (read-only)
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_REFRESH_TOKEN: z.string().min(1),
  GOOGLE_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1_440).default(15),
  GOOGLE_FULL_RECONCILE_DAYS: z.coerce.number().int().min(1).max(30).default(7),

  // Slack
  SLACK_BOT_TOKEN: z.string().min(1),
  SLACK_SIGNING_SECRET: z.string().min(1),
  SLACK_CHANNEL_ID: z.string().min(1),
  SLACK_API_BASE_URL: z
    .string()
    .url()
    .default("https://slack.com/api")
    .transform((u) => u.replace(/\/+$/, "")),

  // E-Mail (SMTP)
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: booleanFromEnv.default(false),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASS: z.string().optional().default(""),
  NOTIFY_EMAIL_FROM: z.string().min(3),
  NOTIFY_EMAIL_TO: z.string().min(3),

  // Action Tokens
  ACTION_TOKEN_SECRET: z.string().min(32),
  ACTION_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
});

export interface AppConfig {
  readonly port: number;
  readonly host: string;
  readonly logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  readonly nodeEnv: "development" | "test" | "production";
  readonly publicBaseUrl: string;
  readonly sqlitePath: string;
  readonly timezone: string;
  readonly placetel: {
    readonly apiKey: string;
    readonly apiBaseUrl: string;
    readonly webhookSecret: string;
    readonly pilotNumberE164: string;
    readonly pilotNumberNational: string;
    readonly normalRoutingPlanId: number;
    readonly screeningPromptId: number;
    readonly voicemailAsAttachment: boolean;
    readonly voicemailFetchDelayMs: number;
  };
  readonly scoring: {
    readonly spamThreshold: number;
    readonly highSpamThreshold: number;
    readonly silentHighSpamWithoutVoicemail: boolean;
    readonly allowedCountries: readonly string[];
    readonly outboundWhitelistDays: number;
    readonly nightWindowEnabled: boolean;
    readonly nightWindowStartHour: number;
    readonly nightWindowEndHour: number;
  };
  readonly phoneblock: {
    readonly apiToken: string;
    readonly baseUrl: string;
    readonly timeoutMs: number;
    readonly cacheTtlHours: number;
  };
  readonly google: {
    readonly clientId: string;
    readonly clientSecret: string;
    readonly refreshToken: string;
    readonly syncIntervalMinutes: number;
    readonly fullReconcileDays: number;
  };
  readonly slack: {
    readonly botToken: string;
    readonly signingSecret: string;
    readonly channelId: string;
    readonly apiBaseUrl: string;
  };
  readonly email: {
    readonly host: string;
    readonly port: number;
    readonly secure: boolean;
    readonly user: string;
    readonly pass: string;
    readonly from: string;
    readonly to: string;
  };
  readonly actionTokens: {
    readonly secret: string;
    readonly ttlDays: number;
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.parse(env);

  const normalizedPilot = normalizePhoneNumber(parsed.PILOT_NUMBER, "DE");
  if (normalizedPilot.kind !== "valid") {
    throw new Error(
      `PILOT_NUMBER "${parsed.PILOT_NUMBER}" konnte nicht als gültige Rufnummer (E.164) geparst werden.`,
    );
  }

  return {
    port: parsed.PORT,
    host: parsed.HOST,
    logLevel: parsed.LOG_LEVEL,
    nodeEnv: parsed.NODE_ENV,
    publicBaseUrl: parsed.PUBLIC_BASE_URL,
    sqlitePath: parsed.SQLITE_PATH,
    timezone: parsed.TIMEZONE,
    placetel: {
      apiKey: parsed.PLACETEL_API_KEY,
      apiBaseUrl: parsed.PLACETEL_API_BASE_URL,
      webhookSecret: parsed.PLACETEL_WEBHOOK_SECRET,
      pilotNumberE164: normalizedPilot.e164,
      pilotNumberNational: normalizedPilot.national,
      normalRoutingPlanId: parsed.NORMAL_ROUTING_PLAN_ID,
      screeningPromptId: parsed.SCREENING_PROMPT_ID,
      voicemailAsAttachment: parsed.VOICEMAIL_AS_ATTACHMENT,
      voicemailFetchDelayMs: parsed.VOICEMAIL_FETCH_DELAY_MS,
    },
    scoring: {
      spamThreshold: parsed.SPAM_THRESHOLD,
      highSpamThreshold: parsed.HIGH_SPAM_THRESHOLD,
      silentHighSpamWithoutVoicemail: parsed.SILENT_HIGH_SPAM_WITHOUT_VOICEMAIL,
      allowedCountries: parsed.ALLOWED_COUNTRIES,
      outboundWhitelistDays: parsed.OUTBOUND_WHITELIST_DAYS,
      nightWindowEnabled: parsed.NIGHT_WINDOW_ENABLED,
      nightWindowStartHour: parsed.NIGHT_WINDOW_START_HOUR,
      nightWindowEndHour: parsed.NIGHT_WINDOW_END_HOUR,
    },
    phoneblock: {
      apiToken: parsed.PHONEBLOCK_API_TOKEN,
      baseUrl: parsed.PHONEBLOCK_BASE_URL,
      timeoutMs: parsed.PHONEBLOCK_TIMEOUT_MS,
      cacheTtlHours: parsed.PHONEBLOCK_CACHE_TTL_HOURS,
    },
    google: {
      clientId: parsed.GOOGLE_CLIENT_ID,
      clientSecret: parsed.GOOGLE_CLIENT_SECRET,
      refreshToken: parsed.GOOGLE_REFRESH_TOKEN,
      syncIntervalMinutes: parsed.GOOGLE_SYNC_INTERVAL_MINUTES,
      fullReconcileDays: parsed.GOOGLE_FULL_RECONCILE_DAYS,
    },
    slack: {
      botToken: parsed.SLACK_BOT_TOKEN,
      signingSecret: parsed.SLACK_SIGNING_SECRET,
      channelId: parsed.SLACK_CHANNEL_ID,
      apiBaseUrl: parsed.SLACK_API_BASE_URL,
    },
    email: {
      host: parsed.SMTP_HOST,
      port: parsed.SMTP_PORT,
      secure: parsed.SMTP_SECURE,
      user: parsed.SMTP_USER,
      pass: parsed.SMTP_PASS,
      from: parsed.NOTIFY_EMAIL_FROM,
      to: parsed.NOTIFY_EMAIL_TO,
    },
    actionTokens: {
      secret: parsed.ACTION_TOKEN_SECRET,
      ttlDays: parsed.ACTION_TOKEN_TTL_DAYS,
    },
  };
}
