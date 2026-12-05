/**
 * Netcatty host patches for the eNSP Pro plugin.
 *
 * Netcatty 1.2.x ships its Electron runtime files inside app.asar. This module
 * rewrites only the ASAR header (marking a handful of files as unpacked) and
 * places patched copies next to the archive in app.asar.unpacked. The packed
 * payload offsets are left untouched, so the rewrite is small and safe while
 * Netcatty is running; the new files are picked up on the next launch.
 *
 * Writing under Program Files needs elevation. The plugin prepares everything
 * in a temporary directory and asks Netcatty's bundled elevate.exe to run a
 * short PowerShell helper with administrator rights.
 */

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { PluginContext } from "@netcatty/plugin-sdk";
import { REMEMBER_UI_SCRIPT, REMEMBER_UI_START, REMEMBER_UI_END } from "./rememberUi.js";

const PATCH_VERSION = 1;
const HOST_PATCH_DECLINE_PREFIX = "hostPatch.declined.";
const TRANSFER_MARKER = "netcatty-ensp-pro:transfer-filter";
const PATCH_STATE_DIR = ".ensp-pro-patch";

const INDEX_HTML = "dist/index.html";
const UTILITY_RUNTIME = "electron/plugins/utilityPluginRuntime.cjs";
const BROWSER_RUNTIME = "electron/plugins/browserPluginRuntime.cjs";

type AsarEntry = {
  files?: Record<string, AsarEntry>;
  link?: string;
  size?: number;
  offset?: string;
  unpacked?: boolean;
  integrity?: unknown;
};

type AsarHeader = { files: Record<string, AsarEntry> };

type AsarArchive = {
  asarPath: string;
  unpackedDir: string;
  headerSize: number;
  headerBuf: Buffer;
  header: AsarHeader;
};

type PatchTarget = {
  path: string;
  patch: (content: Buffer) => Buffer;
};

