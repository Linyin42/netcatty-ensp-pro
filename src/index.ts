/**
 * Netcatty eNSP Pro plugin.
 *
 * Registers:
 * - a connection Provider that opens an eNSP Pro device console through the
 *   platform's SockJS/STOMP relay;
 * - an importer Provider that discovers sandboxes/devices and creates one
 *   Netcatty host per device;
 * - a command that prints the JSON configuration for a manually-created host.
 */

import { randomUUID } from "node:crypto";
import {
  definePlugin,
  type PluginContext,
  type PluginReadableByteStream,
  type PluginWritableByteStream,
} from "@netcatty/plugin-sdk";
import { EnspConsole } from "./console.js";
import { EnspPlatformClient } from "./platform.js";
import { ensureHostPatched } from "./hostPatch.js";

const PLUGIN_ID = "com.linyin.ensp-pro";
const CONNECTION_ID = `${PLUGIN_ID}.connection`;
const IMPORTER_ID = `${PLUGIN_ID}.importer`;
const SETTING_HOST = `${PLUGIN_ID}.platformAddress`;
const SETTING_PORT = `${PLUGIN_ID}.platformPort`;
const SETTING_PASSWORD = `${PLUGIN_ID}.devicePassword`;
const SETTING_GROUP = `${PLUGIN_ID}.groupPrefix`;

// Netcatty launches the advanced utility runtime with a minimal environment.
// On Windows, Node's socket layer needs SystemRoot/windir to initialize
// Winsock; without it every connect fails with code UNKNOWN.
if (process.platform === "win32") {
  process.env.SystemRoot = process.env.SystemRoot || process.env.WINDIR || "C:\\Windows";
  process.env.windir = process.env.windir || process.env.SystemRoot;
}

const DEFAULT_HOST = "192.168.2.136";
const DEFAULT_PORT = 8443;
const MAX_IMPORT_FILE_BYTES = 1024 * 1024;
const MAX_BUFFERED_OUTPUT = 64 * 1024;

type PlatformConfig = {
  host: string;
  port: number;
};

type DeviceConfig = PlatformConfig & {
  sandboxId?: number;
  nodeId?: number;
  password?: string;
  sandboxName?: string;
  deviceName?: string;
  portExplicit?: boolean;
  profileId?: string;
};

type DeviceChoice = {
  sandboxId: number;
  nodeId: number;
  sandboxName: string;
  deviceName: string;
};

type RememberedDevice = DeviceChoice & {
  savedAt: number;
};

const REMEMBER_PREFIX = "ensp.remembered.";

// The renderer-side checkbox reports its state through the plugin command
// below. The value survives the quickPick round-trip and is consumed by
// selectDevice() when the user picks a device.
let rememberIntent = false;

