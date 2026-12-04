import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { Logger } from "pino";

const ONTEL_SERVICE = "urn:dslforum-org:service:X_AVM-DE_OnTel:1";
const ONTEL_CONTROL_URL = "/upnp/control/x_contact";
const TAM_SERVICE = "urn:dslforum-org:service:X_AVM-DE_TAM:1";
const TAM_CONTROL_URL = "/upnp/control/x_tam";

export interface FritzPhonebookEntry {
  readonly uniqueId: string | null;
  readonly realName: string;
  readonly numbers: readonly string[];
}

export interface FritzPhonebookInfo {
  readonly id: number;
  readonly name: string;
  readonly url: string;
  readonly entries: readonly FritzPhonebookEntry[];
}

/**
 * AVM TR-064 Call Type values:
 * 1 = incoming accepted, 2 = missed, 3 = outgoing, 9 = active incoming, 10 = rejected, 11 = active outgoing
 */
export interface FritzCallListEntry {
  readonly id: string;
  readonly type: number;
  readonly caller: string;
  readonly called: string;
  readonly calledNumber: string;
  readonly callerNumber: string;
  readonly name: string;
  readonly device: string;
  readonly port: string;
  readonly dateRaw: string;
  readonly durationRaw: string;
  readonly durationSec: number;
  readonly path: string | null;
}

export interface FritzTamMessage {
  readonly index: number;
  readonly tam: number;
  readonly called: string;
  readonly number: string;
  readonly name: string;
  readonly dateRaw: string;
  readonly durationRaw: string;
  readonly durationSec: number;
  readonly inbook: boolean;
  readonly isNew: boolean;
  readonly path: string;
  readonly sid: string | null;
}

export interface FritzTamInfo {
  readonly index: number;
  readonly display: boolean;
  readonly enable: boolean;
  readonly name: string;
}

export interface FritzAudioDownload {
  readonly buffer: Buffer;
  readonly contentType: string;
}

export interface FritzTr064Api {
  getPhonebookList(): Promise<readonly number[]>;
  getPhonebook(phonebookId: number): Promise<FritzPhonebookInfo>;
  findPhonebookByName(name: string): Promise<{ readonly id: number; readonly name: string } | null>;
  setPhonebookEntryUid(
    phonebookId: number,
    entry: {
      readonly uniqueId?: string;
      readonly realName: string;
      readonly number: string;
    },
  ): Promise<string>;
  deletePhonebookEntryUid(phonebookId: number, uniqueId: string): Promise<void>;
  getCallList(options?: { readonly days?: number; readonly max?: number }): Promise<readonly FritzCallListEntry[]>;
  getTamList(): Promise<readonly FritzTamInfo[]>;
  getTamMessageList(tamIndex: number): Promise<readonly FritzTamMessage[]>;
  downloadTamAudio(messagePath: string, sid?: string | null): Promise<FritzAudioDownload>;
  markTamMessage(tamIndex: number, messageIndex: number, markedAsRead?: boolean): Promise<void>;
}

export interface FritzTr064ClientOptions {
  readonly host: string;
  readonly protocol: "https" | "http";
  readonly port: number;
  readonly allowSelfSignedTls: boolean;
  readonly username: string;
  readonly password: string;
  readonly logger: Logger;
  readonly timeoutMs?: number;
}

interface HttpResponsePayload {
  readonly statusCode: number;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: Buffer;
}

interface DigestChallenge {
  readonly realm: string;
  readonly nonce: string;
  readonly qop?: string;
  readonly opaque?: string;
  readonly algorithm?: string;
}

export class FritzTr064Client implements FritzTr064Api {
  private readonly host: string;
  private readonly protocol: "https" | "http";
  private readonly port: number;
  private readonly allowSelfSignedTls: boolean;
  private readonly username: string;
  private readonly password: string;
  private readonly logger: Logger;
  private readonly timeoutMs: number;
  private nonceCounter = 0;

  public constructor(options: FritzTr064ClientOptions) {
    this.host = options.host;
    this.protocol = options.protocol;
    this.port = options.port;
    this.allowSelfSignedTls = options.allowSelfSignedTls;
    this.username = options.username;
    this.password = options.password;
    this.logger = options.logger;
    this.timeoutMs = options.timeoutMs ?? 10_000;
  }

