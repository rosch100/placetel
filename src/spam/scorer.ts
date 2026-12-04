import type { AppConfig } from "../config.js";
import type {
  CallDecision,
  CallHistoryStats,
  NumberOverrideRow,
} from "../db/repositories.js";
import type { NormalizedPhone } from "../phone/normalize.js";
import { assertNever } from "../utils/exhaustive.js";
import type { PhoneBlockResult } from "./phoneblock-client.js";

const HIGH_RISK_PHONEBLOCK_RATINGS = new Set([
  "E_ADVERTISING",
  "F_GAMBLE",
  "G_FRAUD",
]);

export interface ScoreBreakdownItem {
  readonly code: string;
  readonly label: string;
  readonly delta: number;
}

export interface ScoringContext {
  readonly normalizedPhone: NormalizedPhone;
  readonly googleContactName: string | null;
  readonly hasMatchingCompanyStem: boolean;
  readonly activeOverride: NumberOverrideRow | null;
  readonly phoneBlock: PhoneBlockResult | null;
  readonly history: CallHistoryStats;
  readonly now: Date;
  readonly timezone: string;
  readonly scoringConfig: AppConfig["scoring"];
}

export interface ScoringResult {
  readonly decision: Extract<
    CallDecision,
    "allow_whitelist" | "allow_score" | "allow_internal" | "voicemail_spam" | "voicemail_blacklist"
  >;
  readonly score: number;
  readonly isHighSpam: boolean;
  readonly breakdown: readonly ScoreBreakdownItem[];
}

export function getLocalHour(date: Date, timezone: string): number {
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    hour: "2-digit",
    hour12: false,
  });
  const formatted = formatter.format(date);
  const hour = Number.parseInt(formatted, 10);
  return Number.isNaN(hour) ? date.getUTCHours() : hour % 24;
}

export function isWithinNightWindow(
  hour: number,
  startHour: number,
  endHour: number,
): boolean {
  if (startHour === endHour) {
    return false;
  }
  if (startHour > endHour) {
    return hour >= startHour || hour < endHour;
  }
  return hour >= startHour && hour < endHour;
}

