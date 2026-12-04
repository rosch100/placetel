import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "pino";
import type { AppConfig } from "../config.js";
import type { SpamfilterRepository } from "../db/repositories.js";
import type { NotificationDispatcher } from "../notifications/dispatcher.js";
import {
  extractBlock100Prefix,
  extractCompanyStem,
  normalizePhoneNumber,
} from "../phone/normalize.js";
import { verifyPlacetelSignature } from "../placetel/signature.js";
import {
  buildEmptyResponseXml,
  buildRoutingPlanXml,
  buildVoicemailXml,
} from "../placetel/xml.js";
import type { PhoneBlockClient } from "../spam/phoneblock-client.js";
import { evaluateSpamScore } from "../spam/scorer.js";
import { assertNever } from "../utils/exhaustive.js";

type PlacetelEvent =
  | {
      readonly kind: "IncomingCall";
      readonly callId: string;
      readonly from: string;
      readonly to: string;
    }
  | {
      readonly kind: "OutgoingCall";
      readonly callId: string;
      readonly from: string;
      readonly to: string;
      readonly peer: string | undefined;
    }
  | {
      readonly kind: "CallAccepted";
      readonly callId: string;
      readonly from: string;
      readonly to: string;
      readonly peer: string | undefined;
    }
  | {
      readonly kind: "HungUp";
      readonly callId: string;
      readonly from: string;
      readonly to: string;
      readonly hangupType: string;
      readonly durationSec: number;
      readonly direction: "in" | "out";
    }
  | {
      readonly kind: "Unknown";
      readonly eventName: string;
    };

export interface PlacetelWebhookRouteDeps {
  readonly config: AppConfig;
  readonly repo: SpamfilterRepository;
  readonly phoneBlockClient: PhoneBlockClient;
  readonly dispatcher: NotificationDispatcher;
  readonly logger: Logger;
  readonly nowFn?: () => Date;
}

export function registerPlacetelWebhookRoute(
  app: FastifyInstance,
  deps: PlacetelWebhookRouteDeps,
): void {
  const nowFn = deps.nowFn ?? (() => new Date());

  app.post("/webhook/placetel", async (request: FastifyRequest, reply: FastifyReply) => {
    const rawBody = request.rawBody ?? "";
    const sigHeader = headerToString(request.headers["x-placetel-signature"]);

    if (!verifyPlacetelSignature(rawBody, sigHeader, deps.config.placetel.webhookSecret)) {
      deps.logger.warn("Rejected Placetel webhook due to invalid X-PLACETEL-SIGNATURE");
      return reply.code(401).send({ error: "Invalid signature" });
    }

    const params = toRecord(request.body);
    const event = parsePlacetelEvent(params);
    const now = nowFn();
    const nowIso = now.toISOString();

    switch (event.kind) {
      case "IncomingCall": {
        const xml = await handleIncomingCall(event, deps, now, nowIso);
        return reply.code(200).type("application/xml; charset=utf-8").send(xml);
      }

      case "OutgoingCall": {
        handleOutgoingCall(event, deps, now, nowIso);
        return reply.code(200).type("application/xml; charset=utf-8").send(buildEmptyResponseXml());
      }

      case "CallAccepted": {
        deps.logger.debug({ callId: event.callId }, "Placetel CallAccepted received");
        return reply.code(200).type("application/xml; charset=utf-8").send(buildEmptyResponseXml());
      }

      case "HungUp": {
        handleHungUp(event, deps, nowIso);
        return reply.code(200).type("application/xml; charset=utf-8").send(buildEmptyResponseXml());
      }

      case "Unknown": {
        deps.logger.debug({ eventName: event.eventName }, "Ignoring unknown Placetel webhook event");
        return reply.code(200).type("application/xml; charset=utf-8").send(buildEmptyResponseXml());
      }

      default:
        return assertNever(event, "registerPlacetelWebhookRoute");
    }
  });
}

