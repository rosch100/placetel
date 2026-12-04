import { z } from "zod";
import { normalizePhoneNumber } from "./phone/normalize.js";

export type FritzFilterMode = "blocklist_learning" | "whitelist_first";

const booleanStringSchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const envSchema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("production"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().min(1).default("0.0.0.0"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  TIMEZONE: z.string().min(1).default("Europe/Berlin"),
  PUBLIC_BASE_URL: z.string().url(),
  SQLITE_PATH: z.string().min(1).default("./data/spamfilter.sqlite"),

  // FRITZ!Box TR-064 & CallMonitor (Placetel FREE Pilot auf 08041 43901 33)
  FRITZ_HOST: z.string().min(1).default("fritz.box"),
  FRITZ_TR064_PROTOCOL: z.enum(["https", "http"]).default("https"),
  FRITZ_TR064_PORT: z.coerce.number().int().min(1).max(65535).default(49443),
  FRITZ_ALLOW_SELF_SIGNED_TLS: booleanStringSchema.default(true),
  FRITZ_USER: z.string().min(1),
  FRITZ_PASSWORD: z.string().min(1),
  FRITZ_FILTER_MODE: z.enum(["blocklist_learning", "whitelist_first"]).default("blocklist_learning"),
  FRITZ_TAM_INDEX: z.coerce.number().int().min(0).max(4).default(0),
  FRITZ_MANAGED_PHONEBOOK_NAME: z.string().min(1).optional(),
  FRITZ_CALLMONITOR_ENABLED: booleanStringSchema.default(true),
  FRITZ_CALLMONITOR_PORT: z.coerce.number().int().min(1).max(65535).default(1012),
  FRITZ_POLL_INTERVAL_SEC: z.coerce.number().int().min(5).max(300).default(15),
  FRITZ_SYNC_RETRY_INTERVAL_SEC: z.coerce.number().int().min(10).max(600).default(60),
  PILOT_NUMBER_NATIONAL: z.string().min(5).default("080414390133"),

  // Lokaler Voicemail-Speicher & Audio-Verarbeitung
  VOICEMAIL_STORAGE_DIR: z.string().min(1).default("./data/voicemails"),
  VOICEMAIL_MIN_DURATION_SEC: z.coerce.number().min(0).max(30).default(2),
  VOICEMAIL_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  VOICEMAIL_DOWNLOAD_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  VOICEMAIL_CONVERT_MP3: booleanStringSchema.default(true),

  // Google Contacts (read-only, local_only)
  GOOGLE_CLIENT_ID: z.string().min(1),
  GOOGLE_CLIENT_SECRET: z.string().min(1),
  GOOGLE_REFRESH_TOKEN: z.string().min(1),
  GOOGLE_SYNC_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  GOOGLE_FULL_RECONCILE_DAYS: z.coerce.number().int().min(1).max(30).default(7),

  // PhoneBlock
  PHONEBLOCK_API_TOKEN: z.string().min(1),
  PHONEBLOCK_BASE_URL: z.string().url().default("https://phoneblock.net/phoneblock/api"),
  PHONEBLOCK_TIMEOUT_MS: z.coerce.number().int().min(50).max(5000).default(1000),
  PHONEBLOCK_CACHE_TTL_HOURS: z.coerce.number().int().min(1).max(168).default(24),

  // Scoring
  SPAM_THRESHOLD: z.coerce.number().int().min(1).max(100).default(40),
  HIGH_SPAM_THRESHOLD: z.coerce.number().int().min(1).max(100).default(75),
  SILENT_HIGH_SPAM_WITHOUT_VOICEMAIL: booleanStringSchema.default(true),
  OUTBOUND_WHITELIST_DAYS: z.coerce.number().int().min(1).max(90).default(14),
  ALLOWED_COUNTRIES: z.string().default("DE,AT,CH"),
  NIGHT_WINDOW_ENABLED: booleanStringSchema.default(true),
  NIGHT_WINDOW_START_HOUR: z.coerce.number().int().min(0).max(23).default(21),
  NIGHT_WINDOW_END_HOUR: z.coerce.number().int().min(0).max(23).default(7),

  // Slack
  SLACK_BOT_TOKEN: z.string().min(1),
  SLACK_SIGNING_SECRET: z.string().min(1),
  SLACK_CHANNEL_ID: z.string().min(1),
  SLACK_API_BASE_URL: z.string().url().default("https://slack.com/api"),

  // E-Mail (SMTP)
  SMTP_HOST: z.string().min(1),
  SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
  SMTP_SECURE: booleanStringSchema.default(false),
  SMTP_USER: z.string().optional(),
  SMTP_PASS: z.string().optional(),
  NOTIFY_EMAIL_FROM: z.string().min(1),
  NOTIFY_EMAIL_TO: z.string().min(1),

  // Action Tokens
  ACTION_TOKEN_SECRET: z.string().min(16),
  ACTION_TOKEN_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(14),
});

