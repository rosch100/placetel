import { createLogger } from "../logger.js";
import { normalizePhoneNumber } from "../phone/normalize.js";
import { PlacetelApiClient } from "../placetel/api-client.js";

const DEFAULT_SCREENING_PROMPT_NAME = "Spamfilter Screening AB";
const DEFAULT_SCREENING_PROMPT_TEXT =
  "Guten Tag. Ihr Anruf wurde automatisch an unseren Anrufbeantworter weitergeleitet. Bitte nennen Sie kurz Ihren Namen und Ihr Anliegen nach dem Signalton. Wir melden uns schnellstmöglich zurück.";

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const apiKey = process.env.PLACETEL_API_KEY;
  const apiBaseUrl = process.env.PLACETEL_API_BASE_URL ?? "https://api.placetel.de/v2";
  const pilotNumberRaw = process.env.PILOT_NUMBER;
  const normalRoutingPlanIdRaw = process.env.NORMAL_ROUTING_PLAN_ID;
  const screeningPromptIdRaw = process.env.SCREENING_PROMPT_ID;

  if (!apiKey || !pilotNumberRaw) {
    console.error("Bitte mindestens PLACETEL_API_KEY und PILOT_NUMBER setzen.");
    process.exit(1);
  }

  const normalizedPilot = normalizePhoneNumber(pilotNumberRaw, "DE");
  if (normalizedPilot.kind !== "valid") {
    console.error(`Ungültige PILOT_NUMBER: ${pilotNumberRaw}`);
    process.exit(1);
  }

  const logger = createLogger("warn");
  const client = new PlacetelApiClient({ apiKey, baseUrl: apiBaseUrl, logger });

  console.log(`\n=== Placetel PROFI Pilot-Setup (${apply ? "APPLY" : "DRY-RUN"}) ===`);
  console.log(`Pilot-Rufnummer: ${normalizedPilot.e164} (Placetel national: ${normalizedPilot.national})`);

  const [routingPlans, prompts, currentRouting] = await Promise.all([
    client.listRoutingPlans(),
    client.listPrompts(),
    client.getRouting(normalizedPilot.national),
  ]);

  console.log("\nVerfügbare Routing-Pläne:");
  for (const plan of routingPlans) {
    console.log(`  - ID ${plan.id}: ${plan.name}`);
  }

  console.log("\nAktuelles Routing der Pilot-Rufnummer:");
  console.log(`  - Routing-ID: ${currentRouting.id}, Name: ${currentRouting.name ?? "(ohne Namen)"}`);
  if (currentRouting.plan?.id) {
    console.log(`  - Aktueller Routing-Plan: ID ${currentRouting.plan.id}`);
  }

  let promptId = screeningPromptIdRaw ? Number.parseInt(screeningPromptIdRaw, 10) : undefined;
  const existingPrompt = prompts.find((p) => p.name === DEFAULT_SCREENING_PROMPT_NAME);
  if (!promptId && existingPrompt) {
    promptId = existingPrompt.id;
    console.log(`\nVorhandener Screening-Prompt gefunden: ID ${promptId} ("${existingPrompt.name}")`);
  } else if (!promptId) {
    console.log(`\nScreening-Prompt "${DEFAULT_SCREENING_PROMPT_NAME}" existiert noch nicht.`);
    if (apply) {
      const created = await client.createPrompt({
        name: DEFAULT_SCREENING_PROMPT_NAME,
        text: DEFAULT_SCREENING_PROMPT_TEXT,
        description: "Automatische Ansage für Spam-verdächtige Anrufe auf dem Placetel-AB",
      });
      promptId = created.id;
      console.log(`Screening-Prompt erstellt: ID ${promptId} -> als SCREENING_PROMPT_ID in .env setzen.`);
    } else {
      console.log("  [DRY-RUN] Würde TTS-Prompt via POST /prompts anlegen.");
    }
  }

  const backupPlanId = normalRoutingPlanIdRaw
    ? Number.parseInt(normalRoutingPlanIdRaw, 10)
    : currentRouting.plan?.id;

  if (!backupPlanId) {
    console.error(
      "\nBitte NORMAL_ROUTING_PLAN_ID setzen (ID des regulären Routingplans für Durchstellung & Fail-Open-Backup).",
    );
    process.exit(1);
  }

  console.log("\nGeplante Fail-Open Call-Control-Konfiguration:");
  console.log(`  PUT /routings/${normalizedPilot.national}`);
  console.log(
    JSON.stringify(
      {
        api: {
          max_retries: 3,
          backup_routing_plan_id: backupPlanId,
        },
        notify_external_api: true,
      },
      null,
      2,
    ),
  );

  if (!apply) {
    console.log("\n[DRY-RUN] Keine Änderungen vorgenommen. Mit '--apply' ausführen, um anzuwenden.");
    console.log(
      "Wichtig: Zuvor im Placetel-Webportal unter Einstellungen -> Externe APIs die Webhook-URL (https://<DOMAIN>/webhook/placetel) und das Shared Secret hinterlegen!",
    );
    return;
  }

  const updated = await client.updateRoutingToExternalApi({
    nationalNumber: normalizedPilot.national,
    backupRoutingPlanId: backupPlanId,
    maxRetries: 3,
    notifyExternalApi: true,
  });

  console.log("\nPilot-Rufnummer erfolgreich auf External API (Fail-Open) umgestellt!");
  console.log(`Routing-ID: ${updated.id}, Backup-Routingplan-ID: ${backupPlanId}`);
  if (promptId) {
    console.log(`SCREENING_PROMPT_ID=${promptId}`);
  }
}

main().catch((err: unknown) => {
  console.error("Pilot-Setup fehlgeschlagen:", err);
  process.exit(1);
});
