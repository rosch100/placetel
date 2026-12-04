import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { Logger } from "pino";
import type { SpamfilterRepository } from "../db/repositories.js";

const execFileAsync = promisify(execFile);

const SILENCE_RMS_THRESHOLD = 0.008;

export interface AudioAnalysisResult {
  readonly durationSec: number;
  readonly rmsAmplitude: number | null;
  readonly hasSpeech: boolean;
}

export interface StoredVoicemailAudio {
  readonly relativePath: string;
  readonly absolutePath: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly durationSec: number;
  readonly hasMessage: boolean;
}

export interface VoicemailAudioServiceOptions {
  readonly storageDir: string;
  readonly minDurationSec: number;
  readonly retentionDays: number;
  readonly convertMp3: boolean;
  readonly logger: Logger;
  readonly transcodeWavToMp3Fn?: (wavPath: string, mp3Path: string) => Promise<void>;
}

/**
 * Inspects a RIFF/WAVE PCM buffer (8-bit or 16-bit) to determine duration and RMS signal level.
 * Returns null if the buffer is not a standard uncompressed PCM WAV file.
 */
export function analyzePcmWavBuffer(buffer: Buffer): {
  readonly durationSec: number;
  readonly rmsAmplitude: number;
} | null {
  if (buffer.length < 44) {
    return null;
  }
  if (buffer.toString("ascii", 0, 4) !== "RIFF" || buffer.toString("ascii", 8, 12) !== "WAVE") {
    return null;
  }

  let offset = 12;
  let audioFormat = 0;
  let numChannels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataOffset = -1;
  let dataSize = 0;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const bodyStart = offset + 8;

    if (chunkId === "fmt " && bodyStart + 16 <= buffer.length) {
      audioFormat = buffer.readUInt16LE(bodyStart);
      numChannels = buffer.readUInt16LE(bodyStart + 2);
      sampleRate = buffer.readUInt32LE(bodyStart + 4);
      bitsPerSample = buffer.readUInt16LE(bodyStart + 14);
    } else if (chunkId === "data") {
      dataOffset = bodyStart;
      dataSize = Math.min(chunkSize, buffer.length - bodyStart);
      break;
    }

    offset = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (
    audioFormat !== 1 ||
    numChannels <= 0 ||
    sampleRate <= 0 ||
    (bitsPerSample !== 8 && bitsPerSample !== 16) ||
    dataOffset < 0 ||
    dataSize <= 0
  ) {
    return null;
  }

  const bytesPerSample = bitsPerSample / 8;
  const totalSamples = Math.floor(dataSize / bytesPerSample);
  if (totalSamples <= 0) {
    return { durationSec: 0, rmsAmplitude: 0 };
  }

  const durationSec = totalSamples / (sampleRate * numChannels);
  let sumSquares = 0;
  const stride = Math.max(1, Math.floor(totalSamples / 16_000));
  let sampledCount = 0;

  for (let i = 0; i < totalSamples; i += stride) {
    const bytePos = dataOffset + i * bytesPerSample;
    let normalizedSample = 0;
    if (bitsPerSample === 16) {
      normalizedSample = buffer.readInt16LE(bytePos) / 32768;
    } else {
      normalizedSample = (buffer.readUInt8(bytePos) - 128) / 128;
    }
    sumSquares += normalizedSample * normalizedSample;
    sampledCount += 1;
  }

  const rmsAmplitude = sampledCount > 0 ? Math.sqrt(sumSquares / sampledCount) : 0;
  return { durationSec, rmsAmplitude };
}

export function resolveSafeStoragePath(storageDir: string, relativePath: string): string | null {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.includes("\0")) {
    return null;
  }
  const base = path.resolve(storageDir);
  const resolved = path.resolve(base, relativePath);
  if (resolved !== base && !resolved.startsWith(`${base}${path.sep}`)) {
    return null;
  }
  return resolved;
}

export function sanitizeCallFileStem(callId: string): string {
  const cleaned = callId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return cleaned.length > 0 ? cleaned : "voicemail";
}

export class VoicemailAudioService {
  private readonly storageDir: string;
  private readonly minDurationSec: number;
  private readonly retentionDays: number;
  private readonly convertMp3: boolean;
  private readonly logger: Logger;
  private readonly transcodeWavToMp3Fn: (wavPath: string, mp3Path: string) => Promise<void>;

  public constructor(options: VoicemailAudioServiceOptions) {
    this.storageDir = path.resolve(options.storageDir);
    this.minDurationSec = options.minDurationSec;
    this.retentionDays = options.retentionDays;
    this.convertMp3 = options.convertMp3;
    this.logger = options.logger;
    this.transcodeWavToMp3Fn = options.transcodeWavToMp3Fn ?? defaultTranscodeWavToMp3;
  }