function rememberKey(platform: PlatformConfig, profileId?: string): string {
  const identity = profileId?.trim() || `${platform.host}:${platform.port}`;
  return `${REMEMBER_PREFIX}${identity}`;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function optionalPositiveInteger(value: unknown): number | undefined {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : undefined;
}

function parseAddress(raw: unknown, fallbackPort: number): PlatformConfig {
  const value = String(raw ?? "").trim() || DEFAULT_HOST;
  try {
    const url = new URL(value.includes("://") ? value : `https://${value}`);
    const port = Number(url.port) || fallbackPort;
    return { host: url.hostname, port: Number.isInteger(port) && port > 0 ? port : DEFAULT_PORT };
  } catch {
    const withoutScheme = value.replace(/^https?:\/\//iu, "").replace(/\/+$/u, "");
    const match = /^(.*?):(\d+)$/u.exec(withoutScheme);
    if (match) return { host: match[1]!, port: Number(match[2]) };
    return { host: withoutScheme, port: fallbackPort };
  }
}

function normalizeConfig(raw: unknown): DeviceConfig {
  const value = asRecord(raw);
  const rawPort = Number(value.port);
  const portExplicit = Number.isInteger(rawPort) && rawPort > 0;
  const base = value.host === undefined
    ? { host: "", port: portExplicit ? rawPort : DEFAULT_PORT }
    : parseAddress(value.host, portExplicit ? rawPort : DEFAULT_PORT);
  return {
    ...base,
    portExplicit,
    ...(optionalPositiveInteger(value.sandboxId) === undefined ? {} : { sandboxId: optionalPositiveInteger(value.sandboxId) }),
    ...(optionalPositiveInteger(value.nodeId) === undefined ? {} : { nodeId: optionalPositiveInteger(value.nodeId) }),
    ...(typeof value.password === "string" && value.password.length > 0 ? { password: value.password } : {}),
    ...(typeof value.sandboxName === "string" ? { sandboxName: value.sandboxName } : {}),
    ...(typeof value.deviceName === "string" ? { deviceName: value.deviceName } : {}),
    ...(typeof value.profileId === "string" && value.profileId.trim() ? { profileId: value.profileId.trim() } : {}),
  };
}

async function readStringSetting(context: PluginContext, id: string): Promise<string | undefined> {
  try {
    const value = await context.settings.get<unknown>(id);
    return typeof value === "string" ? value : undefined;
  } catch {
    return undefined;
  }
}

async function readNumberSetting(context: PluginContext, id: string): Promise<number | undefined> {
  try {
    const value = await context.settings.get<unknown>(id);
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : undefined;
  } catch {
    return undefined;
  }
}

async function defaultPlatform(context: PluginContext): Promise<PlatformConfig> {
  const address = await readStringSetting(context, SETTING_HOST);
  const port = await readNumberSetting(context, SETTING_PORT);
  return parseAddress(address, port ?? DEFAULT_PORT);
}

async function resolvePlatform(context: PluginContext, config: DeviceConfig): Promise<PlatformConfig> {
  if (config.host) {
    if (config.portExplicit) return { host: config.host, port: config.port || DEFAULT_PORT };
    const fallback = await defaultPlatform(context);
    return { host: config.host, port: fallback.port || DEFAULT_PORT };
  }
  const fallback = await defaultPlatform(context);
  return { host: fallback.host, port: config.portExplicit ? config.port : fallback.port };
}

async function selectDevice(
  context: PluginContext,
  platform: PlatformConfig,
): Promise<{ device: DeviceChoice; remember: boolean }> {
  const client = new EnspPlatformClient(platform);
  await client.login();
  const { devices } = await client.listDevices();
  if (devices.length === 0) throw new Error("eNSP Pro 平台没有返回任何设备");
  const deviceItems = devices.map((device) => ({
    id: `${device.sandboxId}:${device.nodeId}`,
    label: `${device.sandboxName} / ${device.name}`,
    description: [device.deviceType, device.status === 0 ? "已停止" : "运行中"].filter(Boolean).join(" · "),
  }));
  let remember = false;
  rememberIntent = false;
  for (;;) {
    remember = rememberIntent;
    const rememberItem = {
      id: "__remember__",
      label: `${remember ? "☑" : "☐"} 记住此设备，下次直接连接`,
      description: "只对当前主机生效；默认不记住",
    };
    const selected = await context.ui.quickPick(
      remember ? "选择 eNSP Pro 设备（已勾选记住）" : "选择 eNSP Pro 设备",
      [rememberItem, ...deviceItems],
    );
    if (!selected) throw new Error("未选择 eNSP Pro 设备");
    if (selected === "__remember__") {
      rememberIntent = !rememberIntent;
      remember = rememberIntent;
      continue;
    }
    const [deviceId, flag] = selected.split("|");
    if (flag === "remember") rememberIntent = true;
    const device = devices.find((entry) => `${entry.sandboxId}:${entry.nodeId}` === deviceId);
    if (!device) throw new Error("所选 eNSP Pro 设备不存在");
    const choice = {
      device: {
        sandboxId: device.sandboxId,
        nodeId: device.nodeId,
        sandboxName: device.sandboxName,
        deviceName: device.name,
      },
      remember: rememberIntent,
    };
    rememberIntent = false;
    return choice;
  }
}

class EnspSession {
  readonly id: string;
  private readonly context: PluginContext;
  private readonly config: DeviceConfig;
  private readonly platform: PlatformConfig;
  private readonly output: PluginWritableByteStream;
  private readonly input: PluginReadableByteStream;
  private readonly encoder = new TextEncoder();
  private readonly decoder = new TextDecoder("utf-8");
  private console: EnspConsole | null = null;
  private status: "connecting" | "connected" | "reconnecting" | "closed" | "error" = "connecting";
  private message = "";
  private closed = false;
  private outputEnded = false;
  private outputChain: Promise<void> = Promise.resolve();
  private displayReady = false;
  private bufferedOutput = "";
  private readyTimer: NodeJS.Timeout | null = null;
  private tail = "";
  private passwordAnswers = 0;
  private enterSent = false;
  private pagerDisabled = false;

  constructor(options: {
    id: string;
    context: PluginContext;
    config: DeviceConfig;
    platform: PlatformConfig;
    output: PluginWritableByteStream;
    input: PluginReadableByteStream;
  }) {
    this.id = options.id;
    this.context = options.context;
    this.config = options.config;
    this.platform = options.platform;
    this.output = options.output;
    this.input = options.input;
  }

  getStatus(): { status: typeof this.status; message?: string; retryable?: boolean } {
    return {
      status: this.status,
      ...(this.message ? { message: this.message } : {}),
      ...(this.status === "error" ? { retryable: true } : {}),
    };
  }

  async start(): Promise<void> {
    this.status = "connecting";
    await this.connectConsole(true);
    this.status = "connected";
    this.readyTimer = setTimeout(() => this.flushBufferedOutput(), 700);
    this.readyTimer.unref?.();
    this.pumpInput();
  }

  private async connectConsole(first: boolean): Promise<void> {
    const client = new EnspPlatformClient(this.platform);
    await client.login();
    if (!this.config.deviceName || !this.config.sandboxName) {
      try {
        const { devices } = await client.listDevices();
        const match = devices.find((device) => (
          device.sandboxId === this.config.sandboxId && device.nodeId === this.config.nodeId
        ));
        if (match) {
          this.config.deviceName = match.name;
          this.config.sandboxName = match.sandboxName;
        }
      } catch {
        // Names are only used for the terminal title; continue with IDs.
      }
    }
    const console = new EnspConsole({
      host: this.platform.host,
      port: this.platform.port,
      sandboxId: this.config.sandboxId!,
      nodeId: this.config.nodeId!,
      cookie: client.cookieHeader,
    });
    this.console = console;
    this.tail = "";
    this.passwordAnswers = 0;
    this.enterSent = false;
    this.pagerDisabled = false;
    if (!first) this.displayReady = true;

    console.on("data", (text: string) => this.onConsoleData(text));
    console.on("error", (error: Error) => this.fail(error));
    console.on("close", (reason: string) => {
      if (this.console !== console) return;
      if (!this.closed) {
        this.status = "closed";
        this.message = reason || "console closed";
        void this.endOutput();
      }
    });
    await console.connect();
    this.status = "connected";
    this.publishTitle();
  }

  private publishTitle(): void {
    const parts = [this.config.sandboxName, this.config.deviceName].filter(Boolean);
    const title = (parts.join(" / ") || `eNSP ${this.config.sandboxId}/${this.config.nodeId}`)
      .replace(/[\u0000-\u001f\u007f]/gu, " ")
      .slice(0, 200);
    // OSC 0 updates both the icon name and the window/tab title. Netcatty's
    // xterm runtime forwards it to the session presentation store.
    this.queueDisplayText(`\u001b]0;${title}\u0007`);
  }

  private queueDisplayText(text: string): void {
    if (this.displayReady) this.enqueueOutput(text);
    else this.bufferedOutput = `${this.bufferedOutput}${text}`.slice(-MAX_BUFFERED_OUTPUT);
  }

  private pumpInput(): void {
    void (async () => {
      try {
        for (;;) {
          const chunk = await this.input.read();
          if (chunk === null) break;
          if (this.closed) break;
          const text = this.decoder.decode(chunk, { stream: true });
          if (text) this.console?.write(text);
        }
        const rest = this.decoder.decode();
        if (rest) this.console?.write(rest);
      } catch (error) {
        this.fail(error);
        return;
      }
      if (!this.closed) this.close("输入流已关闭");
    })();
  }

  private onConsoleData(text: string): void {
    if (!text || this.closed) return;
    this.tail = `${this.tail}${text}`.slice(-600);
    this.answerPrompts();
    if (this.displayReady) this.enqueueOutput(text);
    else this.bufferedOutput = `${this.bufferedOutput}${text}`.slice(-MAX_BUFFERED_OUTPUT);
  }

  private answerPrompts(): void {
    const password = this.config.password ?? "";
    if (password && this.passwordAnswers < 2) {
      if (/confirm password:\s*$/iu.test(this.tail)) {
        this.passwordAnswers = 2;
        this.tail = "";
        this.console?.write(`${password}\r`);
      } else if (/enter password:\s*$/iu.test(this.tail)) {
        this.passwordAnswers = 1;
        this.tail = "";
        this.console?.write(`${password}\r`);
      } else if (this.passwordAnswers === 0 && /password:\s*$/iu.test(this.tail)) {
        this.passwordAnswers = 2;
        this.tail = "";
        this.console?.write(`${password}\r`);
      }
    }
    if (!this.enterSent && /press enter/iu.test(this.tail)) {
      this.enterSent = true;
      this.console?.write("\r");
    } else if (!this.pagerDisabled && /[>#]\s*$/u.test(this.tail)) {
      this.pagerDisabled = true;
      this.console?.write("screen-length 0 temporary\r");
    }
  }

  private flushBufferedOutput(): void {
    if (this.closed) return;
    this.displayReady = true;
    if (this.bufferedOutput) {
      this.enqueueOutput(this.bufferedOutput);
      this.bufferedOutput = "";
    }
  }

  private enqueueOutput(text: string): void {
    if (!text || this.outputEnded) return;
    this.outputChain = this.outputChain
      .then(() => this.writeOutput(text))
      .catch((error) => this.fail(error));
  }

  private async writeOutput(text: string): Promise<void> {
    if (this.outputEnded || this.closed) return;
    await this.output.write(this.encoder.encode(text));
  }

  private async endOutput(): Promise<void> {
    if (this.outputEnded) return;
    this.outputEnded = true;
    try {
      await this.outputChain;
    } catch {
      // The failure path already updated the session state.
    }
    try {
      await this.output.end();
    } catch {
      // The host may have already disposed the session.
    }
  }

  private fail(error: unknown): void {
    if (this.closed && this.status === "error") return;
    const message = error instanceof Error ? error.message : String(error);
    this.status = "error";
    this.message = message;
    this.context.logger.error(`eNSP console failed: ${message}`);
    this.close(message, true);
  }

  close(reason = "closed by user", endOutput = true): void {
    if (this.closed) return;
    this.closed = true;
    if (this.readyTimer) clearTimeout(this.readyTimer);
    this.readyTimer = null;
    const console = this.console;
    this.console = null;
    try {
      console?.close();
    } catch {
      // ignore
    }
    if (this.status !== "error" && this.status !== "closed") {
      this.status = "closed";
      this.message = reason;
    }
    if (endOutput) void this.endOutput();
  }

  async reconnect(): Promise<void> {
    if (this.closed) return;
    this.status = "reconnecting";
    this.message = "";
    const old = this.console;
    this.console = null;
    try {
      old?.close();
    } catch {
      // ignore
    }
    this.status = "connecting";
    try {
      await this.connectConsole(false);
      this.status = "connected";
    } catch (error) {
      this.fail(error);
    }
  }

  signal(signal: string): void {
    if (this.closed) return;
    if (signal === "interrupt" || signal === "break") {
      this.console?.write("\u0003");
    } else if (signal === "eof") {
      this.console?.write("\u0004");
    } else if (signal === "terminate" || signal === "kill") {
      this.close(`signal: ${signal}`);
    }
  }
}

const sessions = new Map<string, EnspSession>();

export default definePlugin({
  activate(context) {
    context.subscriptions.add(context.providers.register(CONNECTION_ID, "connection", {
      validateConfiguration(invocation) {
        const config = normalizeConfig(invocation.payload.configuration);
        const issues: Array<{ path?: string; severity: "warning" | "error"; message: string }> = [];
        if (config.host) {
          parseAddress(config.host, config.port);
        }
        if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65_535) {
          issues.push({ path: "port", severity: "error", message: "端口必须是 1-65535" });
        }
        return { valid: issues.every((issue) => issue.severity !== "error"), issues };
      },

      async probe(invocation) {
        try {
          const config = normalizeConfig(invocation.payload.configuration);
          const platform = await resolvePlatform(context, config);
          const client = new EnspPlatformClient(platform);
          await client.login();
          const { sandboxes, devices } = await client.listDevices();
          return {
            available: true,
            capabilities: { sandboxes: sandboxes.length, devices: devices.length } as any,
          };
        } catch (error) {
          return { available: false, message: error instanceof Error ? error.message : String(error) };
        }
      },

      async open(invocation) {
        const config = normalizeConfig(invocation.payload.configuration);
        const platform = await resolvePlatform(context, config);
        const storageKey = rememberKey(platform, config.profileId);
        let sandboxId = config.sandboxId;
        let nodeId = config.nodeId;
        let usedRemembered = false;
        let rememberChoice = false;
        if (!sandboxId || !nodeId) {
          const remembered = await context.storage.get<RememberedDevice>(storageKey).catch(() => undefined);
          if (remembered
            && Number.isInteger(remembered.sandboxId) && remembered.sandboxId > 0
            && Number.isInteger(remembered.nodeId) && remembered.nodeId > 0) {
            sandboxId = remembered.sandboxId;
            nodeId = remembered.nodeId;
            config.sandboxName = remembered.sandboxName;
            config.deviceName = remembered.deviceName;
            usedRemembered = true;
            context.logger.info(`eNSP Pro reusing remembered device ${sandboxId}/${nodeId}`);
          } else {
            const choice = await selectDevice(context, platform);
            sandboxId = choice.device.sandboxId;
            nodeId = choice.device.nodeId;
            config.sandboxName = choice.device.sandboxName;
            config.deviceName = choice.device.deviceName;
            rememberChoice = choice.remember;
          }
        }
        const id = randomUUID();
        const output = invocation.output as PluginWritableByteStream;
        const input = await invocation.input as PluginReadableByteStream;
        const session = new EnspSession({
          id,
          context,
          config: { ...config, sandboxId, nodeId },
          platform,
          output,
          input,
        });
        sessions.set(id, session);
        try {
          await session.start();
        } catch (error) {
          sessions.delete(id);
          session.close("连接失败");
          if (usedRemembered) {
            await context.storage.delete(storageKey).catch(() => {});
            const message = error instanceof Error ? error.message : String(error);
            throw new Error(`记住的设备连接失败，已清除记录。请重试并重新选择设备。(${message})`);
          }
          throw error;
        }
        if (rememberChoice && sandboxId && nodeId) {
          const remembered: RememberedDevice = {
            sandboxId,
            nodeId,
            sandboxName: config.sandboxName ?? "",
            deviceName: config.deviceName ?? "",
            savedAt: Date.now(),
          };
          await context.storage.set(storageKey, remembered).catch((error) => {
            context.logger.warn?.(`eNSP Pro could not remember device: ${String(error)}`);
          });
        }
        return { connectionId: id, status: "connected" };
      },

      resize() {
        return null;
      },

      signal(invocation) {
        sessions.get(invocation.payload.connectionId)?.signal(invocation.payload.signal);
        return null;
      },

      async reconnect(invocation) {
        await sessions.get(invocation.payload.connectionId)?.reconnect();
        return null;
      },

      async close(invocation) {
        const session = sessions.get(invocation.payload.connectionId);
        sessions.delete(invocation.payload.connectionId);
        session?.close("closed by user");
        return null;
      },

      getStatus(invocation) {
        return sessions.get(invocation.payload.connectionId)?.getStatus() ?? { status: "closed" };
      },
    }));

    context.subscriptions.add(context.providers.register(IMPORTER_ID, "importer", {
      detect(invocation) {
        try {
          const sample = Buffer.from(invocation.payload.sample.data, "base64").toString("utf8").trim();
          if (sample.startsWith("{")) {
            const parsed = JSON.parse(sample) as Record<string, unknown>;
            if (typeof parsed.host === "string") {
              return { confidence: 1, format: "ensp-pro", reason: "eNSP Pro connection JSON" };
            }
          }
        } catch {
          // Any file can be used as the import token.
        }
        return { confidence: 1, format: "ensp-pro", reason: "导入时从插件设置读取 eNSP Pro 平台地址" };
      },

      async parse(invocation) {
        const input = await invocation.input as PluginReadableByteStream;
        let source = "";
        let sourceBytes = 0;
        const sourceDecoder = new TextDecoder("utf-8");
        try {
          for (;;) {
            const chunk = await input.read();
            if (chunk === null) break;
            sourceBytes += chunk.byteLength;
            if (sourceBytes > MAX_IMPORT_FILE_BYTES) {
              input.cancel();
              break;
            }
            source += sourceDecoder.decode(chunk, { stream: true });
          }
          source += sourceDecoder.decode();
        } catch {
          // A missing or unreadable token file is fine for this importer.
        }

        let fileConfig: Record<string, unknown> = {};
        try {
          const trimmed = source.trim();
          if (trimmed.startsWith("{")) fileConfig = asRecord(JSON.parse(trimmed));
        } catch {
          // The file is only a token; settings supply the platform.
        }

        const settingsHost = await readStringSetting(context, SETTING_HOST);
        const settingsPort = await readNumberSetting(context, SETTING_PORT);
        const settingsPassword = await readStringSetting(context, SETTING_PASSWORD);
        const groupPrefix = (await readStringSetting(context, SETTING_GROUP)) || "eNSP Pro";
        const platform = fileConfig.host === undefined
          ? parseAddress(settingsHost, settingsPort ?? DEFAULT_PORT)
          : parseAddress(fileConfig.host, Number(fileConfig.port) || settingsPort || DEFAULT_PORT);
        const password = typeof fileConfig.password === "string" && fileConfig.password
          ? fileConfig.password
          : settingsPassword ?? "";

        const encoder = new TextEncoder();
        const writeRecord = async (record: unknown) => {
          await invocation.output.write(encoder.encode(`${JSON.stringify(record)}\n`));
        };

        try {
          await writeRecord({ type: "progress", completed: 0, total: 2, message: "正在登录 eNSP Pro..." });
          const client = new EnspPlatformClient(platform);
          await client.login();
          await writeRecord({ type: "progress", completed: 1, total: 2, message: "正在读取沙箱和设备..." });
          const { sandboxes, devices } = await client.listDevices();
          for (const device of devices) {
            const configuration: Record<string, unknown> = {
              host: platform.host,
              port: platform.port,
              sandboxId: device.sandboxId,
              nodeId: device.nodeId,
              sandboxName: device.sandboxName,
              deviceName: device.name,
            };
            if (password) configuration.password = password;
            await writeRecord({
              type: "draft",
              draft: {
                kind: "host",
                value: {
                  label: device.name || `eNSP ${device.nodeId}`,
                  group: `${groupPrefix}/${device.sandboxName || `sandbox-${device.sandboxId}`}`,
                  protocol: `plugin:${CONNECTION_ID}`,
                  pluginConnection: { providerId: CONNECTION_ID, configuration },
                  deviceType: "network",
                  tags: ["eNSP", device.deviceType].filter(Boolean),
                },
              },
            });
          }
          if (devices.length === 0) {
            await writeRecord({ type: "warning", message: "平台没有返回任何设备" });
          }
          await writeRecord({ type: "progress", completed: 2, total: 2, message: `发现 ${devices.length} 台设备` });
          await invocation.output.end();
          return { parsed: devices.length, warnings: devices.length === 0 ? 1 : 0, errors: 0 };
        } catch (error) {
          try {
            await writeRecord({ type: "error", message: error instanceof Error ? error.message : String(error) });
            await invocation.output.end();
          } catch {
            // Preserve the original failure.
          }
          throw error;
        }
      },
    }));

    context.subscriptions.add(context.commands.registerCommand(`${PLUGIN_ID}.scan`, async () => {
      const platform = await defaultPlatform(context);
      const choice = await selectDevice(context, platform);
      const device = choice.device;
      const configuration = {
        host: platform.host,
        port: platform.port,
        sandboxId: device.sandboxId,
        nodeId: device.nodeId,
        sandboxName: device.sandboxName,
        deviceName: device.deviceName,
      };
      await context.ui.input(
        "eNSP Pro 设备配置（复制后填入主机的插件配置）",
        JSON.stringify(configuration),
      );
      return null;
    }));

    context.subscriptions.add(context.commands.registerCommand(`${PLUGIN_ID}.forget`, async () => {
      const keys = await context.storage.keys();
      const remembered = keys.filter((key) => key.startsWith(REMEMBER_PREFIX));
      for (const key of remembered) await context.storage.delete(key);
      await context.ui.quickPick(
        `已清除 ${remembered.length} 个记住的 eNSP Pro 设备`,
        [{ id: "ok", label: "确定" }],
      );
      return null;
    }));

    // Called by the inline checkbox script in Netcatty's renderer. Keeping the
    // state in the plugin process avoids the host's strict quickPick response
    // validation (responses must be one of the item IDs the plugin declared).
    context.subscriptions.add(context.commands.registerCommand(`${PLUGIN_ID}.remember`, async (args) => {
      rememberIntent = asRecord(args).remember === true;
      return null;
    }));

    context.subscriptions.add(context.commands.registerCommand(`${PLUGIN_ID}.patchHost`, async () => {
      const result = await ensureHostPatched(context, { interactive: true, force: true });
      if (result.status === "current") {
        await context.ui.quickPick(
          "eNSP Pro：Netcatty 宿主补丁已是最新",
          [{ id: "ok", label: "确定" }],
        );
      }
      return null;
    }));

    // Netcatty activates onStartupFinished while the window is still coming up.
    // Give the renderer a few seconds so the host interaction prompt is ready.
    // If the window is not focused, retry a few times instead of dropping the
    // patch check for the whole session.
    const patchTimers = new Set<NodeJS.Timeout>();
    const schedulePatchCheck = (delayMs: number, attempt: number) => {
      const timer = setTimeout(() => {
        patchTimers.delete(timer);
        void ensureHostPatched(context, { interactive: true }).then((result) => {
          if (result.status === "deferred" && attempt < 5) {
            schedulePatchCheck(20_000, attempt + 1);
          }
        }).catch((error) => {
          context.logger.warn?.(`eNSP Pro 宿主补丁检查失败：${String(error)}`);
        });
      }, delayMs);
      timer.unref?.();
      patchTimers.add(timer);
    };
    schedulePatchCheck(12_000, 1);
    context.subscriptions.add({
      dispose: () => {
        for (const timer of patchTimers) clearTimeout(timer);
        patchTimers.clear();
      },
    });

    context.logger.info("eNSP Pro plugin activated");
  },

  deactivate() {
    for (const session of sessions.values()) session.close("plugin deactivated");
    sessions.clear();
  },
});