  public async getPhonebookList(): Promise<readonly number[]> {
    const xml = await this.soapAction(ONTEL_CONTROL_URL, ONTEL_SERVICE, "GetPhonebookList", {});
    const raw = extractTagText(xml, "NewPhonebookList") ?? "";
    return raw
      .split(",")
      .map((item) => Number.parseInt(item.trim(), 10))
      .filter((id) => !Number.isNaN(id));
  }

  public async getPhonebook(phonebookId: number): Promise<FritzPhonebookInfo> {
    const xml = await this.soapAction(ONTEL_CONTROL_URL, ONTEL_SERVICE, "GetPhonebook", {
      NewPhonebookID: String(phonebookId),
    });
    const name = decodeXmlEntities(extractTagText(xml, "NewPhonebookName") ?? `Telefonbuch ${phonebookId}`);
    const url = decodeXmlEntities(extractTagText(xml, "NewPhonebookURL") ?? "");

    let entries: readonly FritzPhonebookEntry[] = [];
    if (url) {
      const response = await this.requestUrl("GET", url);
      if (response.statusCode >= 200 && response.statusCode < 300) {
        entries = parsePhonebookXml(response.body.toString("utf8"));
      }
    }

    return { id: phonebookId, name, url, entries };
  }

  public async findPhonebookByName(
    name: string,
  ): Promise<{ readonly id: number; readonly name: string } | null> {
    const target = name.trim().toLowerCase();
    const ids = await this.getPhonebookList();
    for (const id of ids) {
      const xml = await this.soapAction(ONTEL_CONTROL_URL, ONTEL_SERVICE, "GetPhonebook", {
        NewPhonebookID: String(id),
      });
      const pbName = decodeXmlEntities(extractTagText(xml, "NewPhonebookName") ?? "");
      if (pbName.trim().toLowerCase() === target) {
        return { id, name: pbName };
      }
    }
    return null;
  }

  public async setPhonebookEntryUid(
    phonebookId: number,
    entry: {
      readonly uniqueId?: string;
      readonly realName: string;
      readonly number: string;
    },
  ): Promise<string> {
    const contactXml = buildContactXml(entry);
    const xml = await this.soapAction(ONTEL_CONTROL_URL, ONTEL_SERVICE, "SetPhonebookEntryUID", {
      NewPhonebookID: String(phonebookId),
      NewPhonebookEntryData: contactXml,
    });
    const uid = extractTagText(xml, "NewPhonebookEntryUniqueID")?.trim();
    if (!uid) {
      throw new Error("FRITZ!Box TR-064 SetPhonebookEntryUID returned no NewPhonebookEntryUniqueID");
    }
    return uid;
  }

  public async deletePhonebookEntryUid(phonebookId: number, uniqueId: string): Promise<void> {
    await this.soapAction(ONTEL_CONTROL_URL, ONTEL_SERVICE, "DeletePhonebookEntryUID", {
      NewPhonebookID: String(phonebookId),
      NewPhonebookEntryUniqueID: uniqueId,
    });
  }

