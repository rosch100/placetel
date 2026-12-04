import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/db/database.js";
import { SpamfilterRepository } from "../../src/db/repositories.js";
import { GoogleContactsSyncService } from "../../src/google/contacts-sync.js";
import { createLogger } from "../../src/logger.js";
import { createTestConfig } from "../helpers/test-config.js";

function requestInputToUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

describe("GoogleContactsSyncService", () => {
  it("runs full sync, incremental delta sync, and recovers from HTTP 410 expired syncToken", async () => {
    const config = createTestConfig();
    const db = openDatabase(":memory:");
    const repo = new SpamfilterRepository(db);
    const logger = createLogger("silent");

    let phase: "full1" | "inc1" | "expired410" = "full1";
    let fullCalls = 0;

    const mockFetch: typeof fetch = (input) => {
      const url = requestInputToUrl(input);

      if (url.includes("oauth2.googleapis.com/token")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ access_token: "ya29.mock-token", expires_in: 3600, token_type: "Bearer" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }

      const parsed = new URL(url);
      const syncToken = parsed.searchParams.get("syncToken");
      const pageToken = parsed.searchParams.get("pageToken");

      if (phase === "full1") {
        if (!pageToken) {
          fullCalls += 1;
          return Promise.resolve(
            new Response(
              JSON.stringify({
                connections: [
                  {
                    resourceName: "people/c1",
                    names: [{ displayName: "Anna Schmidt" }],
                    phoneNumbers: [{ value: "0221 2919-100" }],
                  },
                ],
                nextPageToken: "page-2",
              }),
              { status: 200 },
            ),
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              connections: [
                {
                  resourceName: "people/c2",
                  names: [{ displayName: "Dr. Weber" }],
                  phoneNumbers: [{ value: "+49 170 5551234" }],
                },
              ],
              nextSyncToken: "sync-token-1",
            }),
            { status: 200 },
          ),
        );
      }

      if (phase === "inc1") {
        expect(syncToken).toBe("sync-token-1");
        return Promise.resolve(
          new Response(
            JSON.stringify({
              connections: [
                {
                  resourceName: "people/c2",
                  metadata: { deleted: true },
                },
                {
                  resourceName: "people/c3",
                  names: [{ displayName: "Neuer Kontakt" }],
                  phoneNumbers: [{ value: "030 98765432" }],
                },
              ],
              nextSyncToken: "sync-token-2",
            }),
            { status: 200 },
          ),
        );
      }

      // phase === "expired410"
      if (syncToken === "sync-token-2") {
        return Promise.resolve(
          new Response(JSON.stringify({ error: { status: "FAILED_PRECONDITION" } }), {
            status: 410,
          }),
        );
      }

      fullCalls += 1;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            connections: [
              {
                resourceName: "people/c1",
                names: [{ displayName: "Anna Schmidt" }],
                phoneNumbers: [{ value: "0221 2919-100" }],
              },
              {
                resourceName: "people/c4",
                names: [{ displayName: "Nach 410 Recovery" }],
                phoneNumbers: [{ value: "089 11223344" }],
              },
            ],
            nextSyncToken: "sync-token-3",
          }),
          { status: 200 },
        ),
      );
    };

    const syncService = new GoogleContactsSyncService({
      config: config.google,
      repo,
      logger,
      fetchFn: mockFetch,
    });

    // 1. Initial Full Sync (2 pages)
    const r1 = await syncService.syncNow();
    expect(r1.mode).toBe("full");
    expect(r1.indexedNumbers).toBe(2);
    expect(repo.findGoogleContactByE164("+492212919100")?.display_name).toBe("Anna Schmidt");
    expect(repo.findGoogleContactByE164("+491705551234")?.display_name).toBe("Dr. Weber");
    expect(repo.hasGoogleContactWithCompanyStem("+4922129191")).toBe(true);

    // 2. Incremental Sync (delete c2, add c3)
    phase = "inc1";
    const r2 = await syncService.syncNow();
    expect(r2.mode).toBe("incremental");
    expect(r2.deletedPeople).toBe(1);
    expect(repo.findGoogleContactByE164("+491705551234")).toBeNull();
    expect(repo.findGoogleContactByE164("+493098765432")?.display_name).toBe("Neuer Kontakt");

    // 3. Expired syncToken (HTTP 410) -> automatic fallback to Full Sync
    phase = "expired410";
    const r3 = await syncService.syncNow();
    expect(r3.mode).toBe("full");
    expect(fullCalls).toBe(2);
    expect(repo.findGoogleContactByE164("+493098765432")).toBeNull();
    expect(repo.findGoogleContactByE164("+498911223344")?.display_name).toBe("Nach 410 Recovery");

    db.close();
  });
});