export interface AppConfig {
  readonly nodeEnv: "development" | "test" | "production";
  readonly port: number;
  readonly host: string;
  readonly logLevel: "fatal" | "error" | "warn" | "info" | "debug" | "trace" | "silent";
  readonly timezone: string;
  readonly publicBaseUrl: string;
  readonly sqlitePath: string;
  readonly fritz: {
    readonly host: string;
    readonly tr064Protocol: "https" | "http";
    readonly tr064Port: number;
    readonly allowSelfSignedTls: boolean;
    readonly username: string;
    readonly password: string;
    readonly filterMode: FritzFilterMode;
    readonly tamIndex: number;
    readonly managedPhonebookName: string;
    readonly callMonitorEnabled: boolean;
    readonly callMonitorPort: number;
    readonly pollIntervalSec: number;
    readonly syncRetryIntervalSec: number;
    readonly pilotNumberNational: string;
    readonly pilotNumberE164: string;
  };
  readonly voicemail: {
    readonly storageDir: string;
    readonly minDurationSec: number;
    readonly retentionDays: number;
    readonly downloadTokenTtlDays: number;
    readonly convertMp3: boolean;
  };
  readonly google: {
    readonly clientId: string;
    readonly clientSecret: string;
    readonly refreshToken: string;
    readonly syncIntervalMinutes: number;
    readonly fullReconcileDays: number;
  };
  readonly phoneblock: {
    readonly apiToken: string;
    readonly baseUrl: string;
    readonly timeoutMs: number;
    readonly cacheTtlHours: number;
  };
  readonly scoring: {
    readonly spamThreshold: number;
    readonly highSpamThreshold: number;
    readonly silentHighSpamWithoutVoicemail: boolean;
    readonly outboundWhitelistDays: number;
    readonly allowedCountries: readonly string[];
    readonly nightWindowEnabled: boolean;
    readonly nightWindowStartHour: number;
    readonly nightWindowEndHour: number;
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
    readonly user: string | undefined;
    readonly pass: string | undefined;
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
  const normalizedPilot = normalizePhoneNumber(parsed.PILOT_NUMBER_NATIONAL, "DE");
  if (normalizedPilot.kind !== "valid") {
    throw new Error(`Invalid PILOT_NUMBER_NATIONAL: ${parsed.PILOT_NUMBER_NATIONAL}`);
  }

  const defaultPhonebookName =
    parsed.FRITZ_FILTER_MODE === "whitelist_first" ? "Whitelist" : "Spam-Blocklist";

  const allowedCountries = parsed.ALLOWED_COUNTRIES.split(",")
    .map((entry) => entry.trim().toUpperCase())
    .filter((entry) => entry.length > 0);

  return {
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    host: parsed.HOST,
    logLevel: parsed.LOG_LEVEL,
    timezone: parsed.TIMEZONE,
    publicBaseUrl: parsed.PUBLIC_BASE_URL.replace(/\/+$/, ""),
    sqlitePath: parsed.SQLITE_PATH,
    fritz: {
      host: parsed.FRITZ_HOST,
      tr064Protocol: parsed.FRITZ_TR064_PROTOCOL,
      tr064Port: parsed.FRITZ_TR064_PORT,
      allowSelfSignedTls: parsed.FRITZ_ALLOW_SELF_SIGNED_TLS,
      username: parsed.FRITZ_USER,
      password: parsed.FRITZ_PASSWORD,
      filterMode: parsed.FRITZ_FILTER_MODE,
      tamIndex: parsed.FRITZ_TAM_INDEX,
      managedPhonebookName: parsed.FRITZ_MANAGED_PHONEBOOK_NAME ?? defaultPhonebookName,
      callMonitorEnabled: parsed.FRITZ_CALLMONITOR_ENABLED,
      callMonitorPort: parsed.FRITZ_CALLMONITOR_PORT,
      pollIntervalSec: parsed.FRITZ_POLL_INTERVAL_SEC,
      syncRetryIntervalSec: parsed.FRITZ_SYNC_RETRY_INTERVAL_SEC,
      pilotNumberNational: normalizedPilot.national,
      pilotNumberE164: normalizedPilot.e164,
    },
    voicemail: {
      storageDir: parsed.VOICEMAIL_STORAGE_DIR,
      minDurationSec: parsed.VOICEMAIL_MIN_DURATION_SEC,
      retentionDays: parsed.VOICEMAIL_RETENTION_DAYS,
      downloadTokenTtlDays: parsed.VOICEMAIL_DOWNLOAD_TOKEN_TTL_DAYS,
      convertMp3: parsed.VOICEMAIL_CONVERT_MP3,
    },
    google: {
      clientId: parsed.GOOGLE_CLIENT_ID,
      clientSecret: parsed.GOOGLE_CLIENT_SECRET,
      refreshToken: parsed.GOOGLE_REFRESH_TOKEN,
      syncIntervalMinutes: parsed.GOOGLE_SYNC_INTERVAL_MINUTES,
      fullReconcileDays: parsed.GOOGLE_FULL_RECONCILE_DAYS,
    },
    phoneblock: {
      apiToken: parsed.PHONEBLOCK_API_TOKEN,
      baseUrl: parsed.PHONEBLOCK_BASE_URL.replace(/\/+$/, ""),
      timeoutMs: parsed.PHONEBLOCK_TIMEOUT_MS,
      cacheTtlHours: parsed.PHONEBLOCK_CACHE_TTL_HOURS,
    },
    scoring: {
      spamThreshold: parsed.SPAM_THRESHOLD,
      highSpamThreshold: parsed.HIGH_SPAM_THRESHOLD,
      silentHighSpamWithoutVoicemail: parsed.SILENT_HIGH_SPAM_WITHOUT_VOICEMAIL,
      outboundWhitelistDays: parsed.OUTBOUND_WHITELIST_DAYS,
      allowedCountries,
      nightWindowEnabled: parsed.NIGHT_WINDOW_ENABLED,
      nightWindowStartHour: parsed.NIGHT_WINDOW_START_HOUR,
      nightWindowEndHour: parsed.NIGHT_WINDOW_END_HOUR,
    },
    slack: {
      botToken: parsed.SLACK_BOT_TOKEN,
      signingSecret: parsed.SLACK_SIGNING_SECRET,
      channelId: parsed.SLACK_CHANNEL_ID,
      apiBaseUrl: parsed.SLACK_API_BASE_URL.replace(/\/+$/, ""),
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
