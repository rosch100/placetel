import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ApprovalService } from "../approvals/service.js";
import { assertNever } from "../utils/exhaustive.js";

export interface ApprovalActionsRouteDeps {
  readonly approvalService: ApprovalService;
}

export function registerApprovalActionsRoute(
  app: FastifyInstance,
  deps: ApprovalActionsRouteDeps,
): void {
  // GET renders a confirmation form only — never mutates state (protects against email link scanners).
  app.get("/actions/:token", async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as { readonly token?: string };
    const token = params.token ?? "";
    const preview = deps.approvalService.previewEmailToken(token);

    switch (preview.kind) {
      case "ready": {
        const html = renderHtmlPage({
          title: "Aktion bestätigen",
          heading: preview.actionLabel,
          bodyHtml: `
            <p>Möchtest du folgende Aktion für die Rufnummer <strong>${escapeHtml(preview.e164)}</strong> ausführen?</p>
            ${preview.spamScore !== null ? `<p>Ermittelter Spam-Score: <strong>${preview.spamScore} / 100</strong></p>` : ""}
            <form method="POST" action="/actions/${encodeURIComponent(token)}" style="margin-top:20px;">
              <button type="submit" style="padding:12px 20px;font-size:16px;background:#0f172a;color:#ffffff;border:none;border-radius:6px;cursor:pointer;">
                Aktion jetzt ausführen
              </button>
            </form>
          `,
        });
        return reply.code(200).type("text/html; charset=utf-8").send(html);
      }

      case "already_handled": {
        const html = renderHtmlPage({
          title: "Bereits bearbeitet",
          heading: "Bereits entschieden",
          bodyHtml: `<p>Für die Rufnummer <strong>${escapeHtml(preview.e164)}</strong> wurde bereits eine Entscheidung gespeichert:</p>
            <p><strong>${escapeHtml(preview.statusLabel)}</strong></p>`,
        });
        return reply.code(200).type("text/html; charset=utf-8").send(html);
      }

      case "expired": {
        const html = renderHtmlPage({
          title: "Link abgelaufen",
          heading: "Aktionslink abgelaufen",
          bodyHtml: "<p>Dieser Freigabe-Link ist leider abgelaufen.</p>",
        });
        return reply.code(410).type("text/html; charset=utf-8").send(html);
      }

      case "not_found": {
        const html = renderHtmlPage({
          title: "Ungültiger Link",
          heading: "Aktionslink nicht gefunden",
          bodyHtml: "<p>Dieser Freigabe-Link ist ungültig.</p>",
        });
        return reply.code(404).type("text/html; charset=utf-8").send(html);
      }

      default:
        return assertNever(preview, "GET /actions/:token");
    }
  });

  app.post("/actions/:token", async (request: FastifyRequest, reply: FastifyReply) => {
    const params = request.params as { readonly token?: string };
    const token = params.token ?? "";
    const outcome = await deps.approvalService.applyEmailToken(token);

    switch (outcome.kind) {
      case "applied": {
        const html = renderHtmlPage({
          title: "Gespeichert",
          heading: "Entscheidung gespeichert",
          bodyHtml: `<p>Rufnummer: <strong>${escapeHtml(outcome.e164)}</strong></p>
            <p>Neuer Status: <strong>${escapeHtml(outcome.statusLabel)}</strong></p>
            <p>Die Änderung gilt ab dem nächsten eingehenden Anruf.</p>`,
        });
        return reply.code(200).type("text/html; charset=utf-8").send(html);
      }

      case "already_handled": {
        const html = renderHtmlPage({
          title: "Bereits bearbeitet",
          heading: "Bereits entschieden",
          bodyHtml: `<p>Für <strong>${escapeHtml(outcome.e164)}</strong> wurde bereits zuvor entschieden:</p>
            <p><strong>${escapeHtml(outcome.statusLabel)}</strong></p>`,
        });
        return reply.code(200).type("text/html; charset=utf-8").send(html);
      }

      case "expired": {
        const html = renderHtmlPage({
          title: "Link abgelaufen",
          heading: "Aktionslink abgelaufen",
          bodyHtml: "<p>Dieser Freigabe-Link ist abgelaufen und kann nicht mehr ausgeführt werden.</p>",
        });
        return reply.code(410).type("text/html; charset=utf-8").send(html);
      }

      case "not_found": {
        const html = renderHtmlPage({
          title: "Ungültiger Link",
          heading: "Aktionslink nicht gefunden",
          bodyHtml: "<p>Dieser Freigabe-Link ist ungültig.</p>",
        });
        return reply.code(404).type("text/html; charset=utf-8").send(html);
      }

      default:
        return assertNever(outcome, "POST /actions/:token");
    }
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function renderHtmlPage(input: {
  readonly title: string;
  readonly heading: string;
  readonly bodyHtml: string;
}): string {
  return `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(input.title)} – Placetel Spamfilter</title>
</head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:48px auto;padding:0 16px;color:#0f172a;line-height:1.6;">
  <h1 style="font-size:22px;margin-bottom:12px;">${escapeHtml(input.heading)}</h1>
  ${input.bodyHtml}
</body>
</html>`;
}
