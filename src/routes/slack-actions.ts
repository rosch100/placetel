import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Logger } from "pino";
import {
  isApprovalActionType,
  type ApprovalService,
} from "../approvals/service.js";
import { verifySlackSignature } from "../notifications/slack.js";
import { assertNever } from "../utils/exhaustive.js";

interface SlackInteractionPayload {
  readonly type?: string;
  readonly actions?: ReadonlyArray<{
    readonly action_id?: string;
    readonly value?: string;
  }>;
}

interface ParsedButtonValue {
  readonly callId?: unknown;
  readonly e164?: unknown;
  readonly action?: unknown;
}

export interface SlackActionsRouteDeps {
  readonly signingSecret: string;
  readonly approvalService: ApprovalService;
  readonly logger: Logger;
  readonly nowFn?: () => Date;
}

export function registerSlackActionsRoute(
  app: FastifyInstance,
  deps: SlackActionsRouteDeps,
): void {
  const nowFn = deps.nowFn ?? (() => new Date());

  app.post("/webhook/slack/actions", async (request: FastifyRequest, reply: FastifyReply) => {
    const rawBody = request.rawBody ?? "";
    const signatureHeader = headerToString(request.headers["x-slack-signature"]);
    const timestampHeader = headerToString(request.headers["x-slack-request-timestamp"]);

    const valid = verifySlackSignature({
      rawBody,
      signatureHeader,
      timestampHeader,
      signingSecret: deps.signingSecret,
      nowMs: nowFn().getTime(),
    });

    if (!valid) {
      deps.logger.warn("Rejected Slack interaction webhook due to invalid signature");
      return reply.code(401).send({ error: "Invalid Slack signature" });
    }

    const bodyRecord = request.body as Record<string, unknown> | undefined;
    const rawPayload = typeof bodyRecord?.payload === "string" ? bodyRecord.payload : "";
    if (!rawPayload) {
      return reply.code(400).send({ error: "Missing payload" });
    }

    let interaction: SlackInteractionPayload;
    try {
      interaction = JSON.parse(rawPayload) as SlackInteractionPayload;
    } catch {
      return reply.code(400).send({ error: "Invalid JSON payload" });
    }

    const rawValue = interaction.actions?.[0]?.value;
    if (!rawValue) {
      return reply.code(200).send({ ok: true });
    }

    let parsedValue: ParsedButtonValue;
    try {
      parsedValue = JSON.parse(rawValue) as ParsedButtonValue;
    } catch {
      return reply.code(400).send({ error: "Invalid button value" });
    }

    if (
      typeof parsedValue.callId !== "string" ||
      typeof parsedValue.e164 !== "string" ||
      typeof parsedValue.action !== "string" ||
      !isApprovalActionType(parsedValue.action)
    ) {
      return reply.code(400).send({ error: "Malformed action payload" });
    }

    const outcome = await deps.approvalService.applySlackAction({
      callId: parsedValue.callId,
      e164: parsedValue.e164,
      action: parsedValue.action,
    });

    switch (outcome.kind) {
      case "applied":
        return reply.code(200).send({ ok: true, status: outcome.statusLabel });
      case "already_handled":
        return reply.code(200).send({
          ok: true,
          already_handled: true,
          status: outcome.statusLabel,
        });
      case "expired":
        return reply.code(200).send({ ok: false, error: "Aktion abgelaufen" });
      case "not_found":
        return reply.code(404).send({ ok: false, error: "Anruf nicht gefunden" });
      default:
        return assertNever(outcome, "registerSlackActionsRoute");
    }
  });
}

function headerToString(value: string | string[] | undefined): string | undefined {
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}
