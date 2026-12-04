import fs from "node:fs";
import path from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { SpamfilterRepository } from "../db/repositories.js";
import type { VoicemailAudioService } from "../voicemail/audio.js";
import { hashVoicemailDownloadToken } from "../voicemail/download-tokens.js";

export interface VoicemailDownloadRouteDeps {
  readonly repo: SpamfilterRepository;
  readonly audioService: VoicemailAudioService;
  readonly tokenSecret: string;
  readonly nowFn?: () => Date;
}

export function registerVoicemailDownloadRoute(
  app: FastifyInstance,
  deps: VoicemailDownloadRouteDeps,
): void {
  const nowFn = deps.nowFn ?? (() => new Date());

  app.get("/voicemails/:token", async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as { readonly token?: string };
    const rawToken = params.token ?? "";
    if (!rawToken) {
      return reply.code(404).send({ error: "Not found" });
    }

    const tokenHash = hashVoicemailDownloadToken(rawToken, deps.tokenSecret);
    const record = deps.repo.getVoicemailDownloadTokenByHash(tokenHash);
    if (!record) {
      return reply.code(404).send({ error: "Voicemail link not found" });
    }

    if (record.expires_at <= nowFn().toISOString()) {
      return reply.code(410).send({ error: "Voicemail link expired" });
    }

    const safeAbsolutePath = deps.audioService.resolveStoredFilePath(record.file_path);
    if (!safeAbsolutePath || !fs.existsSync(safeAbsolutePath)) {
      return reply.code(404).send({ error: "Voicemail audio file no longer available" });
    }

    const filename = path.basename(safeAbsolutePath);
    const content = fs.readFileSync(safeAbsolutePath);
    return reply
      .code(200)
      .header("Content-Type", record.mime_type)
      .header("Cache-Control", "private, no-store")
      .header("Content-Disposition", `inline; filename="${filename}"`)
      .send(content);
  });
}
