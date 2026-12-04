import crypto from "node:crypto";

export function generateActionToken(secret: string): {
  readonly rawToken: string;
  readonly tokenHash: string;
} {
  const rawToken = crypto.randomBytes(24).toString("base64url");
  const tokenHash = hashActionToken(rawToken, secret);
  return { rawToken, tokenHash };
}

export function hashActionToken(rawToken: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(rawToken, "utf8").digest("hex");
}
