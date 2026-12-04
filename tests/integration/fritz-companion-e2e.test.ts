import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalService } from "../../src/approvals/service.js";
import { openDatabase } from "../../src/db/database.js";
import { SpamfilterRepository } from "../../src/db/repositories.js";
import { FritzCallMonitorClient } from "../../src/fritz/callmonitor.js";
import { FritzCompanionCoordinator } from "../../src/fritz/companion-coordinator.js";
import { FritzPhonebookSyncService } from "../../src/fritz/phonebook-sync.js";
import {
  decodeXmlEntities,
  escapeXml,
  FritzTr064Client,
} from "../../src/fritz/tr064-client.js";
import { createLogger } from "../../src/logger.js";
import { NotificationDispatcher } from "../../src/notifications/dispatcher.js";
import {
  EmailNotifier,
  type EmailVoicemailAttachment,
  type MailSender,
} from "../../src/notifications/email.js";
import { computeSlackSignature, SlackNotifier } from "../../src/notifications/slack.js";
import { buildServer } from "../../src/server.js";
import { PhoneBlockClient } from "../../src/spam/phoneblock-client.js";
import { VoicemailAudioService } from "../../src/voicemail/audio.js";
import { createSyntheticWavBuffer, createTestConfig } from "../helpers/test-config.js";

interface MockPhonebookEntry {
  uid: string;
  realName: string;
  number: string;
}

interface MockTamRecord {
  index: number;
  called: string;
  number: string;
  durationRaw: string;
  audio: Buffer;
}

interface MockFritzServerHandle {
  readonly port: number;
  readonly phonebooks: Map<number, { name: string; entries: Map<string, MockPhonebookEntry> }>;
  readonly tamMessages: MockTamRecord[];
  failTr064: boolean;
  digestChallengeCount: number;
  close(): Promise<void>;
}