  public async getCallList(options?: {
    readonly days?: number;
    readonly max?: number;
  }): Promise<readonly FritzCallListEntry[]> {
    const xml = await this.soapAction(ONTEL_CONTROL_URL, ONTEL_SERVICE, "GetCallList", {});
    const rawUrl = decodeXmlEntities(extractTagText(xml, "NewCallListURL") ?? "");
    if (!rawUrl) {
      return [];
    }

    const parsed = new URL(rawUrl);
    if (options?.days !== undefined) {
      parsed.searchParams.set("days", String(options.days));
    }
    if (options?.max !== undefined) {
      parsed.searchParams.set("max", String(options.max));
    }

    const response = await this.requestUrl("GET", parsed.toString());
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`FRITZ!Box CallList download failed with HTTP ${response.statusCode}`);
    }

    return parseCallListXml(response.body.toString("utf8"));
  }

  public async getTamList(): Promise<readonly FritzTamInfo[]> {
    const xml = await this.soapAction(TAM_CONTROL_URL, TAM_SERVICE, "GetList", {});
    const encodedList = extractTagText(xml, "NewTAMList") ?? "";
    const decodedList = decodeXmlEntities(encodedList);
    return parseTamListXml(decodedList);
  }

  public async getTamMessageList(tamIndex: number): Promise<readonly FritzTamMessage[]> {
    const xml = await this.soapAction(TAM_CONTROL_URL, TAM_SERVICE, "GetMessageList", {
      NewIndex: String(tamIndex),
    });
    const rawUrl = decodeXmlEntities(extractTagText(xml, "NewURL") ?? "");
    if (!rawUrl) {
      return [];
    }

    const parsedUrl = new URL(rawUrl);
    const sid = parsedUrl.searchParams.get("sid");
    const response = await this.requestUrl("GET", parsedUrl.toString());
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`FRITZ!Box TAM message list download failed with HTTP ${response.statusCode}`);
    }

    return parseTamMessageListXml(response.body.toString("utf8"), sid);
  }

  public async downloadTamAudio(
    messagePath: string,
    sid?: string | null,
  ): Promise<FritzAudioDownload> {
    let targetUrl: URL;
    if (messagePath.startsWith("http://") || messagePath.startsWith("https://")) {
      targetUrl = new URL(messagePath);
    } else {
      const normalizedPath = messagePath.startsWith("/") ? messagePath : `/${messagePath}`;
      targetUrl = new URL(`${this.protocol}://${this.host}:${this.port}${normalizedPath}`);
    }

    if (sid && !targetUrl.searchParams.has("sid")) {
      targetUrl.searchParams.set("sid", sid);
    }

    const response = await this.requestUrl("GET", targetUrl.toString());
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`FRITZ!Box TAM audio download failed with HTTP ${response.statusCode}`);
    }

    const contentTypeHeader = response.headers["content-type"];
    const contentType =
      typeof contentTypeHeader === "string" && contentTypeHeader.length > 0
        ? (contentTypeHeader.split(";")[0]?.trim() ?? "audio/wav")
        : "audio/wav";

    return {
      buffer: response.body,
      contentType,
    };
  }

  public async markTamMessage(
    tamIndex: number,
    messageIndex: number,
    markedAsRead = true,
  ): Promise<void> {
    await this.soapAction(TAM_CONTROL_URL, TAM_SERVICE, "MarkMessage", {
      NewIndex: String(tamIndex),
      NewMessageIndex: String(messageIndex),
      NewMarkedAsRead: markedAsRead ? "1" : "0",
    });
  }

  private async soapAction(
    controlPath: string,
    serviceType: string,
    action: string,
    args: Readonly<Record<string, string>>,
  ): Promise<string> {
    const bodyXml = buildSoapEnvelope(serviceType, action, args);
    const url = `${this.protocol}://${this.host}:${this.port}${controlPath}`;
    const headers: Record<string, string> = {
      "Content-Type": 'text/xml; charset="utf-8"',
      SOAPAction: `${serviceType}#${action}`,
    };

    const response = await this.requestWithDigestAuth("POST", url, headers, Buffer.from(bodyXml, "utf8"));
    const responseText = response.body.toString("utf8");

    if (response.statusCode < 200 || response.statusCode >= 300) {
      const fault = extractTagText(responseText, "errorDescription") ?? extractTagText(responseText, "faultstring");
      this.logger.warn(
        { action, statusCode: response.statusCode, fault },
        "FRITZ!Box TR-064 SOAP request failed",
      );
      throw new Error(
        `FRITZ!Box TR-064 ${action} failed (HTTP ${response.statusCode}${fault ? `: ${fault}` : ""})`,
      );
    }

    return responseText;
  }

  private async requestUrl(method: "GET" | "POST", url: string): Promise<HttpResponsePayload> {
    return this.requestWithDigestAuth(method, url, {});
  }

  private async requestWithDigestAuth(
    method: "GET" | "POST",
    url: string,
    headers: Readonly<Record<string, string>>,
    body?: Buffer,
  ): Promise<HttpResponsePayload> {
    const firstResponse = await this.performHttpRequest(method, url, headers, body);
    if (firstResponse.statusCode !== 401) {
      return firstResponse;
    }

    const wwwAuth = firstResponse.headers["www-authenticate"];
    const challengeHeader: string | undefined =
      typeof wwwAuth === "string" ? wwwAuth : undefined;
    if (!challengeHeader) {
      return firstResponse;
    }

    const parsedUrl = new URL(url);
    const requestUri = `${parsedUrl.pathname}${parsedUrl.search}`;
    const challenge = parseDigestChallenge(challengeHeader);
    if (!challenge) {
      const basicToken = Buffer.from(`${this.username}:${this.password}`, "utf8").toString("base64");
      return this.performHttpRequest(
        method,
        url,
        { ...headers, Authorization: `Basic ${basicToken}` },
        body,
      );
    }

    this.nonceCounter += 1;
    const authHeader = buildDigestAuthorizationHeader({
      challenge,
      username: this.username,
      password: this.password,
      method,
      uri: requestUri,
      nc: this.nonceCounter,
    });

    return this.performHttpRequest(
      method,
      url,
      { ...headers, Authorization: authHeader },
      body,
    );
  }

  private performHttpRequest(
    method: "GET" | "POST",
    url: string,
    headers: Readonly<Record<string, string>>,
    body?: Buffer,
  ): Promise<HttpResponsePayload> {
    return new Promise<HttpResponsePayload>((resolve, reject) => {
      const parsed = new URL(url);
      const isHttps = parsed.protocol === "https:";
      const reqHeaders: Record<string, string> = { ...headers };
      if (body !== undefined) {
        reqHeaders["Content-Length"] = String(body.length);
      }

      const commonOptions: http.RequestOptions = {
        method,
        hostname: parsed.hostname,
        port: parsed.port ? Number.parseInt(parsed.port, 10) : isHttps ? 443 : 80,
        path: `${parsed.pathname}${parsed.search}`,
        headers: reqHeaders,
        timeout: this.timeoutMs,
      };

      const onResponse = (res: http.IncomingMessage): void => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer | string) => {
          chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        });
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
        res.on("error", reject);
      };

      const req = isHttps
        ? https.request(
            {
              ...commonOptions,
              rejectUnauthorized: !this.allowSelfSignedTls,
            },
            onResponse,
          )
        : http.request(commonOptions, onResponse);

      req.on("timeout", () => {
        req.destroy(new Error(`FRITZ!Box HTTP request timed out after ${this.timeoutMs} ms`));
      });
      req.on("error", reject);

      if (body !== undefined) {
        req.write(body);
      }
      req.end();
    });
  }
}