const ALREADY_FILTERED = /transfer\.filter\([\s\S]{0,200}?instanceof\s+ArrayBuffer/u;
const FUSE_SENTINEL = Buffer.from("dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX", "ascii");
const FUSE_EMBEDDED_ASAR_INTEGRITY = 4;

export type HostPatchResult =
  | { status: "unsupported" | "not-found" | "current" | "needs-patch" | "declined" | "deferred" | "cancelled" }
  | { status: "applied"; files: string[] }
  | { status: "error"; message: string };

export type PreparedPatch = {
  stageDir: string;
  files: string[];
  fileChecksums: Record<string, string>;
  headerChecksum: string;
  resourcesDir: string;
  warnings: string[];
  archive: AsarArchive;
};

function psQuote(value: string): string {
  return `'${value.replace(/'/gu, "''")}'`;
}

function entryFor(header: AsarHeader, relPath: string): AsarEntry | undefined {
  let node: AsarEntry | undefined = header;
  for (const part of relPath.split(/[\\/]+/u).filter(Boolean)) {
    node = node?.files?.[part];
  }
  return node;
}

function pathInside(root: string, ...parts: string[]): string {
  return path.join(root, ...parts);
}

export async function isAsarIntegrityValidationEnabled(exePath: string): Promise<boolean | undefined> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(exePath, "r");
    const info = await handle.stat();
    if (info.size < FUSE_SENTINEL.length + 8) return undefined;
    // The fuse wire sits near the end of the executable but can be tens of
    // megabytes before EOF (embedded resources). Scan backwards in 1 MiB
    // chunks with a small overlap instead of loading the whole binary.
    const chunkSize = 1024 * 1024;
    const overlap = FUSE_SENTINEL.length - 1;
    let end = info.size;
    let carry = Buffer.alloc(0);
    let sentinelAt = -1;
    while (end > 0) {
      const start = Math.max(0, end - chunkSize);
      const length = end - start;
      const buffer = Buffer.alloc(length + carry.length);
      await handle.read(buffer, 0, length, start);
      carry.copy(buffer, length);
      const index = buffer.lastIndexOf(FUSE_SENTINEL);
      if (index >= 0) {
        sentinelAt = start + index;
        break;
      }
      carry = buffer.subarray(0, Math.min(overlap, buffer.length));
      end = start;
    }
    if (sentinelAt < 0) return undefined;
    const wireAt = sentinelAt + FUSE_SENTINEL.length;
    const header = Buffer.alloc(2);
    await handle.read(header, 0, 2, wireAt);
    // Only the V1 fuse wire layout is understood. Unknown layouts are treated
    // as "not checkable" rather than blocking the patch.
    if (header[0] !== 1) return undefined;
    const wireLength = header[1];
    if (wireLength <= FUSE_EMBEDDED_ASAR_INTEGRITY) return undefined;
    const state = Buffer.alloc(1);
    await handle.read(state, 0, 1, wireAt + 2 + FUSE_EMBEDDED_ASAR_INTEGRITY);
    return state[0] === 0x31;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function withNoAsar<T>(operation: () => Promise<T>): Promise<T> {
  // Electron's patched fs treats any path ending in .asar as a virtual
  // directory, including the archive file itself. Disable that shim while we
  // read or rewrite the archive header.
  const proc = process as NodeJS.Process & { noAsar?: boolean };
  const previous = proc.noAsar;
  proc.noAsar = true;
  try {
    return await operation();
  } finally {
    proc.noAsar = previous;
  }
}

async function readAsar(asarPath: string): Promise<AsarArchive> {
  const handle = await fsp.open(asarPath, "r");
  try {
    const sizeBuf = Buffer.alloc(8);
    const sizeRead = await handle.read(sizeBuf, 0, 8, 0);
    if (sizeRead.bytesRead !== 8) throw new Error("无法读取 app.asar 头部");
    const headerSize = sizeBuf.readUInt32LE(4);
    if (headerSize < 8 || headerSize > 32 * 1024 * 1024) {
      throw new Error(`app.asar 头部大小异常：${headerSize}`);
    }
    const headerBuf = Buffer.alloc(headerSize);
    const headerRead = await handle.read(headerBuf, 0, headerSize, 8);
    if (headerRead.bytesRead !== headerSize) throw new Error("app.asar 头部不完整");
    const jsonLength = headerBuf.readInt32LE(4);
    if (jsonLength < 2 || jsonLength > headerSize - 8) {
      throw new Error(`app.asar 头部 JSON 长度异常：${jsonLength}`);
    }
    const header = JSON.parse(headerBuf.subarray(8, 8 + jsonLength).toString("utf8")) as AsarHeader;
    if (!header || typeof header !== "object" || !header.files) {
      throw new Error("app.asar 头部缺少 files");
    }
    return {
      asarPath,
      unpackedDir: `${asarPath}.unpacked`,
      headerSize,
      headerBuf,
      header,
    };
  } finally {
    await handle.close();
  }
}

async function readEntry(archive: AsarArchive, relPath: string): Promise<Buffer> {
  const entry = entryFor(archive.header, relPath);
  if (!entry) throw new Error(`app.asar 中找不到 ${relPath}`);
  if (entry.files || entry.link) throw new Error(`app.asar 中的 ${relPath} 不是普通文件`);
  const size = Number(entry.size ?? 0);
  if (entry.unpacked) {
    return fsp.readFile(pathInside(archive.unpackedDir, ...relPath.split("/")));
  }
  const handle = await fsp.open(archive.asarPath, "r");
  try {
    const buffer = Buffer.alloc(size);
    if (size > 0) {
      const read = await handle.read(buffer, 0, size, 8 + archive.headerSize + Number(entry.offset ?? 0));
      if (read.bytesRead !== size) throw new Error(`读取 ${relPath} 不完整`);
    }
    return buffer;
  } finally {
    await handle.close();
  }
}

function newlineFor(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function patchIndexHtml(content: Buffer): Buffer {
  const text = content.toString("utf8");
  const nl = newlineFor(text);
  const block = `${REMEMBER_UI_START}${nl}<script>${nl}${REMEMBER_UI_SCRIPT}${nl}</script>${nl}${REMEMBER_UI_END}`;

  const start = text.indexOf(REMEMBER_UI_START);
  if (start >= 0) {
    const end = text.indexOf(REMEMBER_UI_END, start);
    if (end > start) {
      const next = text.slice(0, start) + block + text.slice(end + REMEMBER_UI_END.length);
      return Buffer.from(next === text ? text : next, "utf8");
    }
    const scriptEnd = text.indexOf("</script>", start);
    if (scriptEnd > start) {
      const next = text.slice(0, start) + block + text.slice(scriptEnd + "</script>".length);
      return Buffer.from(next, "utf8");
    }
  }

  const headEnd = text.lastIndexOf("</head>");
  if (headEnd < 0) throw new Error("index.html 缺少 </head>");
  const next = `${text.slice(0, headEnd)}${block}${nl}${text.slice(headEnd)}`;
  return Buffer.from(next, "utf8");
}

function patchTransferFilter(content: Buffer, runtimeName: string, anchor: RegExp): Buffer {
  const text = content.toString("utf8");
  if (text.includes(TRANSFER_MARKER)) return content;
  if (ALREADY_FILTERED.test(text)) return content;

  const nl = newlineFor(text);
  const match = anchor.exec(text);
  if (!match) {
    throw new Error(`${runtimeName} 中找不到可修补的 postMessage 调用（Netcatty 版本可能已变化）`);
  }
  const indent = match[1] ?? "";
  const replacement = [
    `${indent}// ${TRANSFER_MARKER}`,
    `${indent}// Electron 的 postMessage 只允许转移 MessagePort；ArrayBuffer 会随消息`,
    `${indent}// 结构化克隆，放进 transfer list 会抛出 "Port at index 0 is not a valid port"。`,
    `${indent}send: (message, transfer = []) => {`,
    `${indent}  this.child?.postMessage(`,
    `${indent}    message,`,
    `${indent}    transfer.filter((item) => !(item instanceof ArrayBuffer)),`,
    `${indent}  );`,
    `${indent}},`,
  ].join(nl);
  const next = `${text.slice(0, match.index)}${replacement}${text.slice(match.index + match[0].length)}`;
  return Buffer.from(next, "utf8");
}

function patchBrowserTransferFilter(content: Buffer): Buffer {
  const text = content.toString("utf8");
  if (text.includes(TRANSFER_MARKER)) return content;
  if (ALREADY_FILTERED.test(text)) return content;

  const nl = newlineFor(text);
  const anchor = /^([ \t]*)send:\s*\(message,\s*transfer\s*=\s*\[\]\)\s*=>\s*port1\.postMessage\(message,\s*transfer\),[ \t]*$/m;
  const match = anchor.exec(text);
  if (!match) {
    throw new Error("browserPluginRuntime.cjs 中找不到可修补的 postMessage 调用（Netcatty 版本可能已变化）");
  }
  const indent = match[1] ?? "";
  const replacement = [
    `${indent}// ${TRANSFER_MARKER}`,
    `${indent}// MessagePortMain 只允许转移端口；ArrayBuffer 留在消息体内即可。`,
    `${indent}send: (message, transfer = []) => {`,
    `${indent}  port1.postMessage(message, transfer.filter((item) => !(item instanceof ArrayBuffer)));`,
    `${indent}},`,
  ].join(nl);
  const next = `${text.slice(0, match.index)}${replacement}${text.slice(match.index + match[0].length)}`;
  return Buffer.from(next, "utf8");
}

function patchUtilityRuntime(content: Buffer): Buffer {
  return patchTransferFilter(
    content,
    "utilityPluginRuntime.cjs",
    /^([ \t]*)send:\s*\(message,\s*transfer\s*=\s*\[\]\)\s*=>\s*this\.child\?\.postMessage\(message,\s*transfer\),[ \t]*$/m,
  );
}

function patchBrowserRuntime(content: Buffer): Buffer {
  return patchBrowserTransferFilter(content);
}

function buildHeader(archive: AsarArchive, replacements: Map<string, Buffer>): Buffer {
  const header = JSON.parse(JSON.stringify(archive.header)) as AsarHeader;
  for (const [relPath, content] of replacements) {
    const entry = entryFor(header, relPath);
    if (!entry) throw new Error(`无法在 app.asar 头部定位 ${relPath}`);
    entry.unpacked = true;
    entry.size = content.length;
    delete entry.offset;
    // Unpacked files are read from disk by Electron; the packed integrity hash
    // is no longer meaningful and dropping it keeps the header below its
    // original byte length so payload offsets never move.
    delete entry.integrity;
  }

  const json = JSON.stringify(header);
  const jsonBuffer = Buffer.from(json, "utf8");
  const alignedStringBytes = Math.ceil(jsonBuffer.length / 4) * 4;
  const needed = 8 + alignedStringBytes;
  if (needed > archive.headerSize) {
    throw new Error(
      `补丁后的 app.asar 头部过大（需要 ${needed} 字节，原头部 ${archive.headerSize} 字节）；请更新插件`,
    );
  }

  const out = Buffer.alloc(archive.headerSize);
  out.writeUInt32LE(archive.headerSize - 4, 0);
  out.writeInt32LE(jsonBuffer.length, 4);
  jsonBuffer.copy(out, 8);
  return out;
}

function sha256Hex(content: Buffer): string {
  return createHash("sha256").update(content).digest("hex").toUpperCase();
}

async function createStageDir(): Promise<string> {
  // Prefer C:\Windows\Temp because elevate.exe has a very small command-line
  // limit and the launcher needs to include the full script path.
  const roots = [process.env.SystemRoot ? path.join(process.env.SystemRoot, "Temp") : undefined, os.tmpdir()]
    .filter((entry): entry is string => Boolean(entry));
  for (const root of roots) {
    try {
      await fsp.mkdir(root, { recursive: true });
      return await fsp.mkdtemp(path.join(root, "ensp-"));
    } catch {
      // Try the next root.
    }
  }
  throw new Error("无法创建宿主补丁临时目录");
}

export async function preparePatch(resourcesDir: string, hostVersion: string): Promise<PreparedPatch | null> {
  return withNoAsar(() => preparePatchInner(resourcesDir, hostVersion));
}

async function preparePatchInner(resourcesDir: string, hostVersion: string): Promise<PreparedPatch | null> {
  const archive = await readAsar(path.join(resourcesDir, "app.asar"));
  const targets: PatchTarget[] = [
    { path: INDEX_HTML, patch: patchIndexHtml },
    { path: UTILITY_RUNTIME, patch: patchUtilityRuntime },
    { path: BROWSER_RUNTIME, patch: patchBrowserRuntime },
  ];

  const replacements = new Map<string, Buffer>();
  const warnings: string[] = [];
  for (const target of targets) {
    let original: Buffer;
    try {
      original = await readEntry(archive, target.path);
    } catch (error) {
      if (target.path === UTILITY_RUNTIME) {
        throw new Error(`无法读取 Netcatty 宿主文件 ${target.path}`);
      }
      if (target.path !== BROWSER_RUNTIME) {
        warnings.push(`${target.path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      continue;
    }
    try {
      const patched = target.patch(original);
      if (!patched.equals(original)) replacements.set(target.path, patched);
    } catch (error) {
      if (target.path === UTILITY_RUNTIME) throw error;
      warnings.push(`${target.path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (replacements.size === 0) return null;

  const headerBuf = buildHeader(archive, replacements);
  const stageDir = await createStageDir();
  try {
    const filesDir = path.join(stageDir, "files");
    await fsp.mkdir(filesDir, { recursive: true });
    const fileChecksums: Record<string, string> = {};
    for (const [relPath, content] of replacements) {
      const target = pathInside(filesDir, ...relPath.split("/"));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, content);
      fileChecksums[relPath] = sha256Hex(content);
    }
    await fsp.writeFile(path.join(stageDir, "asar-header.bin"), headerBuf);
    await fsp.writeFile(path.join(stageDir, "asar-header.original.bin"), archive.headerBuf);
    const manifest = {
      patchVersion: PATCH_VERSION,
      hostVersion,
      createdAt: new Date().toISOString(),
      resourcesDir,
      asarPath: archive.asarPath,
      files: [...replacements.keys()],
    };
    await fsp.writeFile(path.join(stageDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return {
      stageDir,
      files: [...replacements.keys()],
      fileChecksums,
      headerChecksum: sha256Hex(headerBuf),
      resourcesDir,
      warnings,
      archive,
    };
  } catch (error) {
    await fsp.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export function elevatedScript(
  stageDir: string,
  resourcesDir: string,
  files: readonly string[],
  fileChecksums: Record<string, string>,
  headerChecksum: string,
): string {
  const stage = psQuote(stageDir);
  const resources = psQuote(resourcesDir);
  const expectedEntries = files
    .map((relPath) => `  ${psQuote(relPath)} = ${psQuote(fileChecksums[relPath] ?? "")}`)
    .join("\n");
  const expectedFiles = files.map((relPath) => `  ${psQuote(relPath)}`).join("\n");
  return `$ErrorActionPreference = 'Stop'
$stage = ${stage}
$resources = ${resources}
$expectedHeader = ${psQuote(headerChecksum)}
$expected = @{
${expectedEntries}
}
$resultPath = Join-Path $stage 'result.json'
$logPath = Join-Path $stage 'apply.log'
function Write-ApplyLog([string]$message) {
  try { Add-Content -LiteralPath $logPath -Value $message -Encoding UTF8 } catch {}
}
function Assert-Hash([string]$path, [string]$expected) {
  if (-not (Test-Path -LiteralPath $path)) { throw "找不到文件：$path" }
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $actual = [System.BitConverter]::ToString($sha.ComputeHash([System.IO.File]::ReadAllBytes($path))).Replace('-', '')
  } finally {
    $sha.Dispose()
  }
  if ($actual -ne $expected) { throw "文件校验失败：$path" }
}
try {
  Remove-Item -LiteralPath $resultPath -Force -ErrorAction SilentlyContinue
  Assert-Hash (Join-Path $stage 'asar-header.bin') $expectedHeader
  $unpacked = Join-Path $resources 'app.asar.unpacked'
  New-Item -ItemType Directory -Force -Path $unpacked | Out-Null
  $stateDir = Join-Path $unpacked '${PATCH_STATE_DIR}'
  New-Item -ItemType Directory -Force -Path $stateDir | Out-Null
  Copy-Item -LiteralPath (Join-Path $stage 'asar-header.original.bin') -Destination (Join-Path $stateDir 'app.asar.header.original.bin') -Force
  $files = @($expected.Keys)
  foreach ($rel in $files) {
    $src = Join-Path $stage ('files\\' + ($rel -replace '/', '\\'))
    $dst = Join-Path $unpacked ($rel -replace '/', '\\')
    Assert-Hash $src $expected[$rel]
    $parent = Split-Path -Parent $dst
    New-Item -ItemType Directory -Force -Path $parent | Out-Null
    $copied = $false
    for ($attempt = 0; $attempt -lt 10; $attempt++) {
      try {
        Copy-Item -LiteralPath $src -Destination $dst -Force
        $copied = $true
        break
      } catch {
        Start-Sleep -Milliseconds 250
      }
    }
    if (-not $copied) { throw "无法写入 $dst" }
    Write-ApplyLog "copied $rel"
  }
  $header = [IO.File]::ReadAllBytes((Join-Path $stage 'asar-header.bin'))
  $asar = Join-Path $resources 'app.asar'
  $stream = [IO.File]::Open($asar, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::ReadWrite)
  try {
    $stream.Position = 8
    $stream.Write($header, 0, $header.Length)
    $stream.Flush($true)
  } finally {
    $stream.Dispose()
  }
  Write-ApplyLog 'app.asar header written'
  @{ patchVersion = ${PATCH_VERSION}; appliedAt = (Get-Date).ToString('o'); files = $files } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath (Join-Path $stateDir 'manifest.json') -Encoding UTF8
  @{ ok = $true; appliedAt = (Get-Date).ToString('o'); files = $files } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultPath -Encoding UTF8
  exit 0
} catch {
  try {
    @{ ok = $false; error = ($_ | Out-String) } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $resultPath -Encoding UTF8
  } catch {}
  try { Write-ApplyLog ($_ | Out-String) } catch {}
  exit 1
}
`;
}

function waitForChild(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<{ code: number | null; timedOut: boolean }> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      resolve({ code: null, timedOut: true });
    }, timeoutMs);
    timer.unref?.();
    child.once("error", () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code: null, timedOut: false });
    });
    child.once("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, timedOut: false });
    });
  });
}

async function applyElevated(context: PluginContext, prepared: PreparedPatch): Promise<{ ok: boolean; error?: string; cancelled?: boolean }> {
  const elevateExe = path.join(prepared.resourcesDir, "elevate.exe");
  if (!fs.existsSync(elevateExe)) {
    return { ok: false, error: "Netcatty 安装目录中找不到 elevate.exe，无法请求管理员权限" };
  }
  const script = elevatedScript(
    prepared.stageDir,
    prepared.resourcesDir,
    prepared.files,
    prepared.fileChecksums,
    prepared.headerChecksum,
  );
  const scriptPath = path.join(prepared.stageDir, "a.ps1");
  // Windows PowerShell 5.1 reads BOM-less .ps1 files as ANSI; add a BOM so the
  // Chinese diagnostics in the helper are parsed as UTF-8.
  await fsp.writeFile(scriptPath, `\uFEFF${script}`, "utf8");
  const resultPath = path.join(prepared.stageDir, "result.json");
  await fsp.rm(resultPath, { force: true }).catch(() => {});

  context.logger.info("eNSP Pro 正在请求管理员权限修复 Netcatty 宿主补丁");

  // elevate.exe has a very small command-line limit, so run the script from a
  // short path. The script verifies every staged file hash before copying.
  const child = spawn(
    elevateExe,
    ["-wait", "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", scriptPath],
    { windowsHide: true, stdio: "ignore" },
  );
  const outcome = await waitForChild(child, 5 * 60 * 1000);
  if (outcome.timedOut) return { ok: false, error: "等待管理员权限超时" };

  let result: { ok?: boolean; error?: string } | undefined;
  try {
    const raw = await fsp.readFile(resultPath, "utf8");
    result = JSON.parse(raw.replace(/^\uFEFF/u, "")) as { ok?: boolean; error?: string };
  } catch {
    return { ok: false, cancelled: true, error: "管理员操作未完成（可能取消了 UAC 提示）" };
  }
  if (!result?.ok) return { ok: false, error: String(result?.error || "管理员操作失败") };
  return { ok: true };
}

export async function verifyPatch(resourcesDir: string, files: readonly string[]): Promise<string[]> {
  return withNoAsar(() => verifyPatchInner(resourcesDir, files));
}

async function verifyPatchInner(resourcesDir: string, files: readonly string[]): Promise<string[]> {
  const problems: string[] = [];
  let archive: AsarArchive;
  try {
    archive = await readAsar(path.join(resourcesDir, "app.asar"));
  } catch (error) {
    return [`重新读取 app.asar 失败：${error instanceof Error ? error.message : String(error)}`];
  }
  for (const relPath of files) {
    const entry = entryFor(archive.header, relPath);
    if (!entry) {
      problems.push(`${relPath} 不在新的 app.asar 头部中`);
      continue;
    }
    if (entry.unpacked !== true) {
      problems.push(`${relPath} 没有被标记为 unpacked`);
      continue;
    }
    try {
      const content = await fsp.readFile(pathInside(archive.unpackedDir, ...relPath.split("/")), "utf8");
      if (relPath === INDEX_HTML) {
        if (!content.includes(REMEMBER_UI_START)) problems.push(`${relPath} 缺少记住设备界面标记`);
      } else if (!content.includes(TRANSFER_MARKER) && !ALREADY_FILTERED.test(content)) {
        problems.push(`${relPath} 缺少输入转发补丁`);
      }
      if (Number(entry.size) !== Buffer.byteLength(content, "utf8")) {
        problems.push(`${relPath} 大小与头部记录不一致`);
      }
    } catch (error) {
      problems.push(`无法读取 ${relPath}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return problems;
}

export function resolveResourcesDir(): string | undefined {
  const candidates: Array<string | undefined> = [
    process.env.NETCATTY_RESOURCES_PATH,
    (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath,
    path.join(path.dirname(process.execPath), "resources"),
    path.join(path.dirname(process.execPath), "..", "resources"),
  ];
  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate) continue;
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (fs.existsSync(path.join(resolved, "app.asar"))) return resolved;
  }
  return undefined;
}

async function showMessage(context: PluginContext, title: string, message: string): Promise<void> {
  try {
    await context.ui.quickPick(title, [{ id: "ok", label: message }]);
  } catch (error) {
    context.logger.warn?.(`eNSP Pro 无法显示提示：${String(error)}`);
  }
}

let activeJob: Promise<HostPatchResult> | null = null;

async function runEnsure(context: PluginContext, options: { interactive: boolean; force?: boolean }): Promise<HostPatchResult> {
  if (process.platform !== "win32") return { status: "unsupported" };
  const resourcesDir = resolveResourcesDir();
  if (!resourcesDir) {
    context.logger.warn?.("eNSP Pro 找不到 Netcatty 安装目录，跳过宿主补丁");
    return { status: "not-found" };
  }

  const exePath = fs.existsSync(process.execPath)
    ? process.execPath
    : path.join(path.dirname(resourcesDir), "Netcatty.exe");
  if (await isAsarIntegrityValidationEnabled(exePath)) {
    const message = "Netcatty 已启用 ASAR 完整性校验，插件无法自动修改宿主文件。请等待上游修复输入转发问题，或使用未启用该选项的 Netcatty 版本。";
    context.logger.error(message);
    if (options.interactive) await showMessage(context, "eNSP Pro 无法自动修复宿主补丁", message);
    return { status: "error", message };
  }

  let prepared: PreparedPatch | null;
  try {
    prepared = await preparePatch(resourcesDir, context.netcattyVersion);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.logger.error(`eNSP Pro 检查宿主补丁失败：${message}`);
    if (options.interactive) await showMessage(context, "eNSP Pro 宿主补丁检查失败", message);
    return { status: "error", message };
  }
  if (!prepared) {
    context.logger.info("eNSP Pro 宿主补丁已是最新");
    return { status: "current" };
  }
  for (const warning of prepared.warnings) {
    context.logger.warn?.(`eNSP Pro 宿主补丁警告：${warning}`);
  }

  const declineKey = `${HOST_PATCH_DECLINE_PREFIX}${context.netcattyVersion}.${PATCH_VERSION}`;
  if (!options.force && await context.storage.get<boolean>(declineKey).catch(() => undefined)) {
    await fsp.rm(prepared.stageDir, { recursive: true, force: true }).catch(() => {});
    context.logger.info("eNSP Pro 宿主补丁此前已被推迟，可在命令面板手动修复");
    return { status: "declined" };
  }

  if (!options.interactive) {
    await fsp.rm(prepared.stageDir, { recursive: true, force: true }).catch(() => {});
    return { status: "needs-patch" };
  }

  let choice: string | undefined;
  try {
    choice = await context.ui.quickPick("eNSP Pro：需要修复 Netcatty 宿主补丁", [
      {
        id: "apply",
        label: "立即修复（需要管理员权限）",
        description: "修复插件输入转发和记住设备界面；完成后请重启 Netcatty",
      },
      {
        id: "later",
        label: "稍后再说",
        description: "插件输入可能无法使用；可运行命令 eNSP Pro: 修复 Netcatty 宿主补丁",
      },
    ]);
  } catch (error) {
    await fsp.rm(prepared.stageDir, { recursive: true, force: true }).catch(() => {});
    context.logger.warn?.(`eNSP Pro 暂时无法显示宿主补丁提示：${String(error)}`);
    return { status: "deferred" };
  }

  if (!choice || choice === "later") {
    await fsp.rm(prepared.stageDir, { recursive: true, force: true }).catch(() => {});
    await context.storage.set(declineKey, true).catch(() => {});
    return { status: "declined" };
  }

  const applied = await applyElevated(context, prepared);
  if (!applied.ok) {
    const message = applied.cancelled
      ? "管理员操作未完成（可能取消了 UAC 提示）。可以稍后运行命令 eNSP Pro: 修复 Netcatty 宿主补丁。"
      : String(applied.error || "未知错误");
    context.logger.error(`eNSP Pro 宿主补丁失败：${message}`);
    await showMessage(context, "eNSP Pro 宿主补丁未应用", message);
    return { status: applied.cancelled ? "cancelled" : "error", message };
  }

  const problems = await verifyPatch(resourcesDir, prepared.files);
  if (problems.length > 0) {
    const message = problems.join("\n");
    context.logger.error(`eNSP Pro 宿主补丁校验失败：${message}`);
    await showMessage(context, "eNSP Pro 宿主补丁校验失败", message);
    return { status: "error", message };
  }

  await context.storage.delete(declineKey).catch(() => {});
  await fsp.rm(prepared.stageDir, { recursive: true, force: true }).catch(() => {});
  context.logger.info(`eNSP Pro 宿主补丁已应用：${prepared.files.join(", ")}`);
  await showMessage(
    context,
    "eNSP Pro：Netcatty 宿主补丁已应用",
    `已修复 ${prepared.files.length} 个文件。请重启 Netcatty 后生效。`,
  );
  return { status: "applied", files: prepared.files };
}

/**
 * Ensure the Netcatty host is patched. Concurrent callers share one job.
 */
export function ensureHostPatched(
  context: PluginContext,
  options: { interactive: boolean; force?: boolean },
): Promise<HostPatchResult> {
  if (activeJob) return activeJob;
  activeJob = runEnsure(context, options).finally(() => {
    activeJob = null;
  });
  return activeJob;
}
