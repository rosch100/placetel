import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { ApprovalService } from "./approvals/service.js";
import type { AppConfig } from "./config.js";
import type { SpamfilterRepository } from "./db/repositories.js";
import type { NotificationDispatcher } from "./notifications/dispatcher.js";
import { registerApprovalActionsRoute } from "./routes/approval-actions.js";
import { registerPlacetelWebhookRoute } from "./routes/placetel-webhook.js";
import { registerSlackActionsRoute } from "./routes/slack-actions.js";
import type { PhoneBlockClient } from "./spam/phoneblock-client.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export interface ServerDeps {
  readonly config: AppConfig;
  readonly repo: SpamfilterRepository;
  readonly phoneBlockClient: PhoneBlockClient;
  readonly dispatcher: NotificationDispatcher;
  readonly approvalService: ApprovalService;
  readonly logger: Logger;
  readonly nowFn?: () => Date;
}

export function createServer(deps: ServerDeps): FastifyInstance {
  const loggerInstance: FastifyBaseLogger = deps.logger;
  const app = Fastify({
    loggerInstance,
  });

  // Preserve exact UTF-8 raw body for HMAC verification on Placetel & Slack webhooks.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (req, body, done) => {
      const raw = typeof body === "string" ? body : body.toString("utf8");
      req.rawBody = raw;
      const parsed: Record<string, string> = {};
      for (const [key, value] of new URLSearchParams(raw).entries()) {
        parsed[key] = value;
      }
      done(null, parsed);
    },
  );

  app.get("/healthz", () => {
    const contactCount = deps.repo.countGoogleContacts();
    const lastSync = deps.repo.getSyncState("google_contacts_last_full_sync");
    return {
      status: "ok",
      pilotNumber: deps.config.placetel.pilotNumberE164,
      googleContactsCached: contactCount,
      lastGoogleFullSync: lastSync,
    };
  });

  registerPlacetelWebhookRoute(app, {
    config: deps.config,
    repo: deps.repo,
    phoneBlockClient: deps.phoneBlockClient,
    dispatcher: deps.dispatcher,
    logger: deps.logger,
    nowFn: deps.nowFn,
  });

  registerSlackActionsRoute(app, {
    signingSecret: deps.config.slack.signingSecret,
    approvalService: deps.approvalService,
    logger: deps.logger,
    nowFn: deps.nowFn,
  });

  registerApprovalActionsRoute(app, {
    approvalService: deps.approvalService,
  });

  return app;
}
