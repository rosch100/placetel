import { describe, expect, it } from "vitest";
import {
  computeSlackSignature,
  verifySlackSignature,
} from "../../src/notifications/slack.js";
import {
  computePlacetelSignature,
  verifyPlacetelSignature,
} from "../../src/placetel/signature.js";
import {
  buildRoutingPlanXml,
  buildVoicemailXml,
} from "../../src/placetel/xml.js";
import { sha1UpperHex } from "../../src/spam/phoneblock-client.js";

describe("Placetel signature & XML", () => {
  it("matches official Placetel HMAC-SHA256 example", () => {
    const payload =
      "call_id=4a4cbb39578170aed9a2761a7bec8c7e704a541f52291ef603d6f5f152980c3c&direction=in&event=CallAccepted&from=0123456789&to=0987654321";
    const sig = computePlacetelSignature(payload, "THE_SECRET");
    expect(sig).toBe("a16d490518344c33afa96158d115b48a26a250da6b8c6bc1d6dedb0a47d13eaa");
    expect(verifyPlacetelSignature(payload, sig, "THE_SECRET")).toBe(true);
    expect(verifyPlacetelSignature(payload, sig, "WRONG_SECRET")).toBe(false);
    expect(verifyPlacetelSignature(`${payload}&tampered=1`, sig, "THE_SECRET")).toBe(false);
    expect(verifyPlacetelSignature(payload, undefined, "THE_SECRET")).toBe(false);
  });

  it("generates valid RoutingPlan and Placetel voicemail XML", () => {
    const routingXml = buildRoutingPlanXml(12345);
    expect(routingXml).toContain('<RoutingPlan id="12345"/>');

    const vmXml = buildVoicemailXml({
      announcementPromptId: 67890,
      voicemailAsAttachment: true,
    });
    expect(vmXml).toContain(
      '<Forward voicemail="true" voicemail_announcement="67890" voicemail_as_attachment="true"/>',
    );
  });
});

describe("Slack signature verification", () => {
  it("validates fresh signatures and rejects stale timestamps", () => {
    const body = "payload=%7B%22type%22%3A%22block_actions%22%7D";
    const nowMs = 1_700_000_000_000;
    const ts = String(Math.floor(nowMs / 1000));
    const sig = computeSlackSignature(body, ts, "slack-secret");

    expect(
      verifySlackSignature({
        rawBody: body,
        signatureHeader: sig,
        timestampHeader: ts,
        signingSecret: "slack-secret",
        nowMs,
      }),
    ).toBe(true);

    // 10 minutes older -> replay rejected
    expect(
      verifySlackSignature({
        rawBody: body,
        signatureHeader: sig,
        timestampHeader: ts,
        signingSecret: "slack-secret",
        nowMs: nowMs + 10 * 60 * 1000,
      }),
    ).toBe(false);
  });
});

describe("PhoneBlock SHA-1 hashing", () => {
  it("matches PhoneBlock documentation example hash", () => {
    expect(sha1UpperHex("+4917650642602")).toBe("3D1D76F0C3664E1E818C6ECCFD8843AD1F4091CC");
  });
});
