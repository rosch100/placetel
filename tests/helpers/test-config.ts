import os from "node:os";
import path from "node:path";
import type { AppConfig, FritzFilterMode } from "../../src/config.js";

export interface TestConfigOverrides {
  readonly filterMode?: FritzFilterMode;
  readonly fritzHost?: string;
  readonly fritzPort?: number;
  readonly fritzProtocol?: "http" | "https";
  readonly storageDir?: string;
  readonly convertMp3?: boolean;
  readonly managedPhonebookName?: string;
  readonly callMonitorPort?: number;
}

export function createTestConfig(overrides: TestConfigOverrides = {}): AppConfig {
  const filterMode = overrides.filterMode ?? "blocklist_learning";
  return {
    nodeEnv: "test",
    port: 3000,
    host: "127.0.0.1",
    logLevel: "silent",
    timezone: "Europe/Berlin",
    publicBaseUrl: "https://spamfilter.example.de",
    sqlitePath: ":memory:",
    fritz: {
      host: overrides.fritzHost ?? "127.0.0.1",
      tr064Protocol: overrides.fritzProtocol ?? "http",
      tr064Port: overrides.fritzPort ?? 49443,
      allowSelfSignedTls: true,
      username: "spamfilter-bot",
      password: "test-fritz-password",
      filterMode,
      tamIndex: 0,
      managedPhonebookName:
        overrides.managedPhonebookName ??
        (filterMode === "whitelist_first" ? "Whitelist" : "Spam-Blocklist"),
      callMonitorEnabled: false,
      callMonitorPort: overrides.callMonitorPort ?? 1012,
      pollIntervalSec: 15,
      syncRetryIntervalSec: 60,
      pilotNumberNational: "080414390133",
      pilotNumberE164: "+4980414390133",
    },
    voicemail: {
      storageDir: overrides.storageDir ?? path.join(os.tmpdir(), "placetel-test-voicemails"),
      minDurationSec: 2,
      retentionDays: 30,
      downloadTokenTtlDays: 14,
      convertMp3: overrides.convertMp3 ?? false,
    },
    google: {
      clientId: "test-google-client-id",
      clientSecret: "test-google-client-secret",
      refreshToken: "test-google-refresh-token",
      syncIntervalMinutes: 15,
      fullReconcileDays: 7,
    },
    phoneblock: {
      apiToken: "test-phoneblock-token",
      baseUrl: "https://phoneblock.net/phoneblock/api",
      timeoutMs: 300,
      cacheTtlHours: 24,
    },
    scoring: {
      spamThreshold: 40,
      highSpamThreshold: 75,
      silentHighSpamWithoutVoicemail: true,
      outboundWhitelistDays: 14,
      allowedCountries: ["DE", "AT", "CH"],
      nightWindowEnabled: true,
      nightWindowStartHour: 21,
      nightWindowEndHour: 7,
    },
    slack: {
      botToken: "xoxb-test-token",
      signingSecret: "test-slack-signing-secret",
      channelId: "C0123456789",
      apiBaseUrl: "https://slack.com/api",
    },
    email: {
      host: "smtp.example.de",
      port: 587,
      secure: false,
      user: "spamfilter@example.de",
      pass: "smtp-pass",
      from: "Spamfilter <spamfilter@example.de>",
      to: "roland@example.de",
    },
    actionTokens: {
      secret: "0123456789abcdef0123456789abcdef",
      ttlDays: 14,
    },
  };
}

/**
 * Generates a valid 16-bit mono PCM WAV buffer with either silence (amplitude=0)
 * or a 440 Hz tone (amplitude > 0) for audio analysis tests.
 */
export function createSyntheticWavBuffer(input: {
  readonly durationSec: number;
  readonly amplitude: number;
  readonly sampleRate?: number;
}): Buffer {
  const sampleRate = input.sampleRate ?? 8000;
  const numSamples = Math.max(1, Math.floor(sampleRate * input.durationSec));
  const dataSize = numSamples * 2;
  const buffer = Buffer.alloc(44 + dataSize);

  buffer.write("RIFF", 0, "ascii");
  buffer.writeUInt32LE(36 + dataSize, 4);
  buffer.write("WAVE", 8, "ascii");
  buffer.write("fmt ", 12, "ascii");
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20); // PCM
  buffer.writeUInt16LE(1, 22); // mono
  buffer.writeUInt32LE(sampleRate, 24);
  buffer.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buffer.writeUInt16LE(2, 32); // block align
  buffer.writeUInt16LE(16, 34); // bits per sample
  buffer.write("data", 36, "ascii");
  buffer.writeUInt32LE(dataSize, 40);

  for (let i = 0; i < numSamples; i += 1) {
    const sample = Math.round(
      Math.sin((2 * Math.PI * 440 * i) / sampleRate) * input.amplitude * 32767,
    );
    buffer.writeInt16LE(Math.max(-32768, Math.min(32767, sample)), 44 + i * 2);
  }

  return buffer;
}
