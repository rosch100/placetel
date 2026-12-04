import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { openDatabase } from "../../src/db/database.js";
import { SpamfilterRepository } from "../../src/db/repositories.js";
import { parseCallMonitorLine } from "../../src/fritz/callmonitor.js";
import {
  buildContactXml,
  buildDigestAuthorizationHeader,
  buildSoapEnvelope,
  decodeXmlEntities,
  parseCallListXml,
  parseDigestChallenge,
  parseFritzDurationToSeconds,
  parsePhonebookXml,
  parseTamListXml,
  parseTamMessageListXml,
} from "../../src/fritz/tr064-client.js";
import { createLogger } from "../../src/logger.js";
import { computeSlackSignature, verifySlackSignature } from "../../src/notifications/slack.js";
import {
  analyzePcmWavBuffer,
  resolveSafeStoragePath,
  VoicemailAudioService,
} from "../../src/voicemail/audio.js";
import {
  generateVoicemailDownloadToken,
  hashVoicemailDownloadToken,
} from "../../src/voicemail/download-tokens.js";
import { createSyntheticWavBuffer } from "../helpers/test-config.js";

describe("FRITZ!Box TR-064 XML & Digest Auth helpers", () => {
  it("parses RFC 2617 Digest challenge and builds valid Authorization header", () => {
    const header =
      'Digest realm="HTTPS Access", nonce="ABCDEF123456", qop="auth", algorithm=MD5, opaque="001122"';
    const challenge = parseDigestChallenge(header);
    expect(challenge).not.toBeNull();
    expect(challenge?.realm).toBe("HTTPS Access");
    expect(challenge?.nonce).toBe("ABCDEF123456");

    const auth = buildDigestAuthorizationHeader({
      challenge: challenge!,
      username: "spamfilter-bot",
      password: "secret",
      method: "POST",
      uri: "/upnp/control/x_contact",
      nc: 1,
      cnonce: "deadbeef01020304",
    });

    expect(auth).toContain('username="spamfilter-bot"');
    expect(auth).toContain('realm="HTTPS Access"');
    expect(auth).toContain("qop=auth");
    expect(auth).toContain("nc=00000001");
    expect(auth).toContain('opaque="001122"');
    expect(auth).toMatch(/response="[a-f0-9]{32}"/);
  });

  it("escapes SOAP arguments and contact XML safely", () => {
    const contact = buildContactXml({
      realName: 'Spam & "Werbung" <Test>',
      number: "04099887766",
    });
    expect(contact).toContain("Spam &amp; &quot;Werbung&quot; &lt;Test&gt;");
    expect(contact).toContain("<number type=\"work\" prio=\"1\" id=\"0\">04099887766</number>");

    const soap = buildSoapEnvelope(
      "urn:dslforum-org:service:X_AVM-DE_OnTel:1",
      "SetPhonebookEntryUID",
      { NewPhonebookID: "2", NewPhonebookEntryData: contact },
    );
    expect(soap).toContain("<u:SetPhonebookEntryUID");
    expect(soap).toContain("&lt;contact&gt;");
  });

  it("parses FRITZ!Box Phonebook, CallList, TAM list, and TAM messages", () => {
    const pbXml = `
      <phonebooks>
        <phonebook name="Spam-Blocklist">
          <contact>
            <person><realName>Spam &amp; Co</realName></person>
            <telephony><number>04099887766</number></telephony>
            <uniqueid>42</uniqueid>
          </contact>
        </phonebook>
      </phonebooks>`;
    const entries = parsePhonebookXml(pbXml);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toEqual({
      uniqueId: "42",
      realName: "Spam & Co",
      numbers: ["04099887766"],
    });

    const callListXml = `
      <root>
        <Call>
          <Id>101</Id>
          <Type>2</Type>
          <Caller>04099887766</Caller>
          <Called>080414390133</Called>
          <CalledNumber>080414390133</CalledNumber>
          <Date>04.12.26 14:22</Date>
          <Duration>0:01</Duration>
        </Call>
      </root>`;
    const calls = parseCallListXml(callListXml);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.id).toBe("101");
    expect(calls[0]?.durationSec).toBe(60);

    const tamList = parseTamListXml(
      decodeXmlEntities(
        "&lt;List&gt;&lt;Item&gt;&lt;Index&gt;0&lt;/Index&gt;&lt;Display&gt;1&lt;/Display&gt;&lt;Enable&gt;1&lt;/Enable&gt;&lt;Name&gt;Screening-AB&lt;/Name&gt;&lt;/Item&gt;&lt;/List&gt;",
      ),
    );
    expect(tamList).toEqual([{ index: 0, display: true, enable: true, name: "Screening-AB" }]);

    const tamMsgs = parseTamMessageListXml(
      `<Root>
        <Message>
          <Index>7</Index>
          <Tam>0</Tam>
          <Called>080414390133</Called>
          <Date>04.12.26 15:01</Date>
          <Duration>0:01</Duration>
          <Inbook>0</Inbook>
          <Name></Name>
          <New>1</New>
          <Number>04099887766</Number>
          <Path>/download.lua?path=/data/tam/rec/rec.0.007</Path>
        </Message>
      </Root>`,
      "abc123sid",
    );
    expect(tamMsgs).toHaveLength(1);
    expect(tamMsgs[0]?.index).toBe(7);
    expect(tamMsgs[0]?.sid).toBe("abc123sid");
    expect(parseFritzDurationToSeconds("0:02")).toBe(120);
  });
});