  public analyzeAudio(
    buffer: Buffer,
    fallbackDurationSec: number,
  ): AudioAnalysisResult {
    const wav = analyzePcmWavBuffer(buffer);
    if (wav) {
      const hasSpeech =
        wav.durationSec >= this.minDurationSec && wav.rmsAmplitude >= SILENCE_RMS_THRESHOLD;
      return {
        durationSec: Math.round(wav.durationSec * 10) / 10,
        rmsAmplitude: wav.rmsAmplitude,
        hasSpeech,
      };
    }

    // Non-PCM or already-encoded audio (e.g. MP3/G.711 from FRITZ!Box): fall back to duration & size check.
    const hasSpeech = fallbackDurationSec >= this.minDurationSec && buffer.length >= 2048;
    return {
      durationSec: fallbackDurationSec,
      rmsAmplitude: null,
      hasSpeech,
    };
  }

  public async storeVoicemail(input: {
    readonly callId: string;
    readonly audioBuffer: Buffer;
    readonly contentType: string;
    readonly fallbackDurationSec: number;
  }): Promise<StoredVoicemailAudio> {
    fs.mkdirSync(this.storageDir, { recursive: true });

    const analysis = this.analyzeAudio(input.audioBuffer, input.fallbackDurationSec);
    const stem = sanitizeCallFileStem(input.callId);
    const isAlreadyMp3 =
      input.contentType.includes("mpeg") || input.contentType.includes("mp3");

    if (isAlreadyMp3) {
      const filename = `${stem}.mp3`;
      const absolutePath = path.join(this.storageDir, filename);
      fs.writeFileSync(absolutePath, input.audioBuffer);
      return {
        relativePath: filename,
        absolutePath,
        filename,
        mimeType: "audio/mpeg",
        durationSec: analysis.durationSec,
        hasMessage: analysis.hasSpeech,
      };
    }

    const wavFilename = `${stem}.wav`;
    const wavPath = path.join(this.storageDir, wavFilename);
    fs.writeFileSync(wavPath, input.audioBuffer);

    if (this.convertMp3) {
      const mp3Filename = `${stem}.mp3`;
      const mp3Path = path.join(this.storageDir, mp3Filename);
      try {
        await this.transcodeWavToMp3Fn(wavPath, mp3Path);
        if (fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 0) {
          safeUnlink(wavPath);
          return {
            relativePath: mp3Filename,
            absolutePath: mp3Path,
            filename: mp3Filename,
            mimeType: "audio/mpeg",
            durationSec: analysis.durationSec,
            hasMessage: analysis.hasSpeech,
          };
        }
      } catch (err: unknown) {
        this.logger.warn(
          { err, callId: input.callId },
          "MP3 transcoding failed; keeping original WAV voicemail file",
        );
      }
    }

    return {
      relativePath: wavFilename,
      absolutePath: wavPath,
      filename: wavFilename,
      mimeType: "audio/wav",
      durationSec: analysis.durationSec,
      hasMessage: analysis.hasSpeech,
    };
  }

  public resolveStoredFilePath(relativePath: string): string | null {
    return resolveSafeStoragePath(this.storageDir, relativePath);
  }

  public cleanupExpiredVoicemails(repo: SpamfilterRepository, now: Date): number {
    const cutoffIso = new Date(
      now.getTime() - this.retentionDays * 24 * 60 * 60 * 1000,
    ).toISOString();
    const nowIso = now.toISOString();

    const oldCalls = repo.listCallEventsWithOldVoicemails(cutoffIso);
    let deletedFiles = 0;

    for (const call of oldCalls) {
      if (call.voicemail_path) {
        const safePath = this.resolveStoredFilePath(call.voicemail_path);
        if (safePath && safeUnlink(safePath)) {
          deletedFiles += 1;
        }
      }
      repo.clearCallVoicemailPath(call.call_id, nowIso);
    }

    repo.deleteExpiredVoicemailTokens(nowIso);

    if (deletedFiles > 0) {
      this.logger.info({ deletedFiles, retentionDays: this.retentionDays }, "Cleaned up expired voicemail files");
    }
    return deletedFiles;
  }
}

async function defaultTranscodeWavToMp3(wavPath: string, mp3Path: string): Promise<void> {
  await execFileAsync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-i", wavPath, "-codec:a", "libmp3lame", "-b:a", "64k", mp3Path],
    { timeout: 15_000 },
  );
}

function safeUnlink(filePath: string): boolean {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