export function buildSoapEnvelope(
  serviceType: string,
  action: string,
  args: Readonly<Record<string, string>>,
): string {
  const argsXml = Object.entries(args)
    .map(([key, value]) => `<${key}>${escapeXml(value)}</${key}>`)
    .join("");

  return `<?xml version="1.0" encoding="utf-8"?>` +
    `<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">` +
    `<s:Body>` +
    `<u:${action} xmlns:u="${escapeXml(serviceType)}">${argsXml}</u:${action}>` +
    `</s:Body>` +
    `</s:Envelope>`;
}

export function buildContactXml(entry: {
  readonly uniqueId?: string;
  readonly realName: string;
  readonly number: string;
}): string {
  const uidPart = entry.uniqueId ? `<uniqueid>${escapeXml(entry.uniqueId)}</uniqueid>` : "";
  return (
    `<contact>` +
    `<category>0</category>` +
    `<person><realName>${escapeXml(entry.realName)}</realName></person>` +
    `<telephony nid="1"><number type="work" prio="1" id="0">${escapeXml(entry.number)}</number></telephony>` +
    uidPart +
    `</contact>`
  );
}

export function parsePhonebookXml(xml: string): readonly FritzPhonebookEntry[] {
  const contactBlocks = extractAllBlocks(xml, "contact");
  return contactBlocks.map((block) => {
    const uniqueId = extractTagText(block, "uniqueid")?.trim() ?? null;
    const realName = decodeXmlEntities(extractTagText(block, "realName") ?? "").trim();
    const numbers = extractAllTagTexts(block, "number")
      .map((n) => decodeXmlEntities(n).trim())
      .filter((n) => n.length > 0);
    return { uniqueId, realName, numbers };
  });
}

