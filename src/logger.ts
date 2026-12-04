import pino, { type Logger } from "pino";

export const LOGGER_REDACT_PATHS = [
  "req.headers.authorization",
  'req.headers["x-placetel-signature"]',
  'req.headers["x-slack-signature"]',
  "*.apiKey",
  "*.apiToken",
  "*.botToken",
  "*.clientSecret",
  "*.refreshToken",
  "*.webhookSecret",
  "*.signingSecret",
  "*.secret",
  "*.pass",
  "*.password",
  "*.token",
];

export function createLogger(level: string): Logger {
  return pino({
    level,
    redact: {
      paths: LOGGER_REDACT_PATHS,
      censor: "[REDACTED]",
    },
  });
}