async function startMockFritzTr064Server(
  phonebookNames: ReadonlyArray<{ readonly id: number; readonly name: string }>,
): Promise<MockFritzServerHandle> {
  const phonebooks = new Map<number, { name: string; entries: Map<string, MockPhonebookEntry> }>();
  for (const pb of phonebookNames) {
    phonebooks.set(pb.id, { name: pb.name, entries: new Map() });
  }
  const tamMessages: MockTamRecord[] = [];
  let nextUid = 100;

  const state: {
    failTr064: boolean;
    digestChallengeCount: number;
  } = {
    failTr064: false,
    digestChallengeCount: 0,
  };

  let port = 0;

  const server = http.createServer((req, res) => {
    if (state.failTr064) {
      res.writeHead(503, { "Content-Type": "text/plain" });
      res.end("FRITZ!Box temporarily unavailable");
      return;
    }

    const authHeader = req.headers.authorization ?? "";
    if (!authHeader.startsWith("Digest ")) {
      state.digestChallengeCount += 1;
      res.writeHead(401, {
        "WWW-Authenticate": 'Digest realm="HTTPS Access", nonce="testnonce99", qop="auth", algorithm=MD5',
      });
      res.end("Unauthorized");
      return;
    }

    const reqUrl = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);

    if (req.method === "GET" && reqUrl.pathname === "/tam-list.xml") {
      const items = tamMessages
        .map(
          (m) => `<Message>
            <Index>${m.index}</Index>
            <Tam>0</Tam>
            <Called>${escapeXml(m.called)}</Called>
            <Date>04.12.26 12:15</Date>
            <Duration>${escapeXml(m.durationRaw)}</Duration>
            <Inbook>0</Inbook>
            <Name></Name>
            <New>1</New>
            <Number>${escapeXml(m.number)}</Number>
            <Path>/download.lua?idx=${m.index}</Path>
          </Message>`,
        )
        .join("");
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(`<Root>${items}</Root>`);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/download.lua") {
      const idx = Number.parseInt(reqUrl.searchParams.get("idx") ?? "-1", 10);
      const found = tamMessages.find((m) => m.index === idx);
      if (!found) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "Content-Type": "audio/wav" });
      res.end(found.audio);
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/calllist.xml") {
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end("<root></root>");
      return;
    }

    if (req.method === "GET" && reqUrl.pathname === "/phonebook.xml") {
      const id = Number.parseInt(reqUrl.searchParams.get("pbid") ?? "0", 10);
      const pb = phonebooks.get(id);
      const contacts = [...(pb?.entries.values() ?? [])]
        .map(
          (e) =>
            `<contact><person><realName>${escapeXml(e.realName)}</realName></person><telephony><number>${escapeXml(e.number)}</number></telephony><uniqueid>${escapeXml(e.uid)}</uniqueid></contact>`,
        )
        .join("");
      res.writeHead(200, { "Content-Type": "application/xml" });
      res.end(`<phonebooks><phonebook>${contacts}</phonebook></phonebooks>`);
      return;
    }

    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const soapAction = String(req.headers.soapaction ?? "");

      if (soapAction.endsWith("#GetPhonebookList")) {
        const list = [...phonebooks.keys()].join(",");
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<s:Envelope><s:Body><NewPhonebookList>${list}</NewPhonebookList></s:Body></s:Envelope>`);
        return;
      }

      if (soapAction.endsWith("#GetPhonebook")) {
        const idMatch = /<NewPhonebookID>(\d+)<\/NewPhonebookID>/.exec(body);
        const id = Number.parseInt(idMatch?.[1] ?? "0", 10);
        const pb = phonebooks.get(id);
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(
          `<s:Envelope><s:Body><NewPhonebookName>${escapeXml(pb?.name ?? "")}</NewPhonebookName><NewPhonebookURL>http://127.0.0.1:${port}/phonebook.xml?pbid=${id}</NewPhonebookURL></s:Body></s:Envelope>`,
        );
        return;
      }

      if (soapAction.endsWith("#SetPhonebookEntryUID")) {
        const idMatch = /<NewPhonebookID>(\d+)<\/NewPhonebookID>/.exec(body);
        const dataMatch = /<NewPhonebookEntryData>([\s\S]*?)<\/NewPhonebookEntryData>/.exec(body);
        const id = Number.parseInt(idMatch?.[1] ?? "0", 10);
        const entryXml = decodeXmlEntities(dataMatch?.[1] ?? "");
        const nameMatch = /<realName>([\s\S]*?)<\/realName>/.exec(entryXml);
        const numMatch = /<number[^>]*>([\s\S]*?)<\/number>/.exec(entryXml);
        const uidMatch = /<uniqueid>([\s\S]*?)<\/uniqueid>/.exec(entryXml);
        const uid = uidMatch?.[1] ?? String(++nextUid);
        const pb = phonebooks.get(id);
        pb?.entries.set(uid, {
          uid,
          realName: decodeXmlEntities(nameMatch?.[1] ?? ""),
          number: decodeXmlEntities(numMatch?.[1] ?? ""),
        });
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(
          `<s:Envelope><s:Body><NewPhonebookEntryUniqueID>${uid}</NewPhonebookEntryUniqueID></s:Body></s:Envelope>`,
        );
        return;
      }

      if (soapAction.endsWith("#DeletePhonebookEntryUID")) {
        const idMatch = /<NewPhonebookID>(\d+)<\/NewPhonebookID>/.exec(body);
        const uidMatch = /<NewPhonebookEntryUniqueID>([^<]+)<\/NewPhonebookEntryUniqueID>/.exec(body);
        const id = Number.parseInt(idMatch?.[1] ?? "0", 10);
        const uid = uidMatch?.[1] ?? "";
        phonebooks.get(id)?.entries.delete(uid);
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(`<s:Envelope><s:Body></s:Body></s:Envelope>`);
        return;
      }

      if (soapAction.endsWith("#GetCallList")) {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(
          `<s:Envelope><s:Body><NewCallListURL>http://127.0.0.1:${port}/calllist.xml?sid=mock1</NewCallListURL></s:Body></s:Envelope>`,
        );
        return;
      }

      if (soapAction.endsWith("#GetMessageList")) {
        res.writeHead(200, { "Content-Type": "text/xml" });
        res.end(
          `<s:Envelope><s:Body><NewURL>http://127.0.0.1:${port}/tam-list.xml?sid=mock1</NewURL></s:Body></s:Envelope>`,
        );
        return;
      }

      res.writeHead(404);
      res.end("Unknown SOAP action");
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (addr && typeof addr === "object") {
        port = addr.port;
      }
      resolve();
    });
  });

  return {
    port,
    phonebooks,
    tamMessages,
    get failTr064() {
      return state.failTr064;
    },
    set failTr064(value: boolean) {
      state.failTr064 = value;
    },
    get digestChallengeCount() {
      return state.digestChallengeCount;
    },
    set digestChallengeCount(value: number) {
      state.digestChallengeCount = value;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fritz-spamfilter-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("FRITZ!Box + TypeScript Companion E2E", () => {
  it("Modus A (blocklist_learning): learns spam via TR-064, sends Slack+E-Mail with audio, and syncs 1-click approval back to FRITZ!Box", async () => {
    const fritz = await startMockFritzTr064Server([
      { id: 0, name: "Google Kontakte" },
      { id: 1, name: "PhoneBlock" },
      { id: 2, name: "Spam-Blocklist" },
    ]);

    const storageDir = createTempDir();
    const fixedNow = new Date("2026-12-04T11:00:00.000Z"); // 12:00 Europe/Berlin
    const config = createTestConfig({
      filterMode: "blocklist_learning",
      fritzPort: fritz.port,
      storageDir,
      convertMp3: false,
    });

    const logger = createLogger("silent");
    const db = openDatabase(":memory:");
    const repo = new SpamfilterRepository(db);

    const tr064 = new FritzTr064Client({
      host: config.fritz.host,
      protocol: "http",
      port: fritz.port,
      allowSelfSignedTls: true,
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
      nowFn: () => fixedNow,
    });

    const audioService = new VoicemailAudioService({
      storageDir,
      minDurationSec: 2,
      retentionDays: 30,
      convertMp3: false,
      logger,
    });

    const phoneBlockFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            votes: 6,
            votesWildcard: 0,
            rating: "D_POLL",
            whiteListed: false,
            blackListed: false,
          }),
          { status: 200 },
        ),
      );

    const phoneBlock = new PhoneBlockClient({
      config: config.phoneblock,
      repo,
      logger,
      fetchFn: phoneBlockFetch,
      nowFn: () => fixedNow,
    });

    const slackCalls: Array<{ readonly method: string; readonly payload: Record<string, unknown> }> = [];
    const slackFetch: typeof fetch = (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = url.split("/").pop() ?? "";
      const rawBody = typeof init?.body === "string" ? init.body : "{}";
      const payload = JSON.parse(rawBody) as Record<string, unknown>;
      slackCalls.push({ method, payload });
      return Promise.resolve(
        new Response(
          JSON.stringify({ ok: true, channel: "C0123456789", ts: "1700000001.000100" }),
          { status: 200 },
        ),
      );
    };

    const slackNotifier = new SlackNotifier({
      config: config.slack,
      logger,
      fetchFn: slackFetch,
    });

    const sentEmails: Array<{
      readonly subject: string;
      readonly text: string;
      readonly html: string;
      readonly attachments?: readonly EmailVoicemailAttachment[];
    }> = [];
    const fakeMailSender: MailSender = {
      sendMail: (mail) => {
        sentEmails.push(mail);
        return Promise.resolve({ messageId: "mail-1" });
      },
    };
    const emailNotifier = new EmailNotifier(config.email, fakeMailSender);

    const dispatcher = new NotificationDispatcher({
      config,
      repo,
      slackNotifier,
      emailNotifier,
      logger,
      nowFn: () => fixedNow,
    });

    const approvalService = new ApprovalService({
      repo,
      tokenSecret: config.actionTokens.secret,
      logger,
      slackUpdater: slackNotifier,
      phonebookSync,
      nowFn: () => fixedNow,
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
      nowFn: () => fixedNow,
    });

    const app = await buildServer({
      config,
      repo,
      approvalService,
      audioService,
      logger,
      nowFn: () => fixedNow,
    });

    try {
      // 1. Spammer leaves spoken message on FRITZ!Box TAM 0
      const spokenWav = createSyntheticWavBuffer({ durationSec: 3.2, amplitude: 0.3 });
      fritz.tamMessages.push({
        index: 5,
        called: "080414390133",
        number: "04099887766",
        durationRaw: "0:01",
        audio: spokenWav,
      });

      const processed = await coordinator.pollTamMessages();
      expect(processed).toBe(1);
      expect(fritz.digestChallengeCount).toBeGreaterThan(0);

      // 2. Spammer was automatically learned into FRITZ!Box Spam-Blocklist (ID 2)
      const blocklistEntries = [...(fritz.phonebooks.get(2)?.entries.values() ?? [])];
      expect(blocklistEntries).toHaveLength(1);
      expect(blocklistEntries[0]?.number).toBe("04099887766");

      // 3. Both Slack and E-Mail were sent with audio attachment & signed URL
      expect(slackCalls).toHaveLength(1);
      expect(slackCalls[0]?.method).toBe("chat.postMessage");
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0]?.attachments).toHaveLength(1);
      expect(sentEmails[0]?.attachments?.[0]?.filename).toBe("fritz-tam-0-5.wav");

      // 4. Signed voicemail download endpoint serves the stored audio
      const vmLinkMatch = /https:\/\/spamfilter\.example\.de(\/voicemails\/[^\s)]+)/.exec(
        sentEmails[0]?.text ?? "",
      );
      expect(vmLinkMatch).not.toBeNull();
      const vmRes = await app.inject({ method: "GET", url: vmLinkMatch![1]! });
      expect(vmRes.statusCode).toBe(200);
      expect(vmRes.headers["content-type"]).toBe("audio/wav");
      expect(vmRes.rawPayload.length).toBe(spokenWav.length);

      // 5. E-Mail 1-click link: GET only shows confirm page (no mutation)
      const approveMatch = /Dauerhaft freigeben \(Whitelist\): https:\/\/spamfilter\.example\.de(\/actions\/[^\s]+)/.exec(
        sentEmails[0]?.text ?? "",
      );
      expect(approveMatch).not.toBeNull();
      const actionPath = approveMatch![1]!;

      const getRes = await app.inject({ method: "GET", url: actionPath });
      expect(getRes.statusCode).toBe(200);
      expect(getRes.body).toContain('method="POST"');
      expect(repo.getActiveOverride("+494099887766", fixedNow.toISOString())).toBeNull();

      // 6. POST confirms permanent approval -> updates SQLite, removes from FRITZ!Box Spam-Blocklist via TR-064, updates Slack
      const postRes = await app.inject({ method: "POST", url: actionPath });
      expect(postRes.statusCode).toBe(200);
      expect(repo.getActiveOverride("+494099887766", fixedNow.toISOString())?.status).toBe(
        "whitelisted_manual",
      );
      expect([...(fritz.phonebooks.get(2)?.entries.values() ?? [])]).toHaveLength(0);
      expect(slackCalls.some((c) => c.method === "chat.update")).toBe(true);

      // 7. Clicking Slack button afterwards is idempotent (already handled)
      const slackPayload = JSON.stringify({
        type: "block_actions",
        actions: [
          {
            action_id: "spamfilter_block_spam",
            value: JSON.stringify({
              callId: "fritz-tam-0-5",
              e164: "+494099887766",
              action: "block_spam",
            }),
          },
        ],
      });
      const formBody = new URLSearchParams({ payload: slackPayload }).toString();
      const ts = String(Math.floor(fixedNow.getTime() / 1000));
      const sig = computeSlackSignature(formBody, ts, config.slack.signingSecret);

      const slackRes = await app.inject({
        method: "POST",
        url: "/webhook/slack/actions",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          "x-slack-request-timestamp": ts,
          "x-slack-signature": sig,
        },
        payload: formBody,
      });
      expect(slackRes.statusCode).toBe(200);
      expect(slackRes.json()).toMatchObject({ ok: true, already_handled: true });

      // 8. Re-polling TAM does not duplicate processing
      expect(await coordinator.pollTamMessages()).toBe(0);
    } finally {
      await app.close();
      db.close();
      await fritz.close();
    }
  });

  it("suppresses notifications for high-spam (>= 75) silent TAM recordings", async () => {
    const fritz = await startMockFritzTr064Server([
      { id: 2, name: "Spam-Blocklist" },
    ]);
    const storageDir = createTempDir();
    const fixedNow = new Date("2026-12-04T11:00:00.000Z");
    const config = createTestConfig({
      filterMode: "blocklist_learning",
      fritzPort: fritz.port,
      storageDir,
    });
    const logger = createLogger("silent");
    const db = openDatabase(":memory:");
    const repo = new SpamfilterRepository(db);

    const tr064 = new FritzTr064Client({
      host: "127.0.0.1",
      protocol: "http",
      port: fritz.port,
      allowSelfSignedTls: true,
      username: config.fritz.username,
      password: config.fritz.password,
      logger,
    });
    const phonebookSync = new FritzPhonebookSyncService({
      tr064,
      repo,
      filterMode: "blocklist_learning",
      managedPhonebookName: "Spam-Blocklist",
      logger,
      nowFn: () => fixedNow,
    });
    const audioService = new VoicemailAudioService({
      storageDir,
      minDurationSec: 2,
      retentionDays: 30,
      convertMp3: false,
      logger,
    });
    const phoneBlock = new PhoneBlockClient({
      config: config.phoneblock,
      repo,
      logger,
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              votes: 25,
              votesWildcard: 15,
              rating: "G_FRAUD",
              whiteListed: false,
              blackListed: false,
            }),
            { status: 200 },
          ),
        ),
      nowFn: () => fixedNow,
    });

    let notified = 0;
    const slackNotifier = new SlackNotifier({
      config: config.slack,
      logger,
      fetchFn: () => {
        notified += 1;
        return Promise.resolve(new Response(JSON.stringify({ ok: true, channel: "C", ts: "1" })));
      },
    });
    const emailNotifier = new EmailNotifier(config.email, {
      sendMail: () => {
        notified += 1;
        return Promise.resolve();
      },
    });
    const dispatcher = new NotificationDispatcher({
      config,
      repo,
      slackNotifier,
      emailNotifier,
      logger,
      nowFn: () => fixedNow,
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
      nowFn: () => fixedNow,
    });

    try {
      fritz.tamMessages.push({
        index: 1,
        called: "080414390133",
        number: "04011122233",
        durationRaw: "0:01",
        audio: createSyntheticWavBuffer({ durationSec: 3, amplitude: 0 }), // silent dialer hang-up
      });

      await coordinator.pollTamMessages();
      expect(notified).toBe(0);
      expect(repo.getCallEvent("fritz-tam-0-1")?.spam_score).toBe(100);
      expect(repo.getCallEvent("fritz-tam-0-1")?.has_voicemail_message).toBe(0);
    } finally {
      db.close();
      await fritz.close();
    }
  });

  it("Modus B (whitelist_first) + temporary expiry cleanup + pending retry queue on FRITZ!Box outage", async () => {
    const fritz = await startMockFritzTr064Server([{ id: 3, name: "Whitelist" }]);
    const logger = createLogger("silent");
    const db = openDatabase(":memory:");
    const repo = new SpamfilterRepository(db);
    let currentNow = new Date("2026-12-04T11:00:00.000Z");

    const tr064 = new FritzTr064Client({
      host: "127.0.0.1",
      protocol: "http",
      port: fritz.port,
      allowSelfSignedTls: true,
      username: "bot",
      password: "pw",
      logger,
    });
    const phonebookSync = new FritzPhonebookSyncService({
      tr064,
      repo,
      filterMode: "whitelist_first",
      managedPhonebookName: "Whitelist",
      logger,
      nowFn: () => currentNow,
    });

    try {
      // Seed 1 Google contact and reconcile full whitelist
      repo.replaceAllGoogleContacts(
        [
          {
            e164: "+49891234567",
            resourceName: "people/1",
            displayName: "Büro München",
            companyStem: "+498912345",
          },
        ],
        currentNow.toISOString(),
      );

      const summary = await phonebookSync.reconcileFullWhitelist();
      expect(summary.added).toBe(1);
      expect([...(fritz.phonebooks.get(3)?.entries.values() ?? [])]).toHaveLength(1);

      // Simulate FRITZ!Box temporarily unreachable during a 7-day approval
      fritz.failTr064 = true;
      const expiresAt = new Date(currentNow.getTime() + 7 * 24 * 60 * 60 * 1000).toISOString();
      repo.upsertOverride({
        e164: "+49309998887",
        status: "whitelisted_temp",
        source: "manual_slack",
        note: "7 Tage freigegeben",
        expiresAt,
        nowIso: currentNow.toISOString(),
      });
      await phonebookSync.onOverrideChanged("+49309998887", "whitelisted_temp", "Temp Kunde");
      expect(repo.listPendingFritzPhonebookLinks()).toHaveLength(1);

      // FRITZ!Box recovers -> pending sync succeeds automatically
      fritz.failTr064 = false;
      const retried = await phonebookSync.processPendingSyncs();
      expect(retried.added).toBe(1);
      expect(retried.pending).toBe(0);
      expect([...(fritz.phonebooks.get(3)?.entries.values() ?? [])]).toHaveLength(2);

      // Advance clock by 8 days -> temporary override expires & is removed from FRITZ!Box Whitelist
      currentNow = new Date("2026-12-12T12:00:00.000Z");
      const cleaned = await phonebookSync.cleanupExpiredTempOverrides();
      expect(cleaned).toBe(1);
      expect([...(fritz.phonebooks.get(3)?.entries.values() ?? [])]).toHaveLength(1);
      expect(repo.getActiveOverride("+49309998887", currentNow.toISOString())).toBeNull();
    } finally {
      db.close();
      await fritz.close();
    }
  });

  it("receives real TCP CallMonitor outbound CALL event and removes number from Spam-Blocklist", async () => {
    const fritz = await startMockFritzTr064Server([{ id: 2, name: "Spam-Blocklist" }]);
    const storageDir = createTempDir();
    const fixedNow = new Date("2026-12-04T11:00:00.000Z");
    const config = createTestConfig({
      filterMode: "blocklist_learning",
      fritzPort: fritz.port,
      storageDir,
    });
    const logger = createLogger("silent");
    const db = openDatabase(":memory:");
    const repo = new SpamfilterRepository(db);

    const tr064 = new FritzTr064Client({
      host: "127.0.0.1",
      protocol: "http",
      port: fritz.port,
      allowSelfSignedTls: true,
      username: config.fritz.username,
      password: config.fritz.password,
      logger,
    });
    const phonebookSync = new FritzPhonebookSyncService({
      tr064,
      repo,
      filterMode: "blocklist_learning",
      managedPhonebookName: "Spam-Blocklist",
      logger,
      nowFn: () => fixedNow,
    });

    // Pre-populate number in Spam-Blocklist
    await phonebookSync.syncLearnedSpamCaller("+49305556667", 55);
    expect([...(fritz.phonebooks.get(2)?.entries.values() ?? [])]).toHaveLength(1);

    const audioService = new VoicemailAudioService({
      storageDir,
      minDurationSec: 2,
      retentionDays: 30,
      convertMp3: false,
      logger,
    });
    const phoneBlock = new PhoneBlockClient({
      config: config.phoneblock,
      repo,
      logger,
      nowFn: () => fixedNow,
    });
    const dispatcher = new NotificationDispatcher({
      config,
      repo,
      slackNotifier: new SlackNotifier({ config: config.slack, logger }),
      emailNotifier: new EmailNotifier(config.email, { sendMail: () => Promise.resolve() }),
      logger,
      nowFn: () => fixedNow,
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
      nowFn: () => fixedNow,
    });

    let resolveEventDone: (() => void) | null = null;
    const eventDone = new Promise<void>((resolve) => {
      resolveEventDone = resolve;
    });

    const tcpServer = net.createServer((socket) => {
      socket.write("04.12.26 12:10:00;CALL;9;10;080414390133;0305556667;SIP0;\r\n");
    });

    let tcpPort = 0;
    await new Promise<void>((resolve) => {
      tcpServer.listen(0, "127.0.0.1", () => {
        const addr = tcpServer.address();
        if (addr && typeof addr === "object") {
          tcpPort = addr.port;
        }
        resolve();
      });
    });

    const monitor = new FritzCallMonitorClient({
      host: "127.0.0.1",
      port: tcpPort,
      logger,
      onEvent: async (ev) => {
        await coordinator.handleCallMonitorEvent(ev);
        if (ev.kind === "CALL") {
          resolveEventDone?.();
        }
      },
    });

    try {
      monitor.start();
      await eventDone;

      expect(repo.getActiveOverride("+49305556667", fixedNow.toISOString())?.status).toBe(
        "whitelisted_temp",
      );
      expect([...(fritz.phonebooks.get(2)?.entries.values() ?? [])]).toHaveLength(0);
    } finally {
      monitor.stop();
      await new Promise<void>((resolve) => tcpServer.close(() => resolve()));
      db.close();
      await fritz.close();
    }
  });
});