export function parseCallListXml(xml: string): readonly FritzCallListEntry[] {
  const callBlocks = extractAllBlocks(xml, "Call");
  return callBlocks.map((block) => {
    const durationRaw = decodeXmlEntities(extractTagText(block, "Duration") ?? "").trim();
    const pathText = decodeXmlEntities(extractTagText(block, "Path") ?? "").trim();
    return {
      id: decodeXmlEntities(extractTagText(block, "Id") ?? "").trim(),
      type: Number.parseInt(extractTagText(block, "Type") ?? "0", 10) || 0,
      caller: decodeXmlEntities(extractTagText(block, "Caller") ?? "").trim(),
      called: decodeXmlEntities(extractTagText(block, "Called") ?? "").trim(),
      calledNumber: decodeXmlEntities(extractTagText(block, "CalledNumber") ?? "").trim(),
      callerNumber: decodeXmlEntities(extractTagText(block, "CallerNumber") ?? "").trim(),
      name: decodeXmlEntities(extractTagText(block, "Name") ?? "").trim(),
      device: decodeXmlEntities(extractTagText(block, "Device") ?? "").trim(),
      port: decodeXmlEntities(extractTagText(block, "Port") ?? "").trim(),
      dateRaw: decodeXmlEntities(extractTagText(block, "Date") ?? "").trim(),
      durationRaw,
      durationSec: parseFritzDurationToSeconds(durationRaw),
      path: pathText.length > 0 ? pathText : null,
    };
  });
}

export function parseTamListXml(xml: string): readonly FritzTamInfo[] {
  const blocks = extractAllBlocks(xml, "Item");
  return blocks.map((block) => ({
    index: Number.parseInt(extractTagText(block, "Index") ?? "0", 10) || 0,
    display: (extractTagText(block, "Display") ?? "0").trim() === "1",
    enable: (extractTagText(block, "Enable") ?? "0").trim() === "1",
    name: decodeXmlEntities(extractTagText(block, "Name") ?? "").trim(),
  }));
}

export function parseTamMessageListXml(
  xml: string,
  sid: string | null,
): readonly FritzTamMessage[] {
  const messageBlocks = extractAllBlocks(xml, "Message");
  return messageBlocks.map((block) => {
    const durationRaw = decodeXmlEntities(extractTagText(block, "Duration") ?? "").trim();
    return {
      index: Number.parseInt(extractTagText(block, "Index") ?? "0", 10) || 0,
      tam: Number.parseInt(extractTagText(block, "Tam") ?? "0", 10) || 0,
      called: decodeXmlEntities(extractTagText(block, "Called") ?? "").trim(),
      number: decodeXmlEntities(extractTagText(block, "Number") ?? "").trim(),
      name: decodeXmlEntities(extractTagText(block, "Name") ?? "").trim(),
      dateRaw: decodeXmlEntities(extractTagText(block, "Date") ?? "").trim(),
      durationRaw,
      durationSec: parseFritzDurationToSeconds(durationRaw),
      inbook: (extractTagText(block, "Inbook") ?? "0").trim() === "1",
      isNew: (extractTagText(block, "New") ?? "0").trim() === "1",
      path: decodeXmlEntities(extractTagText(block, "Path") ?? "").trim(),
      sid,
    };
  });
}

/**
 * FRITZ!OS call/TAM list durations are formatted as "h:mm" (hours:minutes) where
 * AVM rounds minutes up (e.g. "0:01" = up to 1 minute).
 */
export function parseFritzDurationToSeconds(raw: string): number {
  const parts = raw.split(":").map((part) => Number.parseInt(part.trim(), 10));
  if (parts.length === 2 && !Number.isNaN(parts[0] ?? NaN) && !Number.isNaN(parts[1] ?? NaN)) {
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60;
  }
  if (
    parts.length === 3 &&
    !Number.isNaN(parts[0] ?? NaN) &&
    !Number.isNaN(parts[1] ?? NaN) &&
    !Number.isNaN(parts[2] ?? NaN)
  ) {
    return (parts[0] ?? 0) * 3600 + (parts[1] ?? 0) * 60 + (parts[2] ?? 0);
  }
  return 0;
}

