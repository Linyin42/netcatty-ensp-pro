/**
 * eNSP Pro device console over SockJS + STOMP.
 *
 * eNSP Pro devices have no TCP/Telnet console. The web client opens a SockJS
 * WebSocket, connects STOMP, subscribes to /user/topic/console/message/... and
 * sends keystrokes to /app/console/message/...
 */

import { EventEmitter } from "node:events";
import * as crypto from "node:crypto";
import * as https from "node:https";

const NUL = "\u0000";
const SUB_PREFIX = "/user/topic";
const SEND_PREFIX = "/app";
const GLOBAL_PING_MS = 3000;
const CONSOLE_HEARTBEAT_MS = 30_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;

function encodeClientFrame(text: string): Buffer {
  const payload = Buffer.from(text, "utf8");
  const mask = crypto.randomBytes(4);
  let header: Buffer;
  if (payload.length < 126) {
    header = Buffer.from([0x81, 0x80 | payload.length]);
  } else if (payload.length < 65_536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i += 1) masked[i] = payload[i]! ^ mask[i % 4]!;
  return Buffer.concat([header, mask, masked]);
}

function readFrames(
  buffer: Buffer,
  onText: (text: string) => void,
  onClose: () => void,
): Buffer {
  let rest = buffer;
  for (;;) {
    if (rest.length < 2) return rest;
    const opcode = rest[0]! & 0x0f;
    const masked = (rest[1]! & 0x80) !== 0;
    let length = rest[1]! & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (rest.length < 4) return rest;
      length = rest.readUInt16BE(2);
      offset = 4;
    } else if (length === 127) {
      if (rest.length < 10) return rest;
      length = Number(rest.readBigUInt64BE(2));
      offset = 10;
    }
    const maskKey = masked ? rest.subarray(offset, offset + 4) : null;
    if (masked) offset += 4;
    if (rest.length < offset + length) return rest;
    let payload = rest.subarray(offset, offset + length);
    rest = rest.subarray(offset + length);
    if (maskKey) {
      const unmasked = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i += 1) unmasked[i] = payload[i]! ^ maskKey[i % 4]!;
      payload = unmasked;
    }
    if (opcode === 0x8) {
      onClose();
      return Buffer.alloc(0);
    }
    if (opcode === 0x9) continue;
    if (opcode === 0x1) onText(payload.toString("utf8"));
  }
}

function stompFrame(command: string, headers: Record<string, string>, body = ""): string {
  const lines = [command, ...Object.entries(headers || {}).map(([key, value]) => `${key}:${value}`)];
  if (body) {
    lines.push(`content-length:${Buffer.byteLength(body, "utf8")}`);
    lines.push("content-type:text/plain;charset=UTF-8");
  }
  return `${lines.join("\n")}\n\n${body}${NUL}`;
}

function parseStompFrames(sockJsPayload: unknown): Array<{ command: string; headers: Record<string, string>; body: string }> {
  const out: Array<{ command: string; headers: Record<string, string>; body: string }> = [];
  if (!Array.isArray(sockJsPayload)) return out;
  for (const raw of sockJsPayload) {
    const text = String(raw || "");
    const headEnd = text.indexOf("\n\n");
    const head = headEnd === -1 ? text : text.slice(0, headEnd);
    const body = headEnd === -1 ? "" : text.slice(headEnd + 2).replace(/\u0000/gu, "");
    const lines = head.split("\n");
    const command = (lines[0] || "").trim();
    const headers: Record<string, string> = {};
    for (const line of lines.slice(1)) {
      const index = line.indexOf(":");
      if (index > 0) headers[line.slice(0, index).trim()] = line.slice(index + 1).trim();
    }
    out.push({ command, headers, body });
  }
  return out;
}

export type EnspConsoleOptions = {
  host: string;
  port?: number;
  sandboxId: number;
  nodeId: number;
  cookie?: string;
  connectTimeoutMs?: number;
};

export class EnspConsole extends EventEmitter {
  readonly host: string;
  readonly port: number;
  readonly sandboxId: number;
  readonly nodeId: number;
  readonly connectTimeoutMs: number;
  private readonly cookie: string;
  private socket: import("node:net").Socket | null = null;
  private buffer = Buffer.alloc(0);
  private opened = false;
  private connected = false;
  private closed = false;
  private pending: string[] = [];
  private timers: NodeJS.Timeout[] = [];
  private subId = 0;

