import { describe, expect, it } from "vitest";
import { normalizePhoneNumber } from "../../src/phone/normalize.js";
import { evaluateSpamScore, isWithinNightWindow } from "../../src/spam/scorer.js";
import { createTestConfig } from "../helpers/test-config.js";

const DAYTIME_UTC = new Date("2026-12-04T11:00:00.000Z"); // 12:00 Europe/Berlin
const NIGHTTIME_UTC = new Date("2026-12-04T22:30:00.000Z"); // 23:30 Europe/Berlin

describe("evaluateSpamScore (score_threshold mode)", () => {
  const config = createTestConfig();

  const emptyHistory = {
    shortOrAbortedIn24h: 0,
    distinctBlock100CallersIn7d: 0,
    hasPriorAcceptedLongCall: false,
  };

  it("allows known Google Contacts immediately", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("022129191999"),
      googleContactName: "Max Mustermann",
      hasMatchingCompanyStem: false,
      activeOverride: null,
      phoneBlock: null,
      history: emptyHistory,
      now: DAYTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("allow_whitelist");
    expect(result.score).toBe(0);
  });

  it("allows unknown clean German caller below threshold during daytime", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("03012345678"),
      googleContactName: null,
      hasMatchingCompanyStem: false,
      activeOverride: null,
      phoneBlock: {
        votes: 0,
        votesWildcard: 0,
        rating: null,
        whiteListed: false,
        blackListed: false,
        fromCache: false,
      },
      history: emptyHistory,
      now: DAYTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("allow_score");
    expect(result.score).toBe(15);
  });

  it("routes anonymous callers directly to Placetel voicemail", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("anonymous"),
      googleContactName: null,
      hasMatchingCompanyStem: false,
      activeOverride: null,
      phoneBlock: null,
      history: emptyHistory,
      now: DAYTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("voicemail_spam");
    expect(result.score).toBe(60);
  });

  it("routes PhoneBlock high-spam callers to Placetel voicemail", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("04099887766"),
      googleContactName: null,
      hasMatchingCompanyStem: false,
      activeOverride: null,
      phoneBlock: {
        votes: 14,
        votesWildcard: 20,
        rating: "G_FRAUD",
        whiteListed: false,
        blackListed: false,
        fromCache: false,
      },
      history: emptyHistory,
      now: DAYTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("voicemail_spam");
    expect(result.score).toBe(100);
    expect(result.isHighSpam).toBe(true);
  });

  it("routes PhoneBlock wildcard block spam to voicemail even with 0 exact votes", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("04099887761"),
      googleContactName: null,
      hasMatchingCompanyStem: false,
      activeOverride: null,
      phoneBlock: {
        votes: 0,
        votesWildcard: 12,
        rating: null,
        whiteListed: false,
        blackListed: false,
        fromCache: false,
      },
      history: emptyHistory,
      now: DAYTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("voicemail_spam");
    expect(result.score).toBe(45);
  });

  it("combines foreign country + night window to exceed threshold", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("+12125551234"),
      googleContactName: null,
      hasMatchingCompanyStem: false,
      activeOverride: null,
      phoneBlock: null,
      history: emptyHistory,
      now: NIGHTTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("voicemail_spam");
    expect(result.score).toBe(55);
  });

  it("applies false-positive mitigations (company stem + prior accepted call + PhoneBlock legitimate)", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("+12125551234"),
      googleContactName: null,
      hasMatchingCompanyStem: true,
      activeOverride: null,
      phoneBlock: {
        votes: 0,
        votesWildcard: 0,
        rating: "A_LEGITIMATE",
        whiteListed: true,
        blackListed: false,
        fromCache: false,
      },
      history: {
        shortOrAbortedIn24h: 0,
        distinctBlock100CallersIn7d: 0,
        hasPriorAcceptedLongCall: true,
      },
      now: NIGHTTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("allow_score");
    expect(result.score).toBe(0);
  });

  it("honors manual blacklist override regardless of other signals", () => {
    const result = evaluateSpamScore({
      normalizedPhone: normalizePhoneNumber("03012345678"),
      googleContactName: "Ignoriert wegen Blacklist",
      hasMatchingCompanyStem: true,
      activeOverride: {
        e164: "+493012345678",
        status: "blacklisted",
        source: "manual_slack",
        note: "Spam",
        expires_at: null,
        created_at: DAYTIME_UTC.toISOString(),
        updated_at: DAYTIME_UTC.toISOString(),
      },
      phoneBlock: null,
      history: emptyHistory,
      now: DAYTIME_UTC,
      timezone: config.timezone,
      scoringConfig: config.scoring,
    });
    expect(result.decision).toBe("voicemail_blacklist");
    expect(result.score).toBe(100);
  });

  it("checks night window wrap-around properly", () => {
    expect(isWithinNightWindow(22, 21, 7)).toBe(true);
    expect(isWithinNightWindow(3, 21, 7)).toBe(true);
    expect(isWithinNightWindow(7, 21, 7)).toBe(false);
    expect(isWithinNightWindow(14, 21, 7)).toBe(false);
  });
});
