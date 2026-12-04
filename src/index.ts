import { ApprovalService } from "./approvals/service.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import { SpamfilterRepository } from "./db/repositories.js";
import { GoogleContactsSyncService } from "./google/contacts-sync.js";
import { createLogger } from "./logger.js";
import { NotificationDispatcher } from "./notifications/dispatcher.js";
import { EmailNotifier } from "./notifications/email.js";
import { SlackNotifier } from "./notifications/slack.js";
import { PlacetelApiClient } from "./placetel/api-client.js";
import { createServer } from "./server.js";
import { PhoneBlockClient } from "./spam/phoneblock-client.js";

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const db = openDatabase(config.sqlitePath);
  const repo = new SpamfilterRepository(db);

  const placetelApi = new PlacetelApiClient({
    apiKey: config.placetel.apiKey,
    baseUrl: config.placetel.apiBaseUrl,
    logger,
  });

  const phoneBlockClient = new PhoneBlockClient({
    config: config.phoneblock,
    repo,
    logger,
  });

  const slackNotifier = new SlackNotifier({
    config: config.slack,
    logger,
  });

  const emailNotifier = new EmailNotifier(config.email);

  const approvalService = new ApprovalService({
    repo,
    tokenSecret: config.actionTokens.secret,
    logger,
    slackUpdater: slackNotifier,
  });

  const dispatcher = new NotificationDispatcher({
    config,
    repo,
    placetelApi,
    slackNotifier,
    emailNotifier,
    logger,
  });

  const googleSync = new GoogleContactsSyncService({
    config: config.google,
    repo,
    logger,
  });

  const server = createServer({
    config,
    repo,
    phoneBlockClient,
    dispatcher,
    approvalService,
    logger,
  });

  // Trigger initial Google Contacts sync in the background so server startup stays fast.
  void googleSync.syncNow().catch((err: unknown) => {
    logger.error({ err }, "Initial Google Contacts sync failed; retrying on schedule");
  });
  googleSync.startScheduler();

  await server.listen({ port: config.port, host: config.host });
  logger.info(
    {
      port: config.port,
      host: config.host,
      pilotNumber: config.placetel.pilotNumberE164,
      spamThreshold: config.scoring.spamThreshold,
    },
    "Placetel Anruf-Spamfilter gestartet",
  );

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, "Shutting down gracefully");
    googleSync.stopScheduler();
    await server.close();
    await dispatcher.flush();
    db.close();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
}

main().catch((err: unknown) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
