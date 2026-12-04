import { afterEach, describe, expect, it } from "vitest";
import { ApprovalService } from "../../src/approvals/service.js";
import { openDatabase } from "../../src/db/database.js";
import { SpamfilterRepository } from "../../src/db/repositories.js";
import { createLogger } from "../../src/logger.js";
import { NotificationDispatcher } from "../../src/notifications/dispatcher.js";
import { EmailNotifier, type MailSender } from "../../src/notifications/email.js";
import {
  computeSlackSignature,
  SlackNotifier,
} from "../../src/notifications/slack.js";
import { PlacetelApiClient } from "../../src/placetel/api-client.js";
import { computePlacetelSignature } from "../../src/placetel/signature.js";
import { createServer } from "../../src/server.js";
import { PhoneBlockClient } from "../../src/spam/phoneblock-client.js";
import { createTestConfig } from "../helpers/test-config.js";

const FIXED_DAYTIME = new Date("2026-12-04T12:00:00.000Z");

interface SentMailRecord {
  readonly to: string;
  readonly subject: string;
  readonly text: string;
  readonly html: string;
}

interface SlackCallRecord {
  readonly method: string;
  readonly body: Record<string, unknown>;
}

function requestInputToUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function buildTestHarness(options?: {
  readonly phoneBlockHandler?: (url: string, signal?: AbortSignal | null) => Promise<Response>;
  readonly voicemailFileUrl?: string | null;
  readonly configOverrides?: Record<string, string>;
}) {
  const config = createTestConfig(options?.configOverrides);
  const logger = createLogger("silent");
  const db = openDatabase(":memory:");
  const repo = new SpamfilterRepository(db);

  const sentMails: SentMailRecord[] = [];
  const mailSender: MailSender = {
    sendMail(mail) {
      sentMails.push({
        to: mail.to,
        subject: mail.subject,
        text: mail.text,
        html: mail.html,
      });
      return Promise.resolve();
    },
  };

  const slackCalls: SlackCallRecord[] = [];
  const slackFetch: typeof fetch = (input, init) => {
    const url = requestInputToUrl(input);
    const method = url.split("/").pop() ?? "unknown";
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    slackCalls.push({ method, body });
    return Promise.resolve(
      new Response(
        JSON.stringify({ ok: true, channel: config.slack.channelId, ts: "1700000000.123456" }),
        { status: 200 },
      ),
    );
  };

  const placetelFetch: typeof fetch = () => {
    const fileUrl =
      options?.voicemailFileUrl !== undefined
        ? options.voicemailFileUrl
        : "https://api.placetel.test/voicemails/vm-42.mp3";
    return Promise.resolve(
      new Response(
        JSON.stringify([
          {
            id: 42,
            type: "voicemail",
            from_number: "04099887766",
            to_number: { number: config.placetel.pilotNumberNational },
            duration: 14,
            file_url: fileUrl,
            received_at: FIXED_DAYTIME.toISOString(),
            unread: true,
          },
        ]),
        { status: 200 },
      ),
    );
  };

  let phoneBlockRequestCount = 0;
  const phoneBlockFetch: typeof fetch = async (input, init) => {
    phoneBlockRequestCount += 1;
    const url = requestInputToUrl(input);
    if (options?.phoneBlockHandler) {
      return options.phoneBlockHandler(url, init?.signal);
    }
    return new Response(
      JSON.stringify({
        votes: 14,
        votesWildcard: 18,
        rating: "E_ADVERTISING",
        whiteListed: false,
        blackListed: false,
      }),
      { status: 200 },
    );
  };

  const placetelApi = new PlacetelApiClient({
    apiKey: config.placetel.apiKey,
    baseUrl: config.placetel.apiBaseUrl,
    logger,
    fetchFn: placetelFetch,
  });

  const phoneBlockClient = new PhoneBlockClient({
    config: config.phoneblock,
    repo,
    logger,
    fetchFn: phoneBlockFetch,
    nowFn: () => FIXED_DAYTIME,
  });

  const slackNotifier = new SlackNotifier({
    config: config.slack,
    logger,
    fetchFn: slackFetch,
  });

  const emailNotifier = new EmailNotifier(config.email, mailSender);

  const approvalService = new ApprovalService({
    repo,
    tokenSecret: config.actionTokens.secret,
    logger,
    slackUpdater: slackNotifier,
    nowFn: () => FIXED_DAYTIME,
  });

  const dispatcher = new NotificationDispatcher({
    config,
    repo,
    placetelApi,
    slackNotifier,
    emailNotifier,
    logger,
    nowFn: () => FIXED_DAYTIME,
  });

  const app = createServer({
    config,
    repo,
    phoneBlockClient,
    dispatcher,
    approvalService,
    logger,
    nowFn: () => FIXED_DAYTIME,
  });

  const sendPlacetelEvent = async (params: Record<string, string>) => {
    const rawBody = new URLSearchParams(params).toString();
    const signature = computePlacetelSignature(rawBody, config.placetel.webhookSecret);
    return app.inject({
      method: "POST",
      url: "/webhook/placetel",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-placetel-signature": signature,
      },
      payload: rawBody,
    });
  };

  return {
    app,
    db,
    repo,
    config,
    dispatcher,
    sentMails,
    slackCalls,
    sendPlacetelEvent,
    getPhoneBlockRequestCount: () => phoneBlockRequestCount,
  };
}

