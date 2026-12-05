import plugin from "./dist/index.js";
import { TextDecoder } from "node:util";

const settings = new Map([
  ["com.linyin.ensp-pro.platformAddress", "192.168.2.136"],
  ["com.linyin.ensp-pro.platformPort", 8443],
  ["com.linyin.ensp-pro.devicePassword", ""],
  ["com.linyin.ensp-pro.groupPrefix", "eNSP Pro"],
]);

let connectionProvider;
let importerProvider;
let command;
const context = {
  pluginId: "com.linyin.ensp-pro",
  netcattyVersion: "1.2.0",
  apiVersion: "0.1.0-internal.1",
  enabledFeatures: new Set(["host.interactions", "commands.interactive"]),
  subscriptions: { add(value) { return value; }, dispose() {} },
  settings: {
    async get(id) { return settings.get(id); },
    async update() { return { restartRequired: false }; },
    onDidChange() { return { dispose() {} }; },
  },
  commands: {
    registerCommand(id, handler) { command = handler; return { dispose() {} }; },
    async executeCommand() {},
  },
  ui: {
    async quickPick() { return undefined; },
    async input() { return ""; },
  },
  providers: {
    register(id, kind, handler) {
      if (kind === "connection") connectionProvider = handler;
      if (kind === "importer") importerProvider = handler;
      return { dispose() {} };
    },
  },
  logger: { info(message) { console.log("[info]", message); }, error(message) { console.error("[error]", message); } },
  storage: { async get() {}, async set() {}, async delete() {}, async keys() { return []; } },
};

await plugin.activate(context);
if (!connectionProvider || !importerProvider || !command) throw new Error("missing registrations");
console.log("registered providers and command");

// Importer smoke test: empty token file, settings provide the platform.
const importOutput = [];
const emptyInput = { async read() { return null; }, cancel() {} };
const output = {
  async write(bytes) { importOutput.push(new TextDecoder().decode(bytes)); },
  async end() {},
  fail() {}, cancel() {}, dispose() {},
};
const result = await importerProvider.parse({
  payload: { operationId: "test", inputStreamId: "in", outputStreamId: "out", windowBytes: 1024 },
  input: Promise.resolve(emptyInput),
  output,
});
console.log("importer result", result);
const records = importOutput.join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
const drafts = records.filter((record) => record.type === "draft");
console.log("draft count", drafts.length);
console.log("first draft", JSON.stringify(drafts[0], null, 2));
if (drafts.length === 0) throw new Error("importer produced no hosts");

// Connection smoke test: explicit device id; keep input open, capture banner.
const connectionOutput = [];
const connectionOutputStream = {
  async write(bytes) { connectionOutput.push(new TextDecoder().decode(bytes)); },
  async end() { console.log("output ended"); },
  fail(error) { console.error("output failed", error); },
  cancel() {}, dispose() {},
};
const input = {
  async read() { return new Promise(() => {}); },
  cancel() {},
};
const configuration = {
  host: "192.168.2.136",
  port: 8443,
  sandboxId: 1,
  nodeId: 3,
  sandboxName: "OSPF基础1-实验",
  deviceName: "AR-2",
};
console.log("connecting", configuration);
const openResult = await connectionProvider.open({
  payload: {
    configuration,
    operationId: "open-test",
    columns: 120,
    rows: 40,
    inputStreamId: "in",
    outputStreamId: "out",
    windowBytes: 65536,
  },
  input: Promise.resolve(input),
  output: connectionOutputStream,
});
console.log("open result", openResult);
await new Promise((resolve) => setTimeout(resolve, 4500));
console.log("--- console output ---");
console.log(connectionOutput.join("").slice(-1500));
console.log("--- status ---");
console.log(connectionProvider.getStatus({ payload: { connectionId: openResult.connectionId, operationId: "status" } }));
await connectionProvider.close({ payload: { connectionId: openResult.connectionId, operationId: "close" } });
await new Promise((resolve) => setTimeout(resolve, 300));
process.exit(0);
