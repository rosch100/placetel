import net from "node:net";
import type { Logger } from "pino";

export type FritzCallMonitorEvent =
  | {
      readonly kind: "RING";
      readonly timestampRaw: string;
      readonly connectionId: string;
      readonly caller: string;
      readonly called: string;
      readonly line: string;
    }
  | {
      readonly kind: "CALL";
      readonly timestampRaw: string;
      readonly connectionId: string;
      readonly extension: string;
      readonly caller: string;
      readonly called: string;
      readonly line: string;
    }
  | {
      readonly kind: "CONNECT";
      readonly timestampRaw: string;
      readonly connectionId: string;
      readonly extension: string;
      readonly number: string;
    }
  | {
      readonly kind: "DISCONNECT";
      readonly timestampRaw: string;
      readonly connectionId: string;
      readonly durationSec: number;
    };

/**
 * Parses one semicolon-delimited line from the FRITZ!Box CallMonitor (TCP port 1012).
 */
export function parseCallMonitorLine(rawLine: string): FritzCallMonitorEvent | null {
  const line = rawLine.trim();
  if (!line) {
    return null;
  }

  const parts = line.split(";");
  const timestampRaw = parts[0]?.trim() ?? "";
  const eventType = parts[1]?.trim() ?? "";
  const connectionId = parts[2]?.trim() ?? "";

  if (!timestampRaw || !connectionId) {
    return null;
  }

  switch (eventType) {
    case "RING":
      return {
        kind: "RING",
        timestampRaw,
        connectionId,
        caller: (parts[3] ?? "").trim(),
        called: (parts[4] ?? "").trim(),
        line: (parts[5] ?? "").trim(),
      };

    case "CALL":
      return {
        kind: "CALL",
        timestampRaw,
        connectionId,
        extension: (parts[3] ?? "").trim(),
        caller: (parts[4] ?? "").trim(),
        called: (parts[5] ?? "").trim(),
        line: (parts[6] ?? "").trim(),
      };

    case "CONNECT":
      return {
        kind: "CONNECT",
        timestampRaw,
        connectionId,
        extension: (parts[3] ?? "").trim(),
        number: (parts[4] ?? "").trim(),
      };

    case "DISCONNECT": {
      const durationSec = Number.parseInt((parts[3] ?? "0").trim(), 10);
      return {
        kind: "DISCONNECT",
        timestampRaw,
        connectionId,
        durationSec: Number.isNaN(durationSec) ? 0 : Math.max(0, durationSec),
      };
    }

    default:
      return null;
  }
}

export interface FritzCallMonitorClientOptions {
  readonly host: string;
  readonly port: number;
  readonly logger: Logger;
  readonly onEvent: (event: FritzCallMonitorEvent) => Promise<void> | void;
  readonly initialReconnectDelayMs?: number;
  readonly maxReconnectDelayMs?: number;
}

export class FritzCallMonitorClient {
  private readonly host: string;
  private readonly port: number;
  private readonly logger: Logger;
  private readonly onEvent: (event: FritzCallMonitorEvent) => Promise<void> | void;
  private readonly initialReconnectDelayMs: number;
  private readonly maxReconnectDelayMs: number;

  private socket: net.Socket | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempts = 0;
  private stopped = true;
  private buffer = "";
  private connected = false;

  public constructor(options: FritzCallMonitorClientOptions) {
    this.host = options.host;
    this.port = options.port;
    this.logger = options.logger;
    this.onEvent = options.onEvent;
    this.initialReconnectDelayMs = options.initialReconnectDelayMs ?? 2000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 60_000;
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.connect();
  }

  public stop(): void {
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.removeAllListeners();
      this.socket.destroy();
      this.socket = null;
    }
  }

  private connect(): void {
    if (this.stopped) {
      return;
    }

    this.buffer = "";
    const socket = net.createConnection({ host: this.host, port: this.port });
    this.socket = socket;

    socket.on("connect", () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.logger.info(
        { host: this.host, port: this.port },
        "Connected to FRITZ!Box CallMonitor",
      );
    });

    socket.on("data", (chunk: Buffer) => {
      this.buffer += chunk.toString("utf8");
      const lines = this.buffer.split(/\r?\n/);
      this.buffer = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = parseCallMonitorLine(line);
        if (parsed) {
          void Promise.resolve(this.onEvent(parsed)).catch((err: unknown) => {
            this.logger.error({ err, eventKind: parsed.kind }, "CallMonitor event handler failed");
          });
        }
      }
    });

    socket.on("error", (err: Error) => {
      this.connected = false;
      this.logger.warn(
        { err: err.message, host: this.host, port: this.port },
        "FRITZ!Box CallMonitor socket error; will retry",
      );
    });

    socket.on("close", () => {
      this.connected = false;
      this.socket = null;
      if (!this.stopped) {
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer || this.stopped) {
      return;
    }
    const delayMs = Math.min(
      this.maxReconnectDelayMs,
      this.initialReconnectDelayMs * 2 ** Math.min(this.reconnectAttempts, 5),
    );
    this.reconnectAttempts += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delayMs);
    this.reconnectTimer.unref();
  }
}
