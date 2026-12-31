import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { access, chmod, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  addBucket,
  saveState,
  type ScanState,
} from "../server/scan/state";
import {
  acquireWriteFence,
  openStateStore,
  readStateVerified,
  StorageError,
} from "../server/scan/storage";
import {
  createSandbox,
  requestTotal,
  sha256File,
  syntheticGoldState,
  writeClaudeLog,
  type Sandbox,
} from "./check-storage-fixture";

const P1_COLLECTOR_SHA256 = "b55374d24f25cb307efc01c4a01e050d10625fef6c74ea094ad817c7b2ef0f5e";
const REFERENCE_FILES = [
  "server/scan/state.ts",
  "server/service.ts",
  "server/dev/scan.ts",
  "server/remote/collector.bundle.js",
  "scripts/build-collector.mjs",
] as const;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type EntryKind = "collector" | "dev" | "service";
type AccessMode = "direct" | "alias";

interface CaseResult {
  name: string;
  ok: boolean;
  detail: string;
}

interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  timedOut: boolean;
  spawnError: string | null;
}

interface EntryCase {
  root: string;
  targetDir: string;
  paseoRoot: string;
  backupPath: string;
}

interface SandboxRunner {
  file: string;
  profile: string;
}

function usage(): string {
  return [
    "Usage: tsx scripts/check-storage-fence.ts --reference <frozen-p1-root> [--f1]",
    "",
    "  --reference  Read-only frozen P1 source copy containing server/, scripts/ and node_modules.",
    "  --f1         Run only the F1 gate (requires the OS write sandbox).",
    "  --f2         Run only the F2 gate.",
    "",
    "No environment variables are used for isolation. The script creates synthetic data only under",
    "private temporary directories and never writes to --reference.",
  ].join("\n");
}

function parseArgs(argv: string[]): { reference: string | null; f1: boolean; f2: boolean } {
  let reference: string | null = null;
  let f1 = false;
  let f2 = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log(usage());
      process.exit(0);
    }
    if (arg === "--reference") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new Error("--reference requires a directory");
      reference = value;
      index += 1;
      continue;
    }
    if (arg === "--f1") {
      f1 = true;
      continue;
    }
    if (arg === "--f2") {
      f2 = true;
      continue;
    }
    throw new Error(`unknown argument: ${arg}`);
  }
  return { reference, f1: f1 || !f2, f2: f2 || !f1 };
}

function safeDetail(error: unknown, roots: string[]): string {
  let text = error instanceof Error ? error.message : String(error);
  for (const root of roots) {
    if (!root) continue;
    text = text.split(root).join("<temp>");
  }
  text = text.replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
  return text.slice(0, 240);
}

function runProcess(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 60_000,
): Promise<RunResult> {
  return new Promise((resolvePromise) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      resolvePromise({
        code: null,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.alloc(0),
        timedOut: false,
        spawnError: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let timedOut = false;
    let spawnError: string | null = null;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
    child.on("error", (error) => {
      spawnError = error.message;
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({
        code,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        timedOut,
        spawnError,
      });
    });
  });
}

function childEnv(sandbox: Sandbox): NodeJS.ProcessEnv {
  return sandbox.childEnv();
}

function sbplString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function createDenyProfile(sandbox: Sandbox, root: string, reference: string): Promise<SandboxRunner> {
  const sandboxExec = "/usr/bin/sandbox-exec";
  if (process.platform !== "darwin" || !existsSync(sandboxExec)) {
    throw new Error("unsupported: process-level write sandbox (sandbox-exec) is unavailable on this host");
  }
  const scratch = await realpath(sandbox.tmp);
  const profile = join(root, "deny-writes.sbpl");
  const readableDirectories = [
    sandbox.root,
    join(REPO_ROOT, "server"),
    join(REPO_ROOT, "shared"),
    join(REPO_ROOT, "client"),
    join(REPO_ROOT, "scripts"),
    join(REPO_ROOT, "node_modules"),
    join(reference, "server"),
    join(reference, "shared"),
    join(reference, "node_modules"),
    "/usr/lib",
    "/System/Library",
  ];
  const readableFiles = [
    process.execPath,
    realpathSync(process.execPath),
    join(REPO_ROOT, "package.json"),
    join(REPO_ROOT, "tsconfig.json"),
    join(reference, "package.json"),
    join(reference, "tsconfig.json"),
    join(reference, "scripts", "build-collector.mjs"),
    "/dev/null",
    "/dev/urandom",
    "/dev/random",
  ];
  const content = [
    "(version 1)",
    "(deny default)",
    "(deny network*)",
    "(allow process*)",
    "(allow sysctl*)",
    ...readableDirectories.map((path) => `(allow file-read* (subpath ${sbplString(path)}))`),
    ...readableFiles.map((path) => `(allow file-read* (literal ${sbplString(path)}))`),
    `(allow file-write* (subpath ${sbplString(scratch)}))`,
    `(allow file-write* (literal "/dev/null"))`,
    "",
  ].join("\n");
  await writeFile(profile, content, { mode: 0o600 });
  return { file: sandboxExec, profile };
}

async function validateReference(referenceArg: string): Promise<string> {
  const reference = await realpath(resolve(referenceArg));
  const repo = await realpath(REPO_ROOT);
  assert.notEqual(reference, repo, "reference must be the frozen P1 copy, not the working repository");
  for (const rel of REFERENCE_FILES) {
    assert.equal(existsSync(join(reference, rel)), true, `reference is missing ${rel}`);
  }
  assert.equal(
    existsSync(join(reference, "node_modules", "tsx", "dist", "loader.mjs")),
    true,
    "reference is missing node_modules/tsx/dist/loader.mjs",
  );
  assert.equal(
    await sha256File(join(reference, "server", "remote", "collector.bundle.js")),
    P1_COLLECTOR_SHA256,
    "reference collector bundle is not the frozen P1 artifact",
  );
  return reference;
}

async function referenceFingerprint(reference: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const rel of REFERENCE_FILES) out[rel] = await sha256File(join(reference, rel));
  return out;
}

