import { createRequire } from "node:module";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const netcattyRoot = process.env.NETCATTY_REPO
  ? path.resolve(process.env.NETCATTY_REPO)
  : path.resolve(root, "../Netcatty");
const esbuildPath = require.resolve("esbuild", {
  paths: [netcattyRoot, path.resolve(root), "D:/github_ku/Netcatty"],
});
const esbuild = require(esbuildPath);

await rm(path.join(root, "dist"), { recursive: true, force: true });
await esbuild.build({
  entryPoints: [path.join(root, "src/index.ts")],
  outfile: path.join(root, "dist/index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  external: ["@netcatty/plugin-sdk", "@netcatty/plugin-contract"],
  legalComments: "none",
  logLevel: "info",
});

const staging = path.join(root, ".package");
await rm(staging, { recursive: true, force: true });
await mkdir(path.join(staging, "dist"), { recursive: true });
await cp(path.join(root, "dist"), path.join(staging, "dist"), { recursive: true });
await cp(path.join(root, "netcatty.plugin.json"), path.join(staging, "netcatty.plugin.json"));
for (const file of ["README.md", "LICENSE"]) {
  if (await stat(path.join(root, file)).then((info) => info.isFile(), () => false)) {
    await cp(path.join(root, file), path.join(staging, file));
  }
}

const manifest = JSON.parse(await readFile(path.join(root, "netcatty.plugin.json"), "utf8"));
if (manifest.main?.node !== "dist/index.js") throw new Error("Unexpected Node entrypoint");
if (!manifest.contributes?.providers?.length) throw new Error("Plugin has no providers");
await writeFile(
  path.join(root, "build-info.json"),
  `${JSON.stringify({ plugin: manifest.id, version: manifest.version, builtAt: new Date().toISOString() }, null, 2)}\n`,
  "utf8",
);
console.log(`Built ${manifest.id} ${manifest.version} -> ${path.join(root, "dist/index.js")}`);
console.log(`Staged package -> ${staging}`);