export function evaluateSpamScore(ctx: ScoringContext): ScoringResult {
  const { normalizedPhone, activeOverride, scoringConfig } = ctx;

  switch (normalizedPhone.kind) {
    case "internal":
      return {
        decision: "allow_internal",
        score: 0,
        isHighSpam: false,
        breakdown: [{ code: "internal", label: "Interne Durchwahl", delta: 0 }],
      };

    case "anonymous": {
      const breakdown: ScoreBreakdownItem[] = [
        { code: "unknown", label: "Unbekannte Rufnummer", delta: 15 },
        { code: "anonymous", label: "Unterdrückte Rufnummer", delta: 45 },
      ];
      if (
        scoringConfig.nightWindowEnabled &&
        isWithinNightWindow(
          getLocalHour(ctx.now, ctx.timezone),
          scoringConfig.nightWindowStartHour,
          scoringConfig.nightWindowEndHour,
        )
      ) {
        breakdown.push({ code: "night_window", label: "Anruf außerhalb der Tageszeit", delta: 15 });
      }
      const score = clampScore(sumDeltas(breakdown));
      const sendToVoicemail = score >= scoringConfig.spamThreshold;
      return {
        decision: sendToVoicemail ? "voicemail_spam" : "allow_score",
        score,
        isHighSpam: score >= scoringConfig.highSpamThreshold,
        breakdown,
      };
    }

    case "invalid": {
      const breakdown: ScoreBreakdownItem[] = [
        { code: "unknown", label: "Unbekannte Rufnummer", delta: 15 },
        { code: "invalid_format", label: "Unplausibles Nummernformat", delta: 25 },
      ];
      const score = clampScore(sumDeltas(breakdown));
      return {
        decision: score >= scoringConfig.spamThreshold ? "voicemail_spam" : "allow_score",
        score,
        isHighSpam: score >= scoringConfig.highSpamThreshold,
        breakdown,
      };
    }

    case "valid": {
      // Stage 0: Hard overrides
      if (activeOverride) {
        switch (activeOverride.status) {
          case "whitelisted_manual":
            return {
              decision: "allow_whitelist",
              score: 0,
              isHighSpam: false,
              breakdown: [
                { code: "override_whitelist_manual", label: "Manuelle Whitelist", delta: 0 },
              ],
            };
          case "whitelisted_temp":
            return {
              decision: "allow_whitelist",
              score: 0,
              isHighSpam: false,
              breakdown: [
                {
                  code: "override_whitelist_temp",
                  label:
                    activeOverride.source === "outbound_callback"
                      ? "Temporäre Whitelist (Rückruf nach ausgehendem Anruf)"
                      : "Temporäre Whitelist",
                  delta: 0,
                },
              ],
            };
          case "blacklisted":
            return {
              decision: "voicemail_blacklist",
              score: 100,
              isHighSpam: true,
              breakdown: [
                { code: "override_blacklist", label: "Manuelle Spam-Blacklist", delta: 100 },
              ],
            };
          default:
            return assertNever(activeOverride.status, "evaluateSpamScore.override");
        }
      }

      if (ctx.googleContactName !== null) {
        return {
          decision: "allow_whitelist",
          score: 0,
          isHighSpam: false,
          breakdown: [
            {
              code: "google_contact",
              label: `Google-Kontakt (${ctx.googleContactName})`,
              delta: 0,
            },
          ],
        };
      }

      // Stage 1: Risk signals
      const breakdown: ScoreBreakdownItem[] = [
        { code: "unknown", label: "Nicht in Google Contacts / Whitelist", delta: 15 },
      ];

      const pb = ctx.phoneBlock;
      if (pb) {
        if (pb.blackListed) {
          breakdown.push({
            code: "phoneblock_personal_blacklist",
            label: "PhoneBlock persönliche Sperrliste",
            delta: 60,
          });
        } else if (
          pb.votes >= 10 ||
          (pb.rating !== null && HIGH_RISK_PHONEBLOCK_RATINGS.has(pb.rating) && pb.votes >= 2)
        ) {
          breakdown.push({
            code: "phoneblock_high",
            label: `PhoneBlock Spam (${pb.votes} Stimmen${pb.rating ? `, ${pb.rating}` : ""})`,
            delta: 55,
          });
        } else if (pb.votes >= 4) {
          breakdown.push({
            code: "phoneblock_medium",
            label: `PhoneBlock verdächtig (${pb.votes} Stimmen)`,
            delta: 35,
          });
        }

        if (pb.votesWildcard >= 10) {
          breakdown.push({
            code: "phoneblock_block",
            label: `PhoneBlock Nummernblock (${pb.votesWildcard} Block-Stimmen)`,
            delta: 30,
          });
        }

        if (pb.whiteListed || pb.rating === "A_LEGITIMATE") {
          breakdown.push({
            code: "phoneblock_legitimate",
            label: "PhoneBlock als seriös eingestuft",
            delta: -25,
          });
        }
      }

      if (
        normalizedPhone.country !== undefined &&
        !scoringConfig.allowedCountries.includes(normalizedPhone.country)
      ) {
        breakdown.push({
          code: "foreign_country",
          label: `Auslandsrufnummer (${normalizedPhone.country})`,
          delta: 25,
        });
      }

      if (normalizedPhone.isSpecialRate) {
        breakdown.push({
          code: "special_rate",
          label: "Sondernummer / Servicerufnummer",
          delta: 25,
        });
      }

      if (ctx.history.shortOrAbortedIn24h >= 2) {
        breakdown.push({
          code: "repeat_ping",
          label: `${ctx.history.shortOrAbortedIn24h} abgebrochene/kurze Anrufe in 24h`,
          delta: 25,
        });
      }

      if (ctx.history.distinctBlock100CallersIn7d >= 3) {
        breakdown.push({
          code: "local_block_burst",
          label: `${ctx.history.distinctBlock100CallersIn7d} unbekannte Nummern aus demselben /100-Block (7 Tage)`,
          delta: 20,
        });
      }

      if (
        scoringConfig.nightWindowEnabled &&
        isWithinNightWindow(
          getLocalHour(ctx.now, ctx.timezone),
          scoringConfig.nightWindowStartHour,
          scoringConfig.nightWindowEndHour,
        )
      ) {
        breakdown.push({
          code: "night_window",
          label: "Anruf außerhalb der Tageszeit",
          delta: 15,
        });
      }

      // Stage 2: Mitigating false-positive signals
      if (ctx.history.hasPriorAcceptedLongCall) {
        breakdown.push({
          code: "prior_accepted_call",
          label: "Früheres angenommenes Gespräch (> 30 s)",
          delta: -30,
        });
      }

      if (ctx.hasMatchingCompanyStem) {
        breakdown.push({
          code: "company_stem_match",
          label: "Bekannte Firmen-Stammnummer (andere Durchwahl)",
          delta: -20,
        });
      }

      const score = clampScore(sumDeltas(breakdown));
      const sendToVoicemail = score >= scoringConfig.spamThreshold;

      return {
        decision: sendToVoicemail ? "voicemail_spam" : "allow_score",
        score,
        isHighSpam: score >= scoringConfig.highSpamThreshold,
        breakdown,
      };
    }

    default:
      return assertNever(normalizedPhone, "evaluateSpamScore");
  }
}

function sumDeltas(items: readonly ScoreBreakdownItem[]): number {
  let total = 0;
  for (const item of items) {
    total += item.delta;
  }
  return total;
}

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, value));
}
