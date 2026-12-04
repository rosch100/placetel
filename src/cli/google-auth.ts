import http from "node:http";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

const SCOPE = "https://www.googleapis.com/auth/contacts.readonly";
const REDIRECT_PORT = 49152;
const REDIRECT_URI = `http://127.0.0.1:${REDIRECT_PORT}/callback`;

interface TokenExchangeResponse {
  readonly refresh_token?: string;
  readonly access_token?: string;
  readonly error?: string;
  readonly error_description?: string;
}

async function exchangeCodeForRefreshToken(
  clientId: string,
  clientSecret: string,
  code: string,
): Promise<TokenExchangeResponse> {
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: REDIRECT_URI,
    grant_type: "authorization_code",
  });

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  return (await res.json()) as TokenExchangeResponse;
}

async function main(): Promise<void> {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;

  if (!clientId || !clientSecret) {
    console.error("Bitte GOOGLE_CLIENT_ID und GOOGLE_CLIENT_SECRET als Umgebungsvariablen setzen.");
    process.exit(1);
  }

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", REDIRECT_URI);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", SCOPE);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent");

  console.log("\nÖffne diese URL im Browser und melde dich mit deinem Google-Konto an:\n");
  console.log(authUrl.toString());
  console.log(`\nWarte auf Callback unter ${REDIRECT_URI} (oder drücke Ctrl+C zum Abbruch)...\n`);

  const code = await new Promise<string>((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const parsed = new URL(req.url ?? "/", REDIRECT_URI);
      const authCode = parsed.searchParams.get("code");
      const error = parsed.searchParams.get("error");

      if (error) {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(`OAuth-Fehler: ${error}`);
        server.close();
        reject(new Error(`Google OAuth error: ${error}`));
        return;
      }

      if (authCode) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(
          "<h1>Erfolgreich autorisiert</h1><p>Du kannst dieses Fenster schließen und ins Terminal zurückkehren.</p>",
        );
        server.close();
        resolve(authCode);
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.on("error", () => {
      void (async () => {
        const rl = readline.createInterface({ input, output });
        try {
          const pasted = await rl.question(
            "Callback-Port belegt. Bitte Authorization-Code einfügen: ",
          );
          resolve(pasted.trim());
        } catch (err: unknown) {
          reject(err instanceof Error ? err : new Error(String(err)));
        } finally {
          rl.close();
        }
      })();
    });

    server.listen(REDIRECT_PORT, "127.0.0.1");
  });

  const tokenData = await exchangeCodeForRefreshToken(clientId, clientSecret, code);
  if (!tokenData.refresh_token) {
    console.error("Kein refresh_token erhalten:", tokenData.error ?? "unbekannter Fehler");
    process.exit(1);
  }

  console.log("\nErfolg! Hinterlege folgenden Wert sicher in deiner .env als GOOGLE_REFRESH_TOKEN:");
  console.log(`GOOGLE_REFRESH_TOKEN=${tokenData.refresh_token}\n`);
  console.log(
    "Hinweis: Stelle den OAuth Consent Screen in Google Cloud auf 'Production' (oder Workspace 'Internal'), damit der Refresh Token nicht nach 7 Tagen abläuft.",
  );
}

main().catch((err: unknown) => {
  console.error("Google-OAuth-Setup fehlgeschlagen:", err);
  process.exit(1);
});