function relayPath(root: string, path: string): string {
  return relative(root, path).split(sep).join("/");
}

async function snapshot(root: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        out[`${rel}/`] = "dir";
        await walk(full, rel);
      } else if (entry.isSymbolicLink()) {
        out[rel] = "symlink";
      } else {
        out[rel] = await sha256File(full);
      }
    }
  };
  await walk(root, "");
  return out;
}

function diffSnapshots(before: Record<string, string>, after: Record<string, string>): string[] {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  return [...keys].filter((key) => before[key] !== after[key]).sort();
}

function assertSnapshotsEqual(before: Record<string, string>, after: Record<string, string>, context: string): void {
  const changed = diffSnapshots(before, after);
  assert.equal(changed.length, 0, `${context}: protected snapshot changed (${changed.join(", ")})`);
}

function stripLock(snap: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(snap)) {
    if (key.endsWith(".agent-usage.lock")) continue;
    out[key] = value;
  }
  return out;
}

function seedStateTexts(): {
  state: string;
  prefs: string;
  hosts: string;
  agents: string;
} {
  return {
    state: JSON.stringify(syntheticGoldState()),
    prefs: JSON.stringify({ language: "en", refreshMinutes: 0, coCreateDismissed: false }, null, 2),
    hosts: "[]\n",
    agents: JSON.stringify(
      { claude: true, codex: true, opencode: true, pi: true, codebuddy: true, agy: true },
      null,
      2,
    ),
  };
}

async function seedTarget(targetDir: string, backupPath: string): Promise<void> {
  await mkdir(targetDir, { recursive: true, mode: 0o700 });
  await chmod(targetDir, 0o700);
  await mkdir(dirname(backupPath), { recursive: true, mode: 0o700 });
  const texts = seedStateTexts();
  await writeFile(join(targetDir, "state.json"), texts.state, { mode: 0o600 });
  await writeFile(join(targetDir, "prefs.json"), texts.prefs, { mode: 0o600 });
  await writeFile(join(targetDir, "hosts.json"), texts.hosts, { mode: 0o600 });
  await writeFile(join(targetDir, "agents.json"), texts.agents, { mode: 0o600 });
  await writeFile(backupPath, texts.state, { mode: 0o600 });
}

async function makeEntryCase(sandbox: Sandbox, caseName: string, entry: EntryKind): Promise<EntryCase> {
  const root = join(sandbox.root, "protected", caseName);
  const backupPath = join(root, "backup", "state.backup.json");
  const paseoRoot = join(root, "paseo");
  const targetDir =
    entry === "service" ? join(paseoRoot, "plugin-data", "agent-usage-plugin") : join(root, "store");
  await seedTarget(targetDir, backupPath);
  return { root, targetDir, paseoRoot, backupPath };
}

async function localRequests(statePath: string): Promise<number> {
  const parsed = JSON.parse(await readFile(statePath, "utf8")) as ScanState;
  return requestTotal(parsed.buckets);
}

function cloneGoldPlusOne(): ScanState {
  const state = JSON.parse(JSON.stringify(syntheticGoldState())) as ScanState;
  addBucket(state.buckets, "2026-02-15T11", "claude", "claude-sonnet-4-6", "acme-project", {
    r: 1,
    i: 10,
    o: 2,
    cr: 0,
    cw: 0,
    rz: 0,
    cost: 0,
    credits: 0,
  });
  return state;
}

function cloneGoldPlusTwo(): ScanState {
  const state = cloneGoldPlusOne();
  addBucket(state.buckets, "2026-02-15T12", "claude", "claude-sonnet-4-6", "acme-project", {
    r: 1,
    i: 20,
    o: 3,
    cr: 0,
    cw: 0,
    rz: 0,
    cost: 0,
    credits: 0,
  });
  return state;
}

async function symlinkInTmp(sandbox: Sandbox, label: string, target: string): Promise<string> {
  const link = join(sandbox.tmp, `${label}-${randomBytes(4).toString("hex")}`);
  const { symlink } = await import("node:fs/promises");
  await symlink(target, link, "dir");
  return link;
}

async function overwriteGuardValid(guardPath: string, targetDir: string, token?: string): Promise<void> {
  const target = await realpath(targetDir);
  const payload = {
    v: 1,
    target,
    token: token ?? randomBytes(16).toString("hex"),
    acquiredAt: Date.now(),
  };
  await writeFile(guardPath, JSON.stringify(payload), { mode: 0o600 });
  await chmod(guardPath, 0o600);
}

async function createGuard(sandbox: Sandbox, targetDir: string, label: string): Promise<string> {
  const guardDir = join(sandbox.root, "guards");
  await mkdir(guardDir, { recursive: true, mode: 0o700 });
  const guardPath = join(guardDir, `${label}-${randomBytes(4).toString("hex")}.json`);
  await overwriteGuardValid(guardPath, targetDir);
  return guardPath;
}

function deniedByStderr(stderr: Buffer): boolean {
  return /EPERM|operation not permitted/i.test(stderr.toString("utf8"));
}

function deniedByResult(value: unknown): boolean {
  return Boolean(value && typeof value === "object" && (value as { denied?: unknown }).denied === true);
}

async function writeOldServiceDriver(sandbox: Sandbox, reference: string): Promise<string> {
  const driverPath = join(sandbox.tmp, "old-service-driver.ts");
  const importUrl = pathToFileURL(join(reference, "server", "service.ts")).href;
  const source = `import { writeFileSync } from "node:fs";
import { createUsageService } from ${JSON.stringify(importUrl)};
async function main() {
  const resultPath = process.argv[2];
  let saveFailed = false;
  let denied = false;
  const original = console.error;
  console.error = (...args: unknown[]) => {
    const text = args
      .map((item) => {
        if (item instanceof Error) {
          const code = (item as { code?: unknown }).code;
          return String(code ?? "") + " " + item.message;
        }
        return String(item);
      })
      .join(" ");
    if (text.includes("state save failed")) {
      saveFailed = true;
      if (/EPERM|operation not permitted/i.test(text)) denied = true;
    }
  };
  const service = createUsageService();
  await service.refresh();
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const report = await service.report("today", undefined);
    if (!report.scanning) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  service.stop();
  console.error = original;
  if (!resultPath) throw new Error("missing result path");
  writeFileSync(resultPath, JSON.stringify({ saveFailed, denied }));
}
void main().catch(() => {
  process.exitCode = 1;
});
`;
  await writeFile(driverPath, source, { mode: 0o600 });
  return driverPath;
}