describe("FRITZ!Box CallMonitor parser", () => {
  it("parses RING, CALL, CONNECT, and DISCONNECT lines", () => {
    expect(
      parseCallMonitorLine("04.12.26 12:00:01;RING;0;04099887766;080414390133;SIP0;"),
    ).toEqual({
      kind: "RING",
      timestampRaw: "04.12.26 12:00:01",
      connectionId: "0",
      caller: "04099887766",
      called: "080414390133",
      line: "SIP0",
    });

    expect(
      parseCallMonitorLine("04.12.26 12:05:00;CALL;1;10;080414390133;03012345678;SIP0;"),
    ).toEqual({
      kind: "CALL",
      timestampRaw: "04.12.26 12:05:00",
      connectionId: "1",
      extension: "10",
      caller: "080414390133",
      called: "03012345678",
      line: "SIP0",
    });

    expect(parseCallMonitorLine("04.12.26 12:05:10;CONNECT;1;10;03012345678;")).toEqual({
      kind: "CONNECT",
      timestampRaw: "04.12.26 12:05:10",
      connectionId: "1",
      extension: "10",
      number: "03012345678",
    });

    expect(parseCallMonitorLine("04.12.26 12:06:00;DISCONNECT;1;50;")).toEqual({
      kind: "DISCONNECT",
      timestampRaw: "04.12.26 12:06:00",
      connectionId: "1",
      durationSec: 50,
    });

    expect(parseCallMonitorLine("")).toBeNull();
    expect(parseCallMonitorLine("invalid line")).toBeNull();
  });
});

