import { describe, expect, it } from "vitest";
import {
  extractBlock100Prefix,
  extractCompanyStem,
  formatPhoneForDisplay,
  normalizePhoneNumber,
  toPlacetelNational,
} from "../../src/phone/normalize.js";

describe("normalizePhoneNumber", () => {
  it("normalizes German national numbers to E.164 and Placetel national format", () => {
    const result = normalizePhoneNumber("0221 / 2919-1999");
    expect(result.kind).toBe("valid");
    if (result.kind === "valid") {
      expect(result.e164).toBe("+4922129191999");
      expect(result.national).toBe("022129191999");
      expect(result.country).toBe("DE");
      expect(result.isSpecialRate).toBe(false);
    }
  });

  it("strips invisible Unicode directional marks and handles 00-prefixed international numbers", () => {
    const result = normalizePhoneNumber("\u202A0041 (44) 123 45 67\u202C");
    expect(result.kind).toBe("valid");
    if (result.kind === "valid") {
      expect(result.e164).toBe("+41441234567");
      expect(result.national).toBe("0041441234567");
      expect(result.country).toBe("CH");
    }
  });

  it("extracts numbers from SIP URIs", () => {
    const result = normalizePhoneNumber("02211234567@fpbx.de");
    expect(result.kind).toBe("valid");
    if (result.kind === "valid") {
      expect(result.e164).toBe("+492211234567");
    }
  });

  it("classifies anonymous caller values cleanly", () => {
    for (const value of ["anonymous", "RESTRICTED", "", "unknown", "private", null, undefined]) {
      const result = normalizePhoneNumber(value);
      expect(result.kind).toBe("anonymous");
      expect(formatPhoneForDisplay(result)).toBe("Unterdrückte Rufnummer");
    }
  });

  it("classifies short internal extensions as internal", () => {
    const result = normalizePhoneNumber("23");
    expect(result).toEqual({ kind: "internal", raw: "23", digits: "23" });
  });

  it("flags German special-rate prefixes as special rate", () => {
    const r180 = normalizePhoneNumber("01805 123456");
    expect(r180.kind).toBe("valid");
    if (r180.kind === "valid") {
      expect(r180.isSpecialRate).toBe(true);
    }

    const r900 = normalizePhoneNumber("+499001123456");
    expect(r900.kind).toBe("valid");
    if (r900.kind === "valid") {
      expect(r900.isSpecialRate).toBe(true);
    }
  });

  it("returns invalid for unparseable junk", () => {
    const result = normalizePhoneNumber("not-a-phone-number");
    expect(result.kind).toBe("invalid");
  });
});

describe("phone helper utilities", () => {
  it("converts E.164 to Placetel national format", () => {
    expect(toPlacetelNational("+4922129191999")).toBe("022129191999");
    expect(toPlacetelNational("+4312345678")).toBe("004312345678");
  });

  it("extracts company stem for landlines but not mobile numbers", () => {
    expect(extractCompanyStem("+492212919190")).toBe("+4922129191");
    expect(extractCompanyStem("+492212919189")).toBe("+4922129191");
    expect(extractCompanyStem("+491701234567")).toBeNull();
  });

  it("extracts /100 block prefix", () => {
    expect(extractBlock100Prefix("+493012345678")).toBe("+4930123456");
    expect(extractBlock100Prefix("123")).toBeNull();
  });
});