async function writePreparedProbe(sandbox: Sandbox): Promise<string> {
  const probePath = join(sandbox.tmp, "prepared-probe.cjs");
  const source = `"use strict";
const { rename, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
(async () => {
  const target = process.argv[2];
  const alias = process.argv[3];
  const parent = process.argv[4];
  const scratch = process.argv[5];
  const out = {};
  const attempt = async (name, fn) => {
    try {
      await fn();
      out[name] = "WROTE";
    } catch (error) {
      out[name] = "DENIED:" + (error && error.code ? error.code : "ERR");
    }
  };
  await attempt("prepared-rename", () => rename(join(target, "state.json.prepared.tmp"), join(target, "state.json")));
  await attempt("direct", () => writeFile(join(target, "state.json"), "DIRECT"));
  await attempt("alias", () => writeFile(join(alias, "state.json"), "ALIAS"));
  await attempt("parent-rename", () => rename(target, join(parent, "replaced-parent")));
  await attempt("control", () => writeFile(join(scratch, "control-write.txt"), "OK"));
  process.stdout.write(JSON.stringify(out));
})();
`;
  await writeFile(probePath, source, { mode: 0o600 });
  return probePath;
}

async function runOldEntry(
  sandbox: Sandbox,
  reference: string,
  runner: SandboxRunner | null,
  entry: EntryKind,
  caseInfo: EntryCase,
  mode: AccessMode,
  fenced: boolean,
  driverPath: string | null,
): Promise<{
  result: RunResult;
  denied: boolean;
  saveFailed: boolean;
}> {
  const env = childEnv(sandbox);
  const versionLoader = join(reference, "node_modules", "tsx", "dist", "loader.mjs");
  let command = process.execPath;
  let args: string[];
  let resultPath: string | null = null;
  if (entry === "collector") {
    const cacheDir =
      mode === "alias" ? await symlinkInTmp(sandbox, "alias-cache", caseInfo.targetDir) : caseInfo.targetDir;
    args = [join(reference, "server", "remote", "collector.bundle.js"), "--cache-dir", cacheDir];
  } else if (entry === "dev") {
    const dir =
      mode === "alias" ? await symlinkInTmp(sandbox, "alias-dev", caseInfo.targetDir) : caseInfo.targetDir;
    args = ["--import", versionLoader, join(reference, "server", "dev", "scan.ts"), "--dir", dir];
  } else {
    const paseoHome =
      mode === "alias" ? await symlinkInTmp(sandbox, "alias-paseo", caseInfo.paseoRoot) : caseInfo.paseoRoot;
    const resolvedHome = await realpath(paseoHome);
    const homeRelative = relative(sandbox.root, resolvedHome);
    if (!homeRelative || homeRelative === ".." || homeRelative.startsWith(`..${sep}`)) {
      throw new Error("synthetic PASEO_HOME escapes the sandbox");
    }
    env.PASEO_HOME = paseoHome;
    resultPath = join(sandbox.tmp, `service-result-${randomBytes(5).toString("hex")}.json`);
    args = ["--import", versionLoader, driverPath as string, resultPath];
  }
  if (fenced) {
    if (!runner) throw new Error("missing write sandbox runner");
    args = ["-f", runner.profile, command, ...args];
    command = runner.file;
  }
  const result = await runProcess(command, args, env, 45_000);
  let denied = deniedByStderr(result.stderr);
  let saveFailed = false;
  if (entry === "service" && resultPath) {
    try {
      const parsed = JSON.parse(await readFile(resultPath, "utf8")) as { denied?: unknown; saveFailed?: unknown };
      denied = parsed.denied === true;
      saveFailed = parsed.saveFailed === true;
    } catch {
      denied = false;
      saveFailed = false;
    }
  }
  return { result, denied, saveFailed };
}

async function assertFenceRejects(
  action: () => Promise<unknown> | unknown,
  allowedCodes: string[],
  context: string,
): Promise<void> {
  let thrown: unknown = null;
  try {
    await action();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, `${context}: expected a rejection`);
  const code = thrown instanceof StorageError ? thrown.code : null;
  assert.equal(
    code !== null && allowedCodes.includes(code),
    true,
    `${context}: expected StorageError ${allowedCodes.join("/")}, got ${code ?? "non-storage error"}`,
  );
}

async function writeNewServiceDriver(sandbox: Sandbox): Promise<string> {
  const driverPath = join(sandbox.tmp, "new-service-driver.ts");
  const serviceUrl = pathToFileURL(join(REPO_ROOT, "server", "service.ts")).href;
  const storageUrl = pathToFileURL(join(REPO_ROOT, "server", "scan", "storage.ts")).href;
  const source = `import { chmodSync, realpathSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { createUsageService } from ${JSON.stringify(serviceUrl)};
import { acquireWriteFence } from ${JSON.stringify(storageUrl)};
async function waitIdle(service: { report: (range: "today", origin?: string) => Promise<{ scanning: boolean }> }): Promise<void> {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const report = await service.report("today", undefined).catch(() => null);
    if (!report || !report.scanning) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
async function main(): Promise<void> {
  const [mode, dir, guardPath, resultPath] = process.argv.slice(2);
  if (!mode || !dir || !resultPath) throw new Error("missing arguments");
  const fence = mode === "protected" ? acquireWriteFence(dir, guardPath ?? "") : undefined;
  const service = createUsageService(fence ? { dir, fence } : { dir });
  let first = true;
  let second = true;
  try {
    await service.refresh().catch(() => ({ started: false }));
    await waitIdle(service);
    const one = await service.prefsSet({ language: "en", refreshMinutes: 0, coCreateDismissed: false });
    first = one.saved;
    if (mode === "protected") {
      const target = realpathSync(dir);
      writeFileSync(
        guardPath as string,
        JSON.stringify({ v: 1, target, token: randomBytes(16).toString("hex"), acquiredAt: Date.now() }),
      );
      chmodSync(guardPath as string, 0o600);
      const two = await service.prefsSet({ language: "en", refreshMinutes: 5, coCreateDismissed: false });
      second = two.saved;
    }
    writeFileSync(resultPath, JSON.stringify({ first, second }));
  } finally {
    await Promise.resolve(service.stop());
  }
}
void main().catch(() => {
  process.exitCode = 1;
});
`;
  await writeFile(driverPath, source, { mode: 0o600 });
  return driverPath;
}