describe("Voicemail audio analysis, path safety & tokens", () => {
  it("distinguishes spoken audio from silence and short hang-ups", () => {
    const logger = createLogger("silent");
    const service = new VoicemailAudioService({
      storageDir: "/tmp/test-vm",
      minDurationSec: 2,
      retentionDays: 30,
      convertMp3: false,
      logger,
    });

    const spokenWav = createSyntheticWavBuffer({ durationSec: 3.5, amplitude: 0.25 });
    const silentWav = createSyntheticWavBuffer({ durationSec: 4.0, amplitude: 0 });
    const shortWav = createSyntheticWavBuffer({ durationSec: 0.8, amplitude: 0.4 });

    expect(analyzePcmWavBuffer(spokenWav)?.durationSec).toBeCloseTo(3.5, 1);
    expect(service.analyzeAudio(spokenWav, 60).hasSpeech).toBe(true);
    expect(service.analyzeAudio(silentWav, 60).hasSpeech).toBe(false);
    expect(service.analyzeAudio(shortWav, 60).hasSpeech).toBe(false);
  });

  it("stores voicemail, transcodes WAV to MP3, and cleans up expired files", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "vm-audio-unit-"));
    const db = openDatabase(":memory:");
    const repo = new SpamfilterRepository(db);
    const logger = createLogger("silent");

    try {
      const service = new VoicemailAudioService({
        storageDir: tmpDir,
        minDurationSec: 2,
        retentionDays: 30,
        convertMp3: true,
        logger,
        transcodeWavToMp3Fn: (_wavPath, mp3Path) => {
          fs.writeFileSync(mp3Path, Buffer.from("ID3mock-mp3-bytes"));
          return Promise.resolve();
        },
      });

      const stored = await service.storeVoicemail({
        callId: "call-42",
        audioBuffer: createSyntheticWavBuffer({ durationSec: 3, amplitude: 0.25 }),
        contentType: "audio/wav",
        fallbackDurationSec: 60,
      });

      expect(stored.mimeType).toBe("audio/mpeg");
      expect(stored.filename).toBe("call-42.mp3");
      expect(stored.hasMessage).toBe(true);
      expect(fs.existsSync(stored.absolutePath)).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, "call-42.wav"))).toBe(false);

      const oldDate = "2026-10-01T10:00:00.000Z";
      repo.upsertCallEvent({
        callId: "call-42",
        fromRaw: "04099887766",
        fromE164: "+494099887766",
        block100Prefix: "+494099887",
        toNumber: "080414390133",
        direction: "in",
        spamScore: 60,
        scoreBreakdownJson: "[]",
        decision: "voicemail_spam",
        nowIso: oldDate,
      });
      repo.updateCallNotificationMetadata({
        callId: "call-42",
        voicemailPath: stored.relativePath,
        voicemailMime: stored.mimeType,
        hasVoicemailMessage: true,
        nowIso: oldDate,
      });

      const deleted = service.cleanupExpiredVoicemails(repo, new Date("2026-12-04T12:00:00.000Z"));
      expect(deleted).toBe(1);
      expect(fs.existsSync(stored.absolutePath)).toBe(false);
      expect(repo.getCallEvent("call-42")?.voicemail_path).toBeNull();
    } finally {
      db.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("blocks path traversal outside voicemail storageDir", () => {
    expect(resolveSafeStoragePath("/data/voicemails", "call-1.mp3")).toBe(
      "/data/voicemails/call-1.mp3",
    );
    expect(resolveSafeStoragePath("/data/voicemails", "../secret.txt")).toBeNull();
    expect(resolveSafeStoragePath("/data/voicemails", "/etc/passwd")).toBeNull();
  });

  it("hashes voicemail download tokens deterministically", () => {
    const { rawToken, tokenHash } = generateVoicemailDownloadToken("super-secret-key-1234");
    expect(hashVoicemailDownloadToken(rawToken, "super-secret-key-1234")).toBe(tokenHash);
    expect(hashVoicemailDownloadToken(rawToken, "other-secret-key-1234")).not.toBe(tokenHash);
  });

  it("verifies Slack signatures with replay-window check", () => {
    const secret = "slack-secret-123";
    const nowMs = Date.UTC(2026, 11, 4, 12, 0, 0);
    const ts = String(Math.floor(nowMs / 1000));
    const body = "payload=%7B%7D";
    const sig = computeSlackSignature(body, ts, secret);

    expect(
      verifySlackSignature({
        rawBody: body,
        signatureHeader: sig,
        timestampHeader: ts,
        signingSecret: secret,
        nowMs,
      }),
    ).toBe(true);

    expect(
      verifySlackSignature({
        rawBody: body,
        signatureHeader: sig,
        timestampHeader: String(Math.floor(nowMs / 1000) - 600),
        signingSecret: secret,
        nowMs,
      }),
    ).toBe(false);
  });
});
