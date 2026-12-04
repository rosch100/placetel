import crypto from "node:crypto";

export function generateVoicemailDownloadToken(secret: string): {
  readonly rawToken: string;
  readonly tokenHash: string;
} {
  const rawToken = crypto.randomBytes(24).toString("base64url");
  const tokenHash = hashVoicemailDownloadToken(rawToken, secret);
  return { rawToken, tokenHash };
}

export function hashVoicemailDownloadToken(rawToken: string, secret: string): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`voicemail:${rawToken}`, "utf8")
    .digest("hex");
}