async function handleIncomingCall(
  event: Extract<PlacetelEvent, { readonly kind: "IncomingCall" }>,
  deps: PlacetelWebhookRouteDeps,
  now: Date,
  nowIso: string,
): Promise<string> {
  const normalizedTo = normalizePhoneNumber(event.to, "DE");
  const normalizedFrom = normalizePhoneNumber(event.from, "DE");
  const fromE164 = normalizedFrom.kind === "valid" ? normalizedFrom.e164 : null;
  const block100Prefix = fromE164 ? extractBlock100Prefix(fromE164) : null;

  // Pilot guard: only filter the configured pilot number; route all other numbers normally.
  const isPilotNumber =
    normalizedTo.kind === "valid" &&
    normalizedTo.e164 === deps.config.placetel.pilotNumberE164;

  if (!isPilotNumber) {
    deps.repo.upsertCallEvent({
      callId: event.callId,
      fromRaw: event.from,
      fromE164,
      block100Prefix,
      toNumber: event.to,
      direction: "in",
      spamScore: null,
      scoreBreakdownJson: null,
      decision: "allow_non_pilot",
      nowIso,
    });
    return buildRoutingPlanXml(deps.config.placetel.normalRoutingPlanId);
  }

  const activeOverride = fromE164 ? deps.repo.getActiveOverride(fromE164, nowIso) : null;
  const googleContact = fromE164 ? deps.repo.findGoogleContactByE164(fromE164) : null;

  let hasMatchingCompanyStem = false;
  let phoneBlockResult = null;
  let history = {
    shortOrAbortedIn24h: 0,
    distinctBlock100CallersIn7d: 0,
    hasPriorAcceptedLongCall: false,
  };

  // Only perform history / stem / PhoneBlock lookup if not already decided by hard override or Google Contact.
  if (fromE164 && !activeOverride && !googleContact) {
    const stem = extractCompanyStem(fromE164);
    hasMatchingCompanyStem = stem !== null && deps.repo.hasGoogleContactWithCompanyStem(stem);
    history = deps.repo.getCallHistoryStats(fromE164, block100Prefix, now);
    phoneBlockResult = await deps.phoneBlockClient.lookup(fromE164);
  }

  const scoring = evaluateSpamScore({
    normalizedPhone: normalizedFrom,
    googleContactName: googleContact?.display_name ?? null,
    hasMatchingCompanyStem,
    activeOverride,
    phoneBlock: phoneBlockResult,
    history,
    now,
    timezone: deps.config.timezone,
    scoringConfig: deps.config.scoring,
  });

  deps.repo.upsertCallEvent({
    callId: event.callId,
    fromRaw: event.from,
    fromE164,
    block100Prefix,
    toNumber: event.to,
    direction: "in",
    spamScore: scoring.score,
    scoreBreakdownJson: JSON.stringify(scoring.breakdown),
    decision: scoring.decision,
    nowIso,
  });

  deps.logger.info(
    {
      callId: event.callId,
      fromKind: normalizedFrom.kind,
      decision: scoring.decision,
      score: scoring.score,
    },
    "Placetel IncomingCall evaluated",
  );

  switch (scoring.decision) {
    case "allow_whitelist":
    case "allow_score":
    case "allow_internal":
      return buildRoutingPlanXml(deps.config.placetel.normalRoutingPlanId);

    case "voicemail_spam":
    case "voicemail_blacklist":
      return buildVoicemailXml({
        announcementPromptId: deps.config.placetel.screeningPromptId,
        voicemailAsAttachment: deps.config.placetel.voicemailAsAttachment,
      });

    default:
      return assertNever(scoring.decision, "handleIncomingCall");
  }
}

function handleOutgoingCall(
  event: Extract<PlacetelEvent, { readonly kind: "OutgoingCall" }>,
  deps: PlacetelWebhookRouteDeps,
  now: Date,
  nowIso: string,
): void {
  const normalizedTarget = normalizePhoneNumber(event.to, "DE");
  if (normalizedTarget.kind !== "valid") {
    return;
  }

  const expiresAtIso = new Date(
    now.getTime() + deps.config.scoring.outboundWhitelistDays * 24 * 60 * 60 * 1000,
  ).toISOString();

  deps.repo.upsertOutboundTempWhitelist(normalizedTarget.e164, expiresAtIso, nowIso);
  deps.repo.upsertCallEvent({
    callId: event.callId,
    fromRaw: event.from,
    fromE164: normalizedTarget.e164,
    block100Prefix: extractBlock100Prefix(normalizedTarget.e164),
    toNumber: event.to,
    direction: "out",
    spamScore: null,
    scoreBreakdownJson: null,
    decision: "outbound",
    nowIso,
  });

  deps.logger.info(
    { callId: event.callId, expiresAtIso },
    "Outbound call registered temporary callback whitelist",
  );
}

function handleHungUp(
  event: Extract<PlacetelEvent, { readonly kind: "HungUp" }>,
  deps: PlacetelWebhookRouteDeps,
  nowIso: string,
): void {
  if (event.direction !== "in") {
    return;
  }

  deps.repo.updateCallHangup(event.callId, event.hangupType, event.durationSec, nowIso);

  const call = deps.repo.getCallEvent(event.callId);
  if (call && call.decision === "voicemail_spam" && call.notified_at === null) {
    deps.dispatcher.enqueueVoicemailNotification(event.callId);
  }
}

function parsePlacetelEvent(params: Record<string, string>): PlacetelEvent {
  const eventName = params.event ?? "";
  const callId = params.call_id ?? "";
  const from = params.from ?? "";
  const to = params.to ?? "";

  switch (eventName) {
    case "IncomingCall":
      return { kind: "IncomingCall", callId, from, to };
    case "OutgoingCall":
      return { kind: "OutgoingCall", callId, from, to, peer: params.peer };
    case "CallAccepted":
      return { kind: "CallAccepted", callId, from, to, peer: params.peer };
    case "HungUp": {
      const durationSec = Number.parseInt(params.duration ?? "0", 10);
      return {
        kind: "HungUp",
        callId,
        from,
        to,
        hangupType: params.type ?? "unknown",
        durationSec: Number.isNaN(durationSec) ? 0 : durationSec,
        direction: params.direction === "out" ? "out" : "in",
      };
    }
    default:
      return { kind: "Unknown", eventName };
  }
}

function headerToString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

function toRecord(body: unknown): Record<string, string> {
  if (body && typeof body === "object") {
    const result: Record<string, string> = {};
    for (const [key, val] of Object.entries(body as Record<string, unknown>)) {
      if (typeof val === "string") {
        result[key] = val;
      } else if (typeof val === "number" || typeof val === "boolean") {
        result[key] = String(val);
      }
    }
    return result;
  }
  return {};
}