export function parseDigestChallenge(headerValue: string): DigestChallenge | null {
  if (!headerValue.trim().toLowerCase().startsWith("digest ")) {
    return null;
  }
  const params = new Map<string, string>();
  const re = /([a-zA-Z0-9_-]+)=(?:"([^"]*)"|([^,\s]+))/g;
  let match: RegExpExecArray | null = re.exec(headerValue);
  while (match !== null) {
    const key = match[1]?.toLowerCase();
    const val = match[2] ?? match[3] ?? "";
    if (key) {
      params.set(key, val);
    }
    match = re.exec(headerValue);
  }

  const realm = params.get("realm");
  const nonce = params.get("nonce");
  if (!realm || !nonce) {
    return null;
  }

  return {
    realm,
    nonce,
    qop: params.get("qop"),
    opaque: params.get("opaque"),
    algorithm: params.get("algorithm"),
  };
}

export function buildDigestAuthorizationHeader(input: {
  readonly challenge: DigestChallenge;
  readonly username: string;
  readonly password: string;
  readonly method: string;
  readonly uri: string;
  readonly nc: number;
  readonly cnonce?: string;
}): string {
  const algRaw = (input.challenge.algorithm ?? "MD5").toUpperCase();
  const hashAlg = algRaw.startsWith("SHA-256") ? "sha256" : "md5";
  const hash = (data: string): string => crypto.createHash(hashAlg).update(data, "utf8").digest("hex");

  const cnonce = input.cnonce ?? crypto.randomBytes(8).toString("hex");
  const ncHex = input.nc.toString(16).padStart(8, "0");

  let ha1 = hash(`${input.username}:${input.challenge.realm}:${input.password}`);
  if (algRaw.endsWith("-SESS")) {
    ha1 = hash(`${ha1}:${input.challenge.nonce}:${cnonce}`);
  }
  const ha2 = hash(`${input.method}:${input.uri}`);

  const qopTokens = (input.challenge.qop ?? "")
    .split(",")
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0);
  const selectedQop = qopTokens.includes("auth") ? "auth" : undefined;

  const responseDigest = selectedQop
    ? hash(`${ha1}:${input.challenge.nonce}:${ncHex}:${cnonce}:${selectedQop}:${ha2}`)
    : hash(`${ha1}:${input.challenge.nonce}:${ha2}`);

  const parts: string[] = [
    `username="${escapeQuoted(input.username)}"`,
    `realm="${escapeQuoted(input.challenge.realm)}"`,
    `nonce="${escapeQuoted(input.challenge.nonce)}"`,
    `uri="${escapeQuoted(input.uri)}"`,
    `response="${responseDigest}"`,
  ];

  if (input.challenge.algorithm) {
    parts.push(`algorithm=${input.challenge.algorithm}`);
  }
  if (selectedQop) {
    parts.push(`qop=${selectedQop}`);
    parts.push(`nc=${ncHex}`);
    parts.push(`cnonce="${cnonce}"`);
  }
  if (input.challenge.opaque) {
    parts.push(`opaque="${escapeQuoted(input.challenge.opaque)}"`);
  }

  return `Digest ${parts.join(", ")}`;
}

function escapeQuoted(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function decodeXmlEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_match, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_match, dec: string) =>
      String.fromCodePoint(Number.parseInt(dec, 10)),
    )
    .replace(/&amp;/g, "&");
}

function extractTagText(xml: string, tagName: string): string | null {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, "i");
  const match = re.exec(xml);
  return match ? (match[1] ?? "") : null;
}

function extractAllTagTexts(xml: string, tagName: string): readonly string[] {
  const re = new RegExp(`<${tagName}(?:\\s[^>]*)?>([\\s\\S]*?)</${tagName}>`, "gi");
  const results: string[] = [];
  let match = re.exec(xml);
  while (match !== null) {
    results.push(match[1] ?? "");
    match = re.exec(xml);
  }
  return results;
}

function extractAllBlocks(xml: string, tagName: string): readonly string[] {
  return extractAllTagTexts(xml, tagName);
}
