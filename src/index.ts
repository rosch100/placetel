import { ApprovalService } from "./approvals/service.js";
import { loadConfig } from "./config.js";
import { openDatabase } from "./db/database.js";
import { SpamfilterRepository } from "./db/repositories.js";
import { FritzCallMonitorClient } from "./fritz/callmonitor.js";
import { FritzCompanionCoordinator } from "./fritz/companion-coordinator.js";
import { FritzPhonebookSyncService } from "./fritz/phonebook-sync.js";
import { FritzTr064Client } from "./fritz/tr064-client.js";
import { GoogleContactsSyncService } from "./google/contacts-sync.js";
import { createLogger } from "./logger.js";
import { NotificationDispatcher } from "./notifications/dispatcher.js";
import { EmailNotifier } from "./notifications/email.js";
import { SlackNotifier } from "./notifications/slack.js";
import { buildServer } from "./server.js";
import { PhoneBlockClient } from "./spam/phoneblock-client.js";
import { VoicemailAudioService } from "./voicemail/audio.js";

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const logger = createLogger(config.logLevel);
  const db = openDatabase(config.sqlitePath);
  const repo = new SpamfilterRepository(db);

  const tr064 = new FritzTr064Client({
    host: config.fritz.host,
    protocol: config.fritz.tr064Protocol,
    port: config.fritz.tr064Port,
    allowSelfSignedTls: config.fritz.allowSelfSignedTls,
    username: config.fritz.username,
    password: config.fritz.password,
    logger,
  });

  const phonebookSync = new FritzPhonebookSyncService({
    tr064,
    repo,
    filterMode: config.fritz.filterMode,
    managedPhonebookName: config.fritz.managedPhonebookName,
    logger,
  });

  const audioService = new VoicemailAudioService({
    storageDir: config.voicemail.storageDir,
    minDurationSec: config.voicemail.minDurationSec,
    retentionDays: config.voicemail.retentionDays,
    convertMp3: config.voicemail.convertMp3,
    logger,
  });

  const phoneBlock = new PhoneBlockClient({
    config: config.phoneblock,
    repo,
    logger,
  });

  const slackNotifier = new SlackNotifier({
    config: config.slack,
    logger,
  });

  const emailNotifier = new EmailNotifier(config.email);

  const dispatcher = new NotificationDispatcher({
    config,
    repo,
    slackNotifier,
    emailNotifier,
    logger,
  });

  const approvalService = new ApprovalService({
    repo,
    tokenSecret: config.actionTokens.secret,
    logger,
    slackUpdater: slackNotifier,
    phonebookSync,
  });

  const coordinator = new FritzCompanionCoordinator({
    config,
    repo,
    tr064,
    phoneBlock,
    phonebookSync,
    audioService,
    dispatcher,
    logger,
  });

  const googleSync = new GoogleContactsSyncService({
    config: config.google,
    repo,
    logger,
  });

  const callMonitor = config.fritz.callMonitorEnabled
    ? new FritzCallMonitorClient({
        host: config.fritz.host,
        port: config.fritz.callMonitorPort,
        logger,
        onEvent: (event) => coordinator.handleCallMonitorEvent(event),
      })
    : null;

  const app = await buildServer({
    config,
    repo,
    approvalService,
    audioService,
    logger,
    isCallMonitorConnected: () => callMonitor?.isConnected() ?? false,
  });

  // Initial Google Contacts sync (non-blocking fail-open if Google is temporarily unreachable)
  try {
    await googleSync.syncNow();
    if (config.fritz.filterMode === "whitelist_first") {
      await phonebookSync.reconcileFullWhitelist();
    }
  } catch (err: unknown) {
    logger.error({ err }, "Initial Google Contacts / Whitelist sync failed; will retry on schedule");
  }
  googleSync.startScheduler();

  if (callMonitor) {
    callMonitor.start();
  }

  let pollInFlight = false;
  const runFritzPoll = async (): Promise<void> => {
    if (pollInFlight) {
      return;
    }
    pollInFlight = true;
    try {
      await coordinator.pollTamMessages();
      await coordinator.pollCallList();
    } catch (err: unknown) {
      logger.warn({ err }, "FRITZ!Box TR-064 polling tick failed; will retry");
    } finally {
      pollInFlight = false;
    }
  };

  let maintenanceInFlight = false;
  const runMaintenance = async (): Promise<void> => {
    if (maintenanceInFlight) {
      return;
    }
    maintenanceInFlight = true;
    try {
      await phonebookSync.cleanupExpiredTempOverrides();
      await phonebookSync.processPendingSyncs();
      if (config.fritz.filterMode === "whitelist_first") {
        await phonebookSync.reconcileFullWhitelist();
      }
      audioService.cleanupExpiredVoicemails(repo, new Date());
    } catch (err: unknown) {
      logger.warn({ err }, "Maintenance / TR-064 retry tick failed");
    } finally {
      maintenanceInFlight = false;
    }
  };

  void runFritzPoll();
  void runMaintenance();

  const pollTimer = setInterval(() => {
    void runFritzPoll();
  }, config.fritz.pollIntervalSec * 1000);
  pollTimer.unref();

  const maintenanceTimer = setInterval(() => {
    void runMaintenance();
  }, config.fritz.syncRetryIntervalSec * 1000);
  maintenanceTimer.unref();

  await app.listen({ port: config.port, host: config.host });
  logger.info(
    {
      host: config.host,
      port: config.port,
      fritzHost: config.fritz.host,
      filterMode: config.fritz.filterMode,
      pilotNumber: config.fritz.pilotNumberNational,
      tamIndex: config.fritz.tamIndex,
      managedPhonebook: config.fritz.managedPhonebookName,
    },
    "FRITZ!Box Placetel FREE Spamfilter Companion started",
  );

  const shutdown = async (signal: string): Promise<void> => {
    logger.info({ signal }, "Shutting down gracefully");
    clearInterval(pollTimer);
    clearInterval(maintenanceTimer);
    googleSync.stopScheduler();
    callMonitor?.stop();
    await app.close();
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