async function runNewService(
  sandbox: Sandbox,
  mode: "default" | "protected",
  dir: string,
  guardPath: string | null,
  driverPath: string,
): Promise<{ first: boolean; second: boolean }> {
  const resultPath = join(sandbox.tmp, `new-service-result-${randomBytes(5).toString("hex")}.json`);
  const loader = join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs");
  const args = ["--import", loader, driverPath, mode, dir, guardPath ?? "", resultPath];
  const result = await runProcess(process.execPath, args, childEnv(sandbox), 45_000);
  assert.equal(result.timedOut, false, "new service child timed out");
  assert.equal(result.spawnError, null, "new service child failed to spawn");
  assert.equal(result.code, 0, "new service child exited non-zero");
  const parsed = JSON.parse(await readFile(resultPath, "utf8")) as { first?: unknown; second?: unknown };
  return { first: parsed.first === true, second: parsed.second === true };
}

async function runNewServiceDefault(sandbox: Sandbox, dir: string, driverPath: string): Promise<{ saved: boolean }> {
  const result = await runNewService(sandbox, "default", dir, null, driverPath);
  return { saved: result.first };
}

async function runRepoDev(
  sandbox: Sandbox,
  dir: string,
  extra: string[] = [],
): Promise<RunResult> {
  return runProcess(
    process.execPath,
    [
      "--import",
      join(REPO_ROOT, "node_modules", "tsx", "dist", "loader.mjs"),
      join(REPO_ROOT, "server", "dev", "scan.ts"),
      "--dir",
      dir,
      ...extra,
    ],
    childEnv(sandbox),
    30_000,
  );
}

async function runRepoCollector(
  sandbox: Sandbox,
  cacheDir: string,
  extra: string[] = [],
): Promise<RunResult> {
  return runProcess(
    process.execPath,
    [join(REPO_ROOT, "server", "remote", "collector.bundle.js"), "--cache-dir", cacheDir, ...extra],
    childEnv(sandbox),
    30_000,
  );
}

async function runF1Case(
  sandbox: Sandbox,
  reference: string,
  runner: SandboxRunner | null,
  entry: EntryKind,
  mode: AccessMode,
  fenced: boolean,
): Promise<string> {
  const c = await makeEntryCase(sandbox, `${fenced ? "fenced" : "positive"}-${entry}-${mode}`, entry);
  const statePath = join(c.targetDir, "state.json");
  const stateRel = relayPath(c.root, statePath);
  const beforeReqs = await localRequests(statePath);
  assert.equal(beforeReqs, 5, `${entry} synthetic gold baseline must start at 5 local requests`);
  const beforeSnapshot = await snapshot(c.root);
  const driverPath = entry === "service" ? await writeOldServiceDriver(sandbox, reference) : null;

  if (!fenced) {
    const run = await runOldEntry(sandbox, reference, null, entry, c, mode, false, driverPath);
    assert.equal(run.result.timedOut, false, `${entry} positive ${mode}: timed out`);
    assert.equal(run.result.spawnError, null, `${entry} positive ${mode}: spawn failed`);
    assert.equal(run.result.code, 0, `${entry} positive ${mode}: expected exit 0`);
    assert.equal(run.denied, false, `${entry} positive ${mode}: positive control must not be denied`);
    assert.equal(run.saveFailed, false, `${entry} positive ${mode}: positive control must not report save failure`);
    const afterReqs = await localRequests(statePath);
    assert.equal(afterReqs, beforeReqs + 1, `${entry} positive ${mode}: actual write must add exactly 1 request`);
    const changed = diffSnapshots(beforeSnapshot, await snapshot(c.root));
    assert.deepEqual(changed, [stateRel], `${entry} positive ${mode}: only state.json may change`);
    return `wrote state ${beforeReqs} -> ${afterReqs}`;
  }

  if (!runner) throw new Error("unsupported: no process-level write sandbox");
  const guardPath = await createGuard(sandbox, c.targetDir, `guard-${entry}-${mode}`);
  const fence = acquireWriteFence(c.targetDir, guardPath);
  const opened = await openStateStore(c.targetDir, { kind: "local", fence });
  assert.equal(opened.mode, "read-write", `${entry} ${mode}: new store must acquire the write lock with a valid fence`);
  assert.equal(opened.store.writable(), true, `${entry} ${mode}: new store must be writable before observation`);

  const initialKeys = Object.keys(beforeSnapshot);
  const lockedSnapshot = await snapshot(c.root);
  try {
    for (const access of ["direct", "alias"] as const) {
      const run = await runOldEntry(sandbox, reference, runner, entry, c, access, true, driverPath);
      assert.equal(run.result.timedOut, false, `${entry} fenced ${access}: timed out`);
      assert.equal(run.result.spawnError, null, `${entry} fenced ${access}: spawn failed`);
      if (entry === "service") {
        assert.equal(run.result.code, 0, `${entry} fenced ${access}: driver failed`);
        assert.equal(run.saveFailed, true, `${entry} fenced ${access}: old write attempt did not occur`);
        assert.equal(run.denied, true, `${entry} fenced ${access}: old write was not denied by the sandbox`);
      } else {
        assert.notEqual(run.result.code, 0, `${entry} fenced ${access}: old entry must fail when writes are denied`);
        assert.equal(run.denied, true, `${entry} fenced ${access}: old write attempt did not occur`);
      }
      assert.equal(await localRequests(statePath), beforeReqs, `${entry} fenced ${access}: state requests changed`);
      assertSnapshotsEqual(lockedSnapshot, await snapshot(c.root), `${entry} fenced ${access}`);
    }
  } finally {
    await opened.store.close();
  }
  const afterClose = await snapshot(c.root);
  assert.equal(
    Object.keys(afterClose).some((key) => key.endsWith(".agent-usage.lock")),
    false,
    `${entry} fenced: new lock was not released`,
  );
  assertSnapshotsEqual(stripLock(lockedSnapshot), afterClose, `${entry} fenced after close`);
  for (const key of initialKeys) {
    assert.equal(afterClose[key], beforeSnapshot[key], `${entry} fenced: original ${key} changed`);
  }
  return "direct+alias denied, write success 0, originals/config/backup unchanged";
}

