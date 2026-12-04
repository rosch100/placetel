import { Readable } from "node:stream";
import formbody from "@fastify/formbody";
import Fastify, { type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { ApprovalService } from "./approvals/service.js";
import type { AppConfig } from "./config.js";
import type { SpamfilterRepository } from "./db/repositories.js";
import { registerApprovalActionsRoute } from "./routes/approval-actions.js";
import { registerSlackActionsRoute } from "./routes/slack-actions.js";
import { registerVoicemailDownloadRoute } from "./routes/voicemail-download.js";
import type { VoicemailAudioService } from "./voicemail/audio.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export interface BuildServerDeps {
  readonly config: AppConfig;
  readonly repo: SpamfilterRepository;
  readonly approvalService: ApprovalService;
  readonly audioService: VoicemailAudioService;
  readonly logger: Logger;
  readonly isCallMonitorConnected?: () => boolean;
  readonly nowFn?: () => Date;
}

export async function buildServer(deps: BuildServerDeps): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    bodyLimit: 1024 * 1024,
  });

  app.addHook("preParsing", async (request, _reply, payload) => {
    const contentType = request.headers["content-type"] ?? "";
    if (!contentType.includes("application/x-www-form-urlencoded")) {
      return payload;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of payload) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
    }
    const rawBuffer = Buffer.concat(chunks);
    request.rawBody = rawBuffer.toString("utf8");

    return Readable.from(rawBuffer);
  });

  await app.register(formbody);

  app.get("/healthz", () => ({
    ok: true,
    mode: deps.config.fritz.filterMode,
    pilotNumber: deps.config.fritz.pilotNumberNational,
    googleContactsCount: deps.repo.countGoogleContacts(),
    pendingFritzSyncs: deps.repo.listPendingFritzPhonebookLinks().length,
    callMonitorConnected: deps.isCallMonitorConnected ? deps.isCallMonitorConnected() : false,
  }));

  registerSlackActionsRoute(app, {
    signingSecret: deps.config.slack.signingSecret,
    approvalService: deps.approvalService,
    logger: deps.logger,
    nowFn: deps.nowFn,
  });

  registerApprovalActionsRoute(app, {
    approvalService: deps.approvalService,
  });

  registerVoicemailDownloadRoute(app, {
    repo: deps.repo,
    audioService: deps.audioService,
    tokenSecret: deps.config.actionTokens.secret,
    nowFn: deps.nowFn,
  });

  return app;
}