describe("Placetel Call Control & Dual-Channel Approval E2E", () => {
  const closers: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (closers.length > 0) {
      const fn = closers.pop();
      if (fn) {
        await fn();
      }
    }
  });

  it("routes spammer to Placetel AB, notifies Slack + E-Mail, approves via Slack, enforces cross-channel idempotency, and forwards next call", async () => {
    const h = buildTestHarness();
    closers.push(async () => {
      await h.app.close();
      h.db.close();
    });

    // 1. Incoming spam call -> Placetel AB XML
    const incomingRes = await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-spam-1",
      from: "04099887766",
      to: "02211234567",
      direction: "in",
    });

    expect(incomingRes.statusCode).toBe(200);
    expect(incomingRes.headers["content-type"]).toContain("application/xml");
    expect(incomingRes.body).toContain(
      '<Forward voicemail="true" voicemail_announcement="67890" voicemail_as_attachment="true"/>',
    );
    expect(h.getPhoneBlockRequestCount()).toBe(1);

    // 2. HungUp -> triggers async Dual-Channel notification (Slack + E-Mail)
    const hungUpRes = await h.sendPlacetelEvent({
      event: "HungUp",
      call_id: "call-spam-1",
      from: "04099887766",
      to: "02211234567",
      type: "voicemail",
      duration: "14",
      direction: "in",
    });
    expect(hungUpRes.statusCode).toBe(200);
    await h.dispatcher.flush();

    expect(h.slackCalls).toHaveLength(1);
    expect(h.slackCalls[0]?.method).toBe("chat.postMessage");
    expect(h.sentMails).toHaveLength(1);
    expect(h.sentMails[0]?.subject).toContain("+49 40 99887766");
    expect(h.sentMails[0]?.text).toContain("https://api.placetel.test/voicemails/vm-42.mp3");

    // Extract email approve-permanent link token
    const tokenMatch = h.sentMails[0]?.text.match(
      /Dauerhaft freigeben \(Whitelist\): https:\/\/spamfilter\.test\.local\/actions\/([A-Za-z0-9_-]+)/,
    );
    expect(tokenMatch?.[1]).toBeTruthy();
    const emailToken = tokenMatch?.[1] ?? "";

    // 3. Approve permanently via Slack Interactive Button
    const slackPayload = JSON.stringify({
      type: "block_actions",
      actions: [
        {
          action_id: "spamfilter_approve_permanent",
          value: JSON.stringify({
            callId: "call-spam-1",
            e164: "+494099887766",
            action: "approve_permanent",
          }),
        },
      ],
    });
    const slackRawBody = new URLSearchParams({ payload: slackPayload }).toString();
    const slackTs = String(Math.floor(FIXED_DAYTIME.getTime() / 1000));
    const slackSig = computeSlackSignature(
      slackRawBody,
      slackTs,
      h.config.slack.signingSecret,
    );

    const slackRes = await h.app.inject({
      method: "POST",
      url: "/webhook/slack/actions",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-signature": slackSig,
        "x-slack-request-timestamp": slackTs,
      },
      payload: slackRawBody,
    });
    expect(slackRes.statusCode).toBe(200);
    expect(h.slackCalls).toHaveLength(2);
    expect(h.slackCalls[1]?.method).toBe("chat.update");

    // 4. Cross-channel idempotency: opening the email link now shows "Bereits entschieden"
    const emailPreviewRes = await h.app.inject({
      method: "GET",
      url: `/actions/${emailToken}`,
    });
    expect(emailPreviewRes.statusCode).toBe(200);
    expect(emailPreviewRes.body).toContain("Bereits entschieden");
    expect(emailPreviewRes.body).toContain("via slack");

    // 5. Subsequent call from same number is immediately routed via normal RoutingPlan without PhoneBlock query
    const secondCallRes = await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-spam-2",
      from: "04099887766",
      to: "02211234567",
      direction: "in",
    });
    expect(secondCallRes.statusCode).toBe(200);
    expect(secondCallRes.body).toContain('<RoutingPlan id="12345"/>');
    expect(h.getPhoneBlockRequestCount()).toBe(1);
  });

  it("protects email approval links against GET link scanners and updates Slack upon POST confirmation", async () => {
    const h = buildTestHarness();
    closers.push(async () => {
      await h.app.close();
      h.db.close();
    });

    await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-email-1",
      from: "04099887766",
      to: "02211234567",
      direction: "in",
    });
    await h.sendPlacetelEvent({
      event: "HungUp",
      call_id: "call-email-1",
      from: "04099887766",
      to: "02211234567",
      type: "voicemail",
      duration: "10",
      direction: "in",
    });
    await h.dispatcher.flush();

    const tokenMatch = h.sentMails[0]?.text.match(
      /7 Tage freigeben: https:\/\/spamfilter\.test\.local\/actions\/([A-Za-z0-9_-]+)/,
    );
    const token = tokenMatch?.[1] ?? "";
    expect(token).not.toBe("");

    // GET must NOT mutate state
    const getRes = await h.app.inject({ method: "GET", url: `/actions/${token}` });
    expect(getRes.statusCode).toBe(200);
    expect(getRes.body).toContain('method="POST"');
    expect(h.repo.getActiveOverride("+494099887766", FIXED_DAYTIME.toISOString())).toBeNull();

    // POST executes 7-day temp whitelist and updates Slack message
    const postRes = await h.app.inject({ method: "POST", url: `/actions/${token}` });
    expect(postRes.statusCode).toBe(200);
    expect(postRes.body).toContain("Entscheidung gespeichert");
    expect(
      h.repo.getActiveOverride("+494099887766", FIXED_DAYTIME.toISOString())?.status,
    ).toBe("whitelisted_temp");
    expect(h.slackCalls[1]?.method).toBe("chat.update");

    // Next call rings through
    const nextCall = await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-email-2",
      from: "04099887766",
      to: "02211234567",
      direction: "in",
    });
    expect(nextCall.body).toContain('<RoutingPlan id="12345"/>');
  });

  it("whitelists outbound callback targets automatically for 14 days", async () => {
    const h = buildTestHarness();
    closers.push(async () => {
      await h.app.close();
      h.db.close();
    });

    await h.sendPlacetelEvent({
      event: "OutgoingCall",
      call_id: "call-out-1",
      from: "02211234567",
      to: "04099887766",
      peer: "7771234567@fpbx.de",
      direction: "out",
    });

    const callbackRes = await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-in-callback",
      from: "04099887766",
      to: "02211234567",
      direction: "in",
    });

    expect(callbackRes.statusCode).toBe(200);
    expect(callbackRes.body).toContain('<RoutingPlan id="12345"/>');
    expect(h.getPhoneBlockRequestCount()).toBe(0);
  });

  it("falls back to local scoring within latency budget when PhoneBlock times out", async () => {
    const h = buildTestHarness({
      configOverrides: { PHONEBLOCK_TIMEOUT_MS: "80" },
      phoneBlockHandler: (_url, signal) =>
        new Promise((_resolve, reject) => {
          const timer = setTimeout(() => {
            reject(new Error("Should have been aborted"));
          }, 1_000);
          signal?.addEventListener("abort", () => {
            clearTimeout(timer);
            const err = new Error("Aborted");
            err.name = "AbortError";
            reject(err);
          });
        }),
    });
    closers.push(async () => {
      await h.app.close();
      h.db.close();
    });

    const start = Date.now();
    const res = await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-timeout-1",
      from: "03012345678",
      to: "02211234567",
      direction: "in",
    });
    const elapsedMs = Date.now() - start;

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain('<RoutingPlan id="12345"/>');
    expect(elapsedMs).toBeLessThan(350);
  });

  it("enforces signature check, pilot-number isolation, and high-spam silent mode without voicemail", async () => {
    const h = buildTestHarness({ voicemailFileUrl: null });
    closers.push(async () => {
      await h.app.close();
      h.db.close();
    });

    // Invalid Placetel signature -> 401
    const badSigRes = await h.app.inject({
      method: "POST",
      url: "/webhook/placetel",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-placetel-signature": "deadbeef",
      },
      payload: "event=IncomingCall&call_id=x&from=03012345678&to=02211234567&direction=in",
    });
    expect(badSigRes.statusCode).toBe(401);

    // Non-pilot number -> pass-through RoutingPlan immediately
    const nonPilotRes = await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-non-pilot",
      from: "04099887766",
      to: "02219999999",
      direction: "in",
    });
    expect(nonPilotRes.body).toContain('<RoutingPlan id="12345"/>');
    expect(h.getPhoneBlockRequestCount()).toBe(0);

    // High-spam call without voicemail recording -> suppressed notification
    await h.sendPlacetelEvent({
      event: "IncomingCall",
      call_id: "call-high-spam-silent",
      from: "04099887766",
      to: "02211234567",
      direction: "in",
    });
    await h.sendPlacetelEvent({
      event: "HungUp",
      call_id: "call-high-spam-silent",
      from: "04099887766",
      to: "02211234567",
      type: "voicemail",
      duration: "0",
      direction: "in",
    });
    await h.dispatcher.flush();
    expect(h.slackCalls).toHaveLength(0);
    expect(h.sentMails).toHaveLength(0);
  });
});