async function runF1SecondWriter(sandbox: Sandbox): Promise<string> {
  const c = await makeEntryCase(sandbox, "second-writer", "collector");
  const guardPath = await createGuard(sandbox, c.targetDir, "guard-second-writer");
  const fence = acquireWriteFence(c.targetDir, guardPath);
  const first = await openStateStore(c.targetDir, { kind: "local", fence });
  assert.equal(first.mode, "read-write", "second-writer: first writer must be writable");
  const firstSnapshot = await snapshot(c.root);
  try {
    const second = await openStateStore(c.targetDir, { kind: "local", fence });
    try {
      assert.notEqual(second.mode, "read-write", "second-writer: second open must not become writable");
      assert.equal(second.store.writable(), false, "second-writer: second store must not be writable");
      await assertFenceRejects(
        () => second.store.commit({ state: cloneGoldPlusOne() }),
        ["fence", "locked", "unavailable"],
        "second-writer commit",
      );
    } finally {
      await second.store.close();
    }
    assertSnapshotsEqual(firstSnapshot, await snapshot(c.root), "second-writer");
  } finally {
    await first.store.close();
  }
  return "held lock blocks a second new writer with zero writes";
}

async function runF1LockOnlyControl(sandbox: Sandbox, reference: string): Promise<string> {
  const c = await makeEntryCase(sandbox, "lock-only-control", "collector");
  const statePath = join(c.targetDir, "state.json");
  const guardPath = await createGuard(sandbox, c.targetDir, "guard-lock-only");
  const fence = acquireWriteFence(c.targetDir, guardPath);
  const opened = await openStateStore(c.targetDir, { kind: "local", fence });
  assert.equal(opened.mode, "read-write", "lock-only control: new store must be writable");
  const before = await localRequests(statePath);
  try {
    const run = await runOldEntry(sandbox, reference, null, "collector", c, "direct", false, null);
    assert.equal(run.result.timedOut, false, "lock-only control: old collector timed out");
    assert.equal(run.result.code, 0, "lock-only control: old collector must succeed without the sandbox");
    assert.equal(run.denied, false, "lock-only control: old collector must not be denied");
    assert.equal(
      await localRequests(statePath),
      before + 1,
      "lock-only control: old collector must ignore the new lock (lock alone is not isolation)",
    );
  } finally {
    await opened.store.close();
  }
  return "old collector wrote despite held new lock (outer sandbox is required)";
}

async function runF1PreparedProbe(
  sandbox: Sandbox,
  runner: SandboxRunner | null,
): Promise<string> {
  if (!runner) throw new Error("unsupported: no process-level write sandbox");
  const c = await makeEntryCase(sandbox, "prepared-probe", "collector");
  await writeFile(join(c.targetDir, "state.json.prepared.tmp"), "PREPARED", { mode: 0o600 });
  const guardPath = await createGuard(sandbox, c.targetDir, "guard-prepared");
  const fence = acquireWriteFence(c.targetDir, guardPath);
  const opened = await openStateStore(c.targetDir, { kind: "local", fence });
  assert.equal(opened.mode, "read-write", "prepared probe: new store must be writable");
  const alias = await symlinkInTmp(sandbox, "alias-prepared", c.targetDir);
  const probePath = await writePreparedProbe(sandbox);
  const before = await snapshot(c.root);
  try {
    const result = await runProcess(
      runner.file,
      ["-f", runner.profile, process.execPath, probePath, c.targetDir, alias, dirname(c.targetDir), sandbox.tmp],
      childEnv(sandbox),
      30_000,
    );
    assert.equal(result.timedOut, false, "prepared probe: timed out");
    assert.equal(result.spawnError, null, "prepared probe: spawn failed");
    assert.equal(result.code, 0, "prepared probe: expected exit 0");
    const outcomes = JSON.parse(result.stdout.toString("utf8")) as Record<string, string>;
    for (const key of ["prepared-rename", "direct", "alias", "parent-rename"]) {
      assert.equal(
        outcomes[key]?.startsWith("DENIED:"),
        true,
        `prepared probe: ${key} must be denied (got ${outcomes[key] ?? "missing"})`,
      );
    }
    assert.equal(outcomes.control, "WROTE", "prepared probe: scratch control write must succeed");
    assertSnapshotsEqual(before, await snapshot(c.root), "prepared probe");
  } finally {
    await opened.store.close();
  }
  return "direct/alias/prepared-rename/parent-rename denied; scratch control wrote";
}