  constructor(options: EnspConsoleOptions) {
    super();
    this.host = String(options.host || "")
      .trim()
      .replace(/^https?:\/\//iu, "")
      .replace(/\/+$/u, "");
    this.port = Number(options.port) || 8443;
    this.sandboxId = Number(options.sandboxId);
    this.nodeId = Number(options.nodeId);
    this.cookie = options.cookie || "";
    this.connectTimeoutMs = Number(options.connectTimeoutMs) || DEFAULT_CONNECT_TIMEOUT_MS;
  }

  get destination(): string {
    return `${SEND_PREFIX}/console/message/${this.sandboxId}/${this.nodeId}`;
  }

  private async openSocket(): Promise<void> {
    const key = crypto.randomBytes(16).toString("base64");
    const path = `/web.socket/000/${crypto.randomBytes(8).toString("hex")}/websocket`;
    const baseUrl = `https://${this.host}:${this.port}`;
    return new Promise((resolve, reject) => {
      const req = https.request({
        host: this.host,
        port: this.port,
        path,
        headers: {
          connection: "Upgrade",
          upgrade: "websocket",
          "sec-websocket-version": "13",
          "sec-websocket-key": key,
          origin: baseUrl,
          ...(this.cookie ? { cookie: this.cookie } : {}),
        },
        rejectUnauthorized: false,
        timeout: this.connectTimeoutMs,
      });
      req.on("upgrade", (_res, socket) => {
        this.socket = socket;
        socket.on("data", (chunk) => this.onSocketData(chunk));
        socket.on("close", () => this.handleClose("socket closed"));
        socket.on("error", (err) => this.emit("error", err));
        resolve();
      });
      req.on("response", (res) => {
        reject(new Error(`eNSP console WebSocket rejected (HTTP ${res.statusCode})`));
      });
      req.on("timeout", () => req.destroy(new Error("eNSP console WebSocket timed out")));
      req.on("error", reject);
      req.end();
    });
  }

  private onSocketData(chunk: Buffer): void {
    this.buffer = readFrames(
      Buffer.concat([this.buffer, chunk]),
      (text) => this.onSocketText(text),
      () => this.handleClose("socket closed"),
    );
  }

  private onSocketText(text: string): void {
    if (text.startsWith("o")) {
      this.opened = true;
      this.flushPending();
      return;
    }
    if (!text.startsWith("a")) return;
    let payload: unknown;
    try {
      payload = JSON.parse(text.slice(1));
    } catch {
      return;
    }
    for (const frame of parseStompFrames(payload)) {
      if (frame.command === "CONNECTED") {
        this.connected = true;
        continue;
      }
      if (frame.command !== "MESSAGE") continue;
      // The console heartbeat topic answers plain true/false; protocol noise.
      if (frame.body.trim() === "true" || frame.body.trim() === "false") continue;
      if (frame.body) this.emit("data", frame.body);
    }
  }

  private sendRawSocket(text: string): boolean {
    if (!this.socket || this.closed) return false;
    if (!this.opened) {
      this.pending.push(text);
      return true;
    }
    try {
      this.socket.write(encodeClientFrame(JSON.stringify([text])));
      return true;
    } catch {
      return false;
    }
  }

  private flushPending(): void {
    const queued = this.pending;
    this.pending = [];
    for (const text of queued) this.sendRawSocket(text);
  }

  private sendStomp(command: string, headers: Record<string, string>, body = ""): boolean {
    return this.sendRawSocket(stompFrame(command, headers, body));
  }

  private subscribe(destination: string): boolean {
    this.subId += 1;
    return this.sendStomp("SUBSCRIBE", { id: `sub-${this.subId}`, destination });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      if (typeof timer.unref === "function") timer.unref();
    });
  }

  async connect(): Promise<void> {
    await this.openSocket();
    const openDeadline = Date.now() + this.connectTimeoutMs;
    while (!this.opened && Date.now() < openDeadline) await this.sleep(100);
    if (!this.opened) throw new Error("eNSP console SockJS socket did not open");

    this.sendStomp("CONNECT", { "accept-version": "1.2,1.1,1.0", host: this.host, "heart-beat": "0,0" });
    const stompDeadline = Date.now() + this.connectTimeoutMs;
    while (!this.connected && Date.now() < stompDeadline) await this.sleep(100);
    if (!this.connected) throw new Error("eNSP console STOMP broker did not connect");

    this.subscribe(`${SUB_PREFIX}/console/message/${this.sandboxId}/${this.nodeId}`);
    this.subscribe(`${SUB_PREFIX}/console/heartbeat/${this.sandboxId}/${this.nodeId}`);
    await this.sleep(300);
    this.sendStomp("SEND", { destination: `${SEND_PREFIX}/console/connect/${this.sandboxId}/${this.nodeId}` });
    await this.sleep(800);

    this.timers.push(setInterval(() => {
      this.sendStomp("SEND", { destination: `${SEND_PREFIX}${SUB_PREFIX}/ping` }, "ping");
    }, GLOBAL_PING_MS));
    this.timers.push(setInterval(() => {
      this.sendStomp("SEND", { destination: `${SEND_PREFIX}/console/heartbeat/${this.sandboxId}/${this.nodeId}` });
    }, CONSOLE_HEARTBEAT_MS));
    for (const timer of this.timers) {
      if (typeof timer.unref === "function") timer.unref();
    }
    // The eNSP console starts forwarding keystrokes only after the first Enter.
    this.write("\r");
  }

  write(data: string): boolean {
    if (this.closed) return false;
    return this.sendStomp("SEND", { destination: this.destination }, String(data ?? ""));
  }

  private handleClose(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.clearTimers();
    this.emit("close", reason || "closed");
  }

  private clearTimers(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
  }

  close(): void {
    if (this.closed) return;
    try {
      this.sendStomp("SEND", { destination: `${SEND_PREFIX}/console/close/${this.sandboxId}/${this.nodeId}` });
    } catch {
      // The socket may already be gone; closing locally is what matters.
    }
    this.closed = true;
    this.clearTimers();
    try {
      this.socket?.destroy();
    } catch {
      // ignore
    }
    this.emit("close", "closed by client");
  }
}

export { encodeClientFrame, parseStompFrames, stompFrame };
