/**
 * eNSP Pro platform REST client.
 *
 * The platform creates a browser session for visitors: GET /api/login?service=
 * redirects and sets csrfToken + JSESSIONID. Devices have no TCP console port,
 * so the REST client is only used for login and sandbox/device discovery.
 */

import * as https from "node:https";
import { URL } from "node:url";

const DEFAULT_PORT = 8443;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;

export type EnspSandbox = {
  id: number;
  name: string;
  status: number | null;
  deviceCount: number;
  devices: EnspDevice[];
};

export type EnspDevice = {
  sandboxId: number;
  sandboxName: string;
  nodeId: number;
  name: string;
  deviceType: string;
  status: number | null;
  hostIp: string;
  manageIp: string;
};

type ResponseHeaders = {
  get(name: string): string | string[] | undefined;
  getSetCookie(): string[];
};

type PlatformResponse = {
  statusCode: number;
  headers: ResponseHeaders;
  text: string;
};

type RequestOptions = {
  method?: string;
  headers?: Record<string, string>;
  body?: string | null;
  timeoutMs?: number;
  rejectUnauthorized?: boolean;
};

function createCookieJar() {
  const cookies = new Map<string, string>();
  return {
    absorb(headers: ResponseHeaders) {
      for (const raw of headers.getSetCookie()) {
        const pair = String(raw).split(";")[0] ?? "";
        const index = pair.indexOf("=");
        if (index > 0) cookies.set(pair.slice(0, index).trim(), pair.slice(index + 1).trim());
      }
    },
    header() {
      return [...cookies].map(([key, value]) => `${key}=${value}`).join("; ");
    },
    get size() {
      return cookies.size;
    },
  };
}

function requestOnce(target: string, options: RequestOptions): Promise<PlatformResponse> {
  const {
    method = "GET",
    headers = {},
    body = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    rejectUnauthorized = false,
  } = options;
  return new Promise((resolve, reject) => {
    const url = new URL(target);
    const payload = body == null ? null : Buffer.from(body, "utf8");
    const req = https.request(
      {
        host: url.hostname,
        port: Number(url.port || 443),
        path: `${url.pathname}${url.search}`,
        method,
        headers: {
          ...headers,
          ...(payload ? { "content-length": String(payload.length) } : {}),
        },
        rejectUnauthorized,
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode || 0,
            headers: {
              get: (name) => res.headers[String(name).toLowerCase()],
              getSetCookie: () => {
                const raw = res.headers["set-cookie"];
                if (!raw) return [];
                return Array.isArray(raw) ? raw : [raw];
              },
            },
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error(`eNSP Pro request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function normalizeHost(host: unknown): string {
  const trimmed = String(host ?? "").trim();
  if (!trimmed) throw new Error("eNSP Pro platform address is required");
  return trimmed.replace(/^https?:\/\//iu, "").replace(/\/+$/u, "");
}

function parseJsonOrThrow(text: string, path: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`eNSP Pro API ${path} did not return JSON`);
  }
}

export class EnspPlatformClient {
  readonly host: string;
  readonly port: number;
  readonly timeoutMs: number;
  private readonly jar = createCookieJar();
  private readonly baseUrl: string;

  constructor(options: { host: string; port?: number; timeoutMs?: number }) {
    this.host = normalizeHost(options.host);
    this.port = Number(options.port) || DEFAULT_PORT;
    this.timeoutMs = Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS;
    this.baseUrl = `https://${this.host}:${this.port}`;
  }

  get cookieHeader(): string {
    return this.jar.header();
  }

  async request(pathOrUrl: string, options: RequestOptions = {}): Promise<PlatformResponse> {
    let target = pathOrUrl.startsWith("http") ? pathOrUrl : `${this.baseUrl}${pathOrUrl}`;
    let method = options.method || "GET";
    let body = options.body ?? null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const cookie = this.jar.header();
      const res = await requestOnce(target, {
        method,
        body,
        timeoutMs: this.timeoutMs,
        headers: {
          ...(cookie ? { cookie } : {}),
          ...(options.headers || {}),
        },
      });
      this.jar.absorb(res.headers);
      const location = res.headers.get("location");
      if (res.statusCode >= 300 && res.statusCode < 400 && typeof location === "string") {
        target = new URL(location, target).toString();
        // Redirects are followed as plain GETs, matching a browser hop.
        method = "GET";
        body = null;
        continue;
      }
      return res;
    }
    throw new Error("eNSP Pro login exceeded the redirect limit");
  }

  async login(): Promise<{ username?: string; projectId?: number }> {
    await this.request(`/api/login?service=${encodeURIComponent(this.baseUrl)}`);
    const info = await this.request("/api/getUserInfo");
    const payload = parseJsonOrThrow(info.text, "/api/getUserInfo");
    if (payload.code !== 0 || !payload.data) {
      throw new Error(`eNSP Pro login failed: ${payload.message || "no user info"}`);
    }
    return payload.data;
  }

  async listDevices(): Promise<{ sandboxes: EnspSandbox[]; devices: EnspDevice[] }> {
    const res = await this.request("/service/ensp/sandbox/getByPage", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ projectId: 1, currentPage: 1, pageSize: 50 }),
    });
    const payload = parseJsonOrThrow(res.text, "/service/ensp/sandbox/getByPage");
    if (payload.code !== 0) {
      throw new Error(`eNSP Pro sandbox list failed: ${payload.message || payload.code}`);
    }
    const sandboxes: EnspSandbox[] = [];
    const devices: EnspDevice[] = [];
    for (const sandbox of Array.isArray(payload.data) ? payload.data : []) {
      const sandboxDevices: EnspDevice[] = [];
      for (const device of Array.isArray(sandbox.devices) ? sandbox.devices : []) {
        const record: EnspDevice = {
          sandboxId: Number(sandbox.id),
          sandboxName: String(sandbox.name ?? ""),
          nodeId: Number(device.id),
          name: String(device.name ?? ""),
          deviceType: String(device.deviceType?.name || device.deviceType?.type || ""),
          status: device.status ?? device.sandboxStatus ?? null,
          hostIp: String(device.hostIp || ""),
          manageIp: String(device.manageIp || ""),
        };
        sandboxDevices.push(record);
        devices.push(record);
      }
      sandboxes.push({
        id: Number(sandbox.id),
        name: String(sandbox.name ?? ""),
        status: sandbox.status ?? null,
        deviceCount: sandboxDevices.length,
        devices: sandboxDevices,
      });
    }
    return { sandboxes, devices };
  }

  async startDevice(sandboxId: number, nodeId: number): Promise<void> {
    await this.deviceAction("batchStart", sandboxId, nodeId);
  }

  async stopDevice(sandboxId: number, nodeId: number): Promise<void> {
    await this.deviceAction("batchStop", sandboxId, nodeId);
  }

  private async deviceAction(action: "batchStart" | "batchStop", sandboxId: number, nodeId: number): Promise<void> {
    const res = await this.request(`/service/ensp/device/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sandboxId: Number(sandboxId), deviceIds: [Number(nodeId)] }),
    });
    const payload = parseJsonOrThrow(res.text, `/service/ensp/device/${action}`);
    if (payload.code !== 0) {
      throw new Error(`eNSP Pro ${action} failed: ${payload.message || payload.code}`);
    }
  }
}

export { DEFAULT_PORT };