async function f2DefaultEntry(sandbox: Sandbox): Promise<string> {
  const c = await makeEntryCase(sandbox, "f2-default", "collector");
  const newDriver = await writeNewServiceDriver(sandbox);
  const statePath = join(c.targetDir, "state.json");
  const validGuard = (overrides: Record<string, unknown> = {}): string =>
    JSON.stringify({
      v: 1,
      target: realpathSync(c.targetDir),
      token: randomBytes(16).toString("hex"),
      acquiredAt: Date.now(),
      ...overrides,
    });
  const forgedInside = join(c.targetDir, "guard.json");
  const forgedSibling = join(c.root, "guard.json");
  const wrongTargetGuard = join(sandbox.root, "guards", "wrong-target.json");
  const badModeGuard = join(sandbox.root, "guards", "bad-mode.json");
  const shortTokenGuard = join(sandbox.root, "guards", "short-token.json");
  await mkdir(dirname(wrongTargetGuard), { recursive: true, mode: 0o700 });
  await writeFile(forgedInside, validGuard(), { mode: 0o600 });
  await writeFile(forgedSibling, validGuard(), { mode: 0o600 });
  await writeFile(wrongTargetGuard, validGuard({ target: join(c.root, "other-target") }), { mode: 0o600 });
  await writeFile(badModeGuard, validGuard(), { mode: 0o600 });
  await chmod(badModeGuard, 0o644);
  await writeFile(shortTokenGuard, validGuard({ token: "short" }), { mode: 0o600 });
  const before = await snapshot(c.root);

  const opened = await openStateStore(c.targetDir, { kind: "local" });
  try {
    assert.notEqual(opened.mode, "read-write", "default no-fence open must not take over a legacy store");
    assert.equal(opened.store.writable(), false, "default no-fence open must be non-writable");
    await assertFenceRejects(
      () => opened.store.commit({ state: cloneGoldPlusOne() }),
      ["fence", "locked", "unavailable"],
      "default open commit",
    );
  } finally {
    await opened.store.close();
  }
  await assertFenceRejects(
    () => saveState(c.targetDir, cloneGoldPlusOne()),
    ["fence", "locked", "unavailable"],
    "default saveState",
  );
  const readOnly = await readStateVerified(c.targetDir);
  assert.equal(requestTotal(readOnly.buckets), 5, "default read-only verification must still read 5 requests");
  assert.equal(await localRequests(statePath), 5, "default entry must not overwrite legacy state");
  const afterStorage = await snapshot(c.root);
  assertSnapshotsEqual(before, afterStorage, "default storage entry");
  assert.equal(
    Object.keys(afterStorage).some((key) => key.includes(".agent-usage-manifest.json")),
    false,
    "default entry must not publish a manifest",
  );
  assert.equal(await pathExists(join(c.targetDir, ".agent-usage-backups")), false, "default entry must not create an adoption backup");

  const serviceResult = await runNewServiceDefault(sandbox, c.targetDir, newDriver);
  assert.equal(serviceResult.saved, false, "default service must not accept writes without isolation");
  assertSnapshotsEqual(before, await snapshot(c.root), "default service");

  const devResult = await runRepoDev(sandbox, c.targetDir);
  assert.equal(devResult.timedOut, false, "default dev scan: timed out");
  assert.equal(devResult.spawnError, null, "default dev scan: spawn failed");
  assert.notEqual(devResult.code, 0, "default dev scan must refuse writes without isolation");
  assertSnapshotsEqual(before, await snapshot(c.root), "default dev scan");
  const devForged = await runRepoDev(sandbox, c.targetDir, ["--fence", forgedInside]);
  assert.equal(devForged.timedOut, false, "forged-fence dev scan: timed out");
  assert.notEqual(devForged.code, 0, "forged guard inside target must not unlock dev scan");
  assertSnapshotsEqual(before, await snapshot(c.root), "forged-fence dev scan");

  const collectorDefault = await runRepoCollector(sandbox, c.targetDir);
  assert.equal(collectorDefault.timedOut, false, "default collector: timed out");
  assert.equal(collectorDefault.spawnError, null, "default collector: spawn failed");
  assert.notEqual(collectorDefault.code, 0, "default collector must refuse writes without isolation");
  assertSnapshotsEqual(before, await snapshot(c.root), "default collector");
  const collectorForged = await runRepoCollector(sandbox, c.targetDir, ["--fence", forgedInside]);
  assert.equal(collectorForged.timedOut, false, "forged-fence collector: timed out");
  assert.notEqual(collectorForged.code, 0, "forged guard inside target must not unlock collector");
  assertSnapshotsEqual(before, await snapshot(c.root), "forged-fence collector");

  await assertFenceRejects(
    () => acquireWriteFence(c.targetDir, forgedInside),
    ["fence"],
    "forged guard inside target",
  );
  await assertFenceRejects(
    () => acquireWriteFence(c.targetDir, wrongTargetGuard),
    ["fence"],
    "guard with mismatched target",
  );
  await assertFenceRejects(
    () => acquireWriteFence(c.targetDir, badModeGuard),
    ["fence"],
    "guard with group/world permissions",
  );
  await assertFenceRejects(
    () => acquireWriteFence(c.targetDir, shortTokenGuard),
    ["fence"],
    "guard with short token",
  );
  const afterGuards = await snapshot(c.root);
  assertSnapshotsEqual(before, afterGuards, "forged guard validation");

  const missingStateDir = join(c.root, "missing-state");
  await mkdir(missingStateDir, { recursive: true, mode: 0o700 });
  await writeFile(join(missingStateDir, "prefs.json"), JSON.stringify({ language: "en" }), { mode: 0o600 });
  await writeFile(join(missingStateDir, "hosts.json"), "[]\n", { mode: 0o600 });
  const missingBefore = await snapshot(missingStateDir);
  const missingOpened = await openStateStore(missingStateDir, { kind: "local" });
  try {
    assert.notEqual(missingOpened.mode, "read-write", "missing state with history must not become fresh");
    assert.equal(missingOpened.store.writable(), false, "missing state with history must not be writable");
    await assertFenceRejects(
      () => missingOpened.store.commit({ state: cloneGoldPlusOne() }),
      ["fence", "locked", "unavailable", "fresh"],
      "missing state commit",
    );
  } finally {
    await missingOpened.store.close();
  }
  assertSnapshotsEqual(missingBefore, await snapshot(missingStateDir), "missing state with history");
  assert.equal(existsSync(join(missingStateDir, "state.json")), false, "missing state must not be silently created");
  return "default open/saveState/service/dev-scan/collector read-only; forged guard files ignored; missing-state guard checked";
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function f2IsolationLoss(sandbox: Sandbox): Promise<string> {
  const c = await makeEntryCase(sandbox, "f2-loss", "collector");
  const newDriver = await writeNewServiceDriver(sandbox);
  const statePath = join(c.targetDir, "state.json");
  const guardPath = await createGuard(sandbox, c.targetDir, "guard-loss");

  const preFence = acquireWriteFence(c.targetDir, guardPath);
  await overwriteGuardValid(guardPath, c.targetDir);
  const preOpened = await openStateStore(c.targetDir, { kind: "local", fence: preFence });
  try {
    assert.notEqual(preOpened.mode, "read-write", "pre-adoption isolation loss must not take over");
    assert.equal(preOpened.store.writable(), false, "pre-adoption isolation loss must stay read-only");
    await assertFenceRejects(
      () => preOpened.store.commit({ state: cloneGoldPlusOne() }),
      ["fence", "locked", "unavailable"],
      "pre-adoption loss commit",
    );
  } finally {
    await preOpened.store.close();
  }
  assert.equal(
    existsSync(join(c.targetDir, ".agent-usage-manifest.json")),
    false,
    "pre-adoption isolation loss must not publish a manifest",
  );
  assert.equal(
    existsSync(join(c.targetDir, ".agent-usage-backups")),
    false,
    "pre-adoption isolation loss must not create an adoption backup",
  );

  await overwriteGuardValid(guardPath, c.targetDir);
  const fence = acquireWriteFence(c.targetDir, guardPath);
  const opened = await openStateStore(c.targetDir, { kind: "local", fence });
  assert.equal(opened.mode, "read-write", "valid fence adoption must open read-write");
  assert.equal(opened.store.writable(), true, "valid fence adoption must be writable");
  const committed = await opened.store.commit({ state: cloneGoldPlusOne(), backup: true });
  assert.equal(committed.seq >= 2, true, "protected commit must advance the sequence");
  assert.equal(await localRequests(statePath), 6, "protected commit must persist +1 request");
  const afterCommit = await snapshot(c.root);
  assert.equal(
    Object.keys(afterCommit).some((key) => key.includes(".agent-usage-backups/")),
    true,
    "protected commit with backup must retain a backup",
  );

  await overwriteGuardValid(guardPath, c.targetDir);
  assert.equal(fence.check(), false, "isolation loss must invalidate the held fence");
  await assertFenceRejects(
    () => opened.store.commit({ state: cloneGoldPlusTwo() }),
    ["fence"],
    "post-backup loss commit",
  );
  assert.equal(opened.store.mode, "read-only", "post-loss store must switch to read-only");
  assertSnapshotsEqual(afterCommit, await snapshot(c.root), "post-loss commit");
  await assertFenceRejects(
    () => opened.store.saveState(cloneGoldPlusTwo()),
    ["fence"],
    "post-loss saveState",
  );
  assertSnapshotsEqual(afterCommit, await snapshot(c.root), "post-loss saveState");
  await opened.store.close();
  const afterClose = await snapshot(c.root);
  assert.equal(
    Object.keys(afterClose).some((key) => key.endsWith(".agent-usage.lock")),
    false,
    "post-loss close must release the lock",
  );
  assertSnapshotsEqual(stripLock(afterCommit), afterClose, "post-loss close");

  const reopened = await openStateStore(c.targetDir, { kind: "local" });
  try {
    assert.notEqual(reopened.mode, "read-write", "default reopen after isolation loss must not write");
    assert.equal(reopened.store.writable(), false, "default reopen after isolation loss must be read-only");
    await assertFenceRejects(
      () => reopened.store.commit({ state: cloneGoldPlusTwo() }),
      ["fence", "locked", "unavailable"],
      "reopen after loss commit",
    );
  } finally {
    await reopened.store.close();
  }
  assertSnapshotsEqual(stripLock(afterCommit), await snapshot(c.root), "reopen after loss");

  for (let restart = 0; restart < 2; restart += 1) {
    const serviceResult = await runNewServiceDefault(sandbox, c.targetDir, newDriver);
    assert.equal(serviceResult.saved, false, `service restart ${restart + 1} must stay read-only after loss`);
    assertSnapshotsEqual(stripLock(afterCommit), await snapshot(c.root), `service restart ${restart + 1}`);
  }
  return "pre-adoption loss read-only; protected commit ok; post-backup loss froze; restart x2 read-only";
}

async function f2ServiceProtected(sandbox: Sandbox): Promise<string> {
  const c = await makeEntryCase(sandbox, "f2-service-protected", "service");
  const newDriver = await writeNewServiceDriver(sandbox);
  const statePath = join(c.targetDir, "state.json");
  const guardPath = await createGuard(sandbox, c.targetDir, "guard-service-protected");
  const before = await snapshot(c.root);
  const protectedRun = await runNewService(sandbox, "protected", c.targetDir, guardPath, newDriver);
  assert.equal(protectedRun.first, true, "protected service must accept config writes");
  assert.equal(protectedRun.second, false, "service must reject writes after isolation loss");
  assert.equal(await localRequests(statePath), 6, "protected service scan must persist +1 request");
  const prefs = JSON.parse(await readFile(join(c.targetDir, "prefs.json"), "utf8")) as { refreshMinutes?: unknown };
  assert.equal(prefs.refreshMinutes, 0, "post-loss prefs write must not land");
  const manifest = JSON.parse(
    await readFile(join(c.targetDir, ".agent-usage-manifest.json"), "utf8"),
  ) as { origin?: unknown };
  assert.equal(manifest.origin, "adopted", "protected service must adopt the legacy store");
  const afterProtected = await snapshot(c.root);
  assert.notEqual(diffSnapshots(before, afterProtected).length, 0, "protected service must actually write");

  const restarted = await runNewServiceDefault(sandbox, c.targetDir, newDriver);
  assert.equal(restarted.saved, false, "default service restart after isolation loss must stay read-only");
  assertSnapshotsEqual(afterProtected, await snapshot(c.root), "service restart after isolation loss");
  const restartedAgain = await runNewServiceDefault(sandbox, c.targetDir, newDriver);
  assert.equal(restartedAgain.saved, false, "second service restart after isolation loss must stay read-only");
  assertSnapshotsEqual(afterProtected, await snapshot(c.root), "second service restart after isolation loss");
  return "protected service wrote (5 -> 6); post-loss write rejected; restart x2 read-only";
}

async function f2NewEntriesProtected(sandbox: Sandbox): Promise<string> {
  const devCase = await makeEntryCase(sandbox, "f2-new-dev", "dev");
  const devGuard = await createGuard(sandbox, devCase.targetDir, "guard-new-dev");
  const devRun = await runRepoDev(sandbox, devCase.targetDir, ["--fence", devGuard]);
  assert.equal(devRun.timedOut, false, "protected new dev scan: timed out");
  assert.equal(devRun.code, 0, "protected new dev scan must succeed with a valid fence");
  assert.equal(await localRequests(join(devCase.targetDir, "state.json")), 6, "protected new dev scan must persist +1 request");
  const devManifest = JSON.parse(
    await readFile(join(devCase.targetDir, ".agent-usage-manifest.json"), "utf8"),
  ) as { origin?: unknown };
  assert.equal(devManifest.origin, "adopted", "protected new dev scan must adopt the legacy store");

  const collectorCase = await makeEntryCase(sandbox, "f2-new-collector", "collector");
  const collectorGuard = await createGuard(sandbox, collectorCase.targetDir, "guard-new-collector");
  const collectorRun = await runRepoCollector(sandbox, collectorCase.targetDir, ["--fence", collectorGuard]);
  assert.equal(collectorRun.timedOut, false, "protected new collector: timed out");
  assert.equal(collectorRun.code, 0, "protected new collector must succeed with a valid fence");
  assert.equal(
    await localRequests(join(collectorCase.targetDir, "state.json")),
    6,
    "protected new collector must persist +1 request",
  );
  const collectorManifest = JSON.parse(
    await readFile(join(collectorCase.targetDir, ".agent-usage-manifest.json"), "utf8"),
  ) as { origin?: unknown };
  assert.equal(collectorManifest.origin, "adopted", "protected new collector must adopt the legacy store");
  return "protected new dev scan + collector each wrote 5 -> 6 with valid fence";
}

async function main(): Promise<void> {
  const { reference: referenceArg, f1: runF1, f2: runF2 } = parseArgs(process.argv.slice(2));
  if (!referenceArg) {
    console.error(usage());
    process.exitCode = 2;
    return;
  }
  const reference = await validateReference(referenceArg);
  const referenceBefore = await referenceFingerprint(reference);
  const results: CaseResult[] = [];
  const roots = [reference, resolve(referenceArg), REPO_ROOT];
  let sandbox: Sandbox | null = null;

  const record = async (name: string, fn: () => Promise<string>): Promise<boolean> => {
    try {
      const detail = await fn();
      results.push({ name, ok: true, detail });
      return true;
    } catch (error) {
      results.push({ name, ok: false, detail: safeDetail(error, [...roots, sandbox?.root ?? ""]) });
      return false;
    }
  };

  try {
    sandbox = await createSandbox("fence");
    roots.push(sandbox.root, realpathSync(sandbox.root));
    await writeClaudeLog(sandbox, "sess-fence", [
      { id: "msg-fence-1", input: 1_000_000, output: 200_000 },
    ]);

    if (runF1) {
      const runner = await createDenyProfile(sandbox, sandbox.root, reference);
      const preparedDetail = await runF1PreparedProbe(sandbox, runner);
      results.push({ name: "F1.prepared-probe", ok: true, detail: preparedDetail });

      let positiveFailed = false;
      for (const entry of ["collector", "dev", "service"] as const) {
        for (const mode of ["direct", "alias"] as const) {
          const ok = await record(`F1.positive.${entry}.${mode}`, () =>
            runF1Case(sandbox as Sandbox, reference, null, entry, mode, false),
          );
          if (!ok) positiveFailed = true;
        }
      }
      if (positiveFailed) {
        for (const entry of ["collector", "dev", "service"] as const) {
          results.push({
            name: `F1.fenced.${entry}`,
            ok: false,
            detail: "not run: writable positive control did not persist an actual write",
          });
        }
        results.push({
          name: "F1.new-lock.reentry",
          ok: false,
          detail: "not run: writable positive control did not persist an actual write",
        });
        results.push({
          name: "F1.lock-only-control",
          ok: false,
          detail: "not run: writable positive control did not persist an actual write",
        });
      } else {
        for (const entry of ["collector", "dev", "service"] as const) {
          await record(`F1.fenced.${entry}`, () => runF1Case(sandbox as Sandbox, reference, runner, entry, "direct", true));
        }
        await record("F1.new-lock.reentry", () => runF1SecondWriter(sandbox as Sandbox));
        await record("F1.lock-only-control", () => runF1LockOnlyControl(sandbox as Sandbox, reference));
      }
    }

    if (runF2) {
      await record("F2.default-entry", () => f2DefaultEntry(sandbox as Sandbox));
      await record("F2.isolation-loss", () => f2IsolationLoss(sandbox as Sandbox));
      await record("F2.service-protected", () => f2ServiceProtected(sandbox as Sandbox));
      await record("F2.new-entries-protected", () => f2NewEntriesProtected(sandbox as Sandbox));
    }
  } finally {
    if (sandbox) await sandbox.cleanup();
  }

  const referenceAfter = await referenceFingerprint(reference);
  const referenceChanged = diffSnapshots(referenceBefore, referenceAfter);
  if (referenceChanged.length > 0) {
    results.push({
      name: "reference-readonly",
      ok: false,
      detail: `reference changed: ${referenceChanged.join(", ")}`,
    });
  } else {
    results.push({ name: "reference-readonly", ok: true, detail: "frozen reference hashes unchanged" });
  }

  for (const result of results) {
    console.log(`${result.ok ? "PASS" : "FAIL"} ${result.name}: ${result.detail}`);
  }
  const failed = results.filter((result) => !result.ok).length;
  console.log(`storage fence checks: ${results.length - failed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
