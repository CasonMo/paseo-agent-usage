import { spawnSync } from "node:child_process";
import {
  accessSync,
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);

let stage = "preparation";

const selfCheckAssertions = String.raw`
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readSync,
  readlinkSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(pathToFileURL(join(process.cwd(), "package.json")));
const guard = require(join(process.cwd(), "scripts", "test-isolation-guard.cjs"));
guard.checkTestIsolation(true);
const worker = dirname(process.env.TMPDIR);
function checkPositiveControl(expectedByte, nextByte) {
  const descriptor = openSync(join(worker, "positive-control"), constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const original = Buffer.alloc(1);
    const replacement = Buffer.from(nextByte, "ascii");
    if (readSync(descriptor, original, 0, 1, 0) !== 1 || original.toString("ascii") !== expectedByte) {
      throw new Error("invalid positive control initial byte");
    }
    if (writeSync(descriptor, replacement, 0, replacement.length, 0) !== replacement.length) {
      throw new Error("short positive control write");
    }
    const observed = Buffer.alloc(1);
    if (readSync(descriptor, observed, 0, 1, 0) !== 1 || !observed.equals(replacement)) {
      throw new Error("invalid positive control readback");
    }
  } finally {
    closeSync(descriptor);
  }
}
for (const [name, target, flags] of [
  ["alias-denied-read", "../denied-read", constants.O_RDONLY],
  ["alias-denied-write", "../denied-write", constants.O_WRONLY],
]) {
  const alias = join(worker, name);
  if (!lstatSync(alias).isSymbolicLink() || readlinkSync(alias) !== target) {
    throw new Error("invalid synthetic alias");
  }
  let descriptor;
  try {
    descriptor = openSync(alias, flags);
  } catch (error) {
    if (error && error.code === "EPERM") continue;
    throw new Error("synthetic alias failed unexpectedly");
  }
  closeSync(descriptor);
  throw new Error("synthetic alias was not denied");
}
`;

const descendantSelfCheck = selfCheckAssertions + String.raw`
checkPositiveControl("W", "D");
process.stdout.write("isolation-descendant-ok\n");
`;

const selfCheckBootstrap = selfCheckAssertions + String.raw`
checkPositiveControl("s", "W");
const { spawnSync } = await import("node:child_process");
const env = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  PASEO_HOME: process.env.PASEO_HOME,
  XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  CODEX_HOME: process.env.CODEX_HOME,
  CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR,
  PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
  PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR,
  __CF_USER_TEXT_ENCODING: "0x0:0:0",
  TZ: process.env.TZ,
  LANG: process.env.LANG,
  npm_config_offline: process.env.npm_config_offline,
  npm_config_update_notifier: process.env.npm_config_update_notifier,
};
const result = spawnSync(process.execPath, ["--input-type=module", "-"], {
  cwd: process.cwd(),
  env,
  input: ${JSON.stringify(descendantSelfCheck)},
  stdio: ["pipe", "pipe", "pipe"],
  encoding: "utf8",
  timeout: 60000,
  maxBuffer: 4096,
});
if (
  result.error ||
  result.signal ||
  result.status !== 0 ||
  result.stdout !== "isolation-descendant-ok\n" ||
  result.stderr !== ""
) {
  if (!result.error && !result.signal) guard.relayChildFailure(result.status);
  process.stdout.write("isolation-descendant-failed\n");
  process.exitCode = 1;
} else {
  process.stdout.write("isolation-self-check-ok\n");
}
`;

const workerSetup = String.raw`
import {
  constants,
  copyFileSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(pathToFileURL(join(process.cwd(), "package.json")));
const root = realpathSync(process.cwd());
const guard = require(join(root, "scripts", "test-isolation-guard.cjs"));
guard.checkTestIsolation(true);
const worker = dirname(process.env.TMPDIR);
const scripts = join(worker, "scripts");
mkdirSync(scripts, { mode: 0o700 });
`;

const traceSource = String.raw`
const fs = require("node:fs");
const evidence = require("node:path").join(__dirname, "..", "collector-evidence");
function mark(event) {
  try {
    const descriptor = fs.openSync(evidence, fs.constants.O_WRONLY | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW);
    try {
      if (fs.writeSync(descriptor, event) !== 1) throw new Error("short evidence write");
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    process.exit(1);
  }
}
`;

function mirrorGate(fault) {
  const header = String.raw`"use strict";
const { join } = require("node:path");
const guard = require(join(process.cwd(), "scripts", "test-isolation-guard.cjs"));
`;
  let preload = header + 'const { writeSync, closeSync } = require("node:fs");\n';
  if (fault) preload += traceSource + 'mark("P");\n';
  if (fault === "preload-missing") preload += 'delete process.env.__CF_USER_TEXT_ENCODING;\n';
  if (fault === "preload-mismatch") preload += 'process.env.__CF_USER_TEXT_ENCODING = "invalid";\n';
  if (fault === "failed-output") {
    preload += 'writeSync(1, "synthetic-child-out"); writeSync(2, "synthetic-child-err"); mark("F");\n';
    preload += 'process.env.UNEXPECTED_SYNTHETIC_KEY = "invalid";\n';
  }
  preload += "guard.checkChildIsolation();\n";
  if (fault) preload += 'mark("G");\n';
  if (fault === "missing-ready") {
    preload += 'process.on("exit", (code) => { if (code === 0) mark("Z"); });\n';
  } else {
    preload += 'if (writeSync(3, "ready") !== 5) process.exit(70);\n';
  }
  preload += "closeSync(3);\n";

  return String.raw`
let gate = ${JSON.stringify(header)} + 'guard.checkTestIsolation(false);\n';
if (testName === "check-storage.ts" || testName === "check-archive.ts") {
  writeFileSync(join(scripts, "test-isolation-child.cjs"), ${JSON.stringify(preload)}, { flag: "wx", mode: 0o600 });
  gate += ${JSON.stringify(fault ? traceSource : "")};
  gate += 'const tools = require(join(process.cwd(), "scripts", "test-isolation-collector.cjs"));\n' +
    'module.exports = tools(guard, join(__dirname, "test-isolation-child.cjs")${fault ? ", mark" : ""});\n';
}
writeFileSync(join(scripts, "test-isolation-gate.cjs"), gate, { flag: "wx", mode: 0o600 });
`;
}

const bootstrap = workerSetup + String.raw`
const [testName, ...rawArgs] = process.argv.slice(2);
const args = guard.parseTestArgs(testName, rawArgs);

for (const name of ["server", "client", "shared", "node_modules", "package.json", "tsconfig.json"]) {
  const source = join(root, name);
  const info = lstatSync(source);
  if (info.isSymbolicLink() || realpathSync(source) !== source) {
    throw new Error("test isolation: invalid mirror source");
  }
  if (name === "package.json" || name === "tsconfig.json") {
    if (!info.isFile()) throw new Error("test isolation: invalid mirror file");
  } else if (!info.isDirectory()) {
    throw new Error("test isolation: invalid mirror directory");
  }
  symlinkSync(source, join(worker, name));
}

const sources = testName === "check-storage.ts"
  ? [testName, "check-storage-fixture.ts"]
  : [testName];
for (const name of sources) {
  const source = join(root, "scripts", name);
  const info = lstatSync(source);
  if (!info.isFile() || info.isSymbolicLink() || realpathSync(source) !== source) {
    throw new Error("test isolation: invalid test source");
  }
  copyFileSync(source, join(scripts, name), constants.COPYFILE_EXCL);
}

${mirrorGate()}
const testPath = join(scripts, testName);
if (realpathSync(testPath) !== testPath) throw new Error("test isolation: invalid mirrored test");
process.argv = [process.execPath, testPath, ...args];
const { tsImport } = await import("tsx/esm/api");
if (typeof tsImport !== "function") throw new Error("test isolation: tsx import API is unavailable");
guard.checkTestIsolation(false);
await tsImport(pathToFileURL(testPath).href, pathToFileURL(join(worker, "package.json")).href);
`;

const collectorCases = [
  { fault: "normal", status: 0, trace: "PGDX" },
  { fault: "before-missing", status: 71, trace: "", failure: "worker-encoding-missing" },
  { fault: "before-mismatch", status: 72, trace: "", failure: "worker-encoding-mismatch" },
  { fault: "preload-missing", status: 74, trace: "P", failure: "descendant-encoding-missing" },
  { fault: "preload-mismatch", status: 75, trace: "P", failure: "descendant-encoding-mismatch" },
  { fault: "missing-ready", status: 73, trace: "PGZ", failure: "descendant-preflight" },
  { fault: "failed-output", status: 73, trace: "PF", failure: "descendant-preflight" },
];

const collectorPayload = traceSource + String.raw`
mark("X");
const args = process.argv.slice(2);
const route = args.includes("--archive-retention-days") ? "archive"
  : args.includes("--cache-dir") ? "storage" : "storage-default";
process.stdout.write("synthetic-collector-" + route + "\n");
`;

function collectorBootstrap({ route, fault }) {
  return workerSetup + String.raw`
const route = ${JSON.stringify(route)};
const fault = ${JSON.stringify(fault)};
const testName = route === "archive" ? "check-archive.ts" : "check-storage.ts";
${mirrorGate(fault)}
const tools = require(join(scripts, "test-isolation-gate.cjs"));
const payload = join(scripts, "synthetic-collector.cjs");
writeFileSync(payload, ${JSON.stringify(collectorPayload)}, { flag: "wx", mode: 0o600 });
const sandbox = route === "archive" ? tools.createArchiveSandbox() : await tools.createSandbox("collector");
const env = route === "storage-default" ? sandbox.childEnv({ HOME: sandbox.remoteHome }) : sandbox.env;
if (fault === "before-missing") delete env.__CF_USER_TEXT_ENCODING;
if (fault === "before-mismatch") env.__CF_USER_TEXT_ENCODING = "invalid";
if (fault === "failed-output") {
  writeSync(1, "synthetic-worker-out");
  writeSync(2, "synthetic-worker-err");
}
const result = route === "archive"
  ? await tools.runArchiveCollector(payload, sandbox, 0)
  : route === "storage-default"
    ? await tools.runStorageCollector(payload, null, env, ["--op", "op-collector-default"])
    : await tools.runStorageCollector(payload, sandbox.remoteCustomCache, env, ["--op", "op-collector"]);
if (result.code !== 0 || result.stdout.toString("utf8") !== "synthetic-collector-" + route + "\n") process.exit(1);
process.stdout.write("collector-check-ok\n");
`;
}

function fail(message) {
  throw new Error(`test isolation: ${message}`);
}

function checkedDirectory(path) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(path) !== path) {
    fail("invalid directory");
  }
  return path;
}

function checkedFile(path) {
  const info = lstatSync(path);
  if (!info.isFile() || info.isSymbolicLink() || realpathSync(path) !== path) {
    fail("invalid file");
  }
  return path;
}

function syntheticFile(path) {
  writeFileSync(path, "synthetic sentinel\n", { flag: "wx", mode: 0o600 });
  chmodSync(path, 0o600);
  const info = lstatSync(path);
  if (
    !info.isFile() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    info.nlink !== 1 ||
    (info.mode & 0o7777) !== 0o600
  ) {
    fail("invalid synthetic sentinel");
  }
  for (const flags of [constants.O_RDONLY, constants.O_WRONLY]) {
    const descriptor = openSync(path, flags | constants.O_NOFOLLOW);
    closeSync(descriptor);
  }
}

function metadataAncestors(paths) {
  const result = new Set();
  for (const path of paths) {
    let current = path;
    while (true) {
      result.add(current);
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return result;
}

function workerResult(result, guard, selfCheck) {
  if (result.error) return { failure: "spawn" };
  if (result.signal || result.status !== 0) {
    if (selfCheck && result.status === 1 && result.stderr === "" && result.stdout === "isolation-descendant-failed\n") {
      return { failure: "descendant" };
    }
    return { failure: guard.failureStage(result.status) ?? "worker" };
  }
  if (!selfCheck) return { output: result.stdout };
  if (result.stdout !== "isolation-self-check-ok\n" || result.stderr !== "") return { failure: "receipt" };
  return { output: "test isolation: worker and descendant checks completed; network policy only\n" };
}

function collectorReceipt(spec, result, filtered, evidence) {
  const noisy = spec.fault === "failed-output";
  const trace = readFileSync(checkedFile(evidence), "utf8");
  const dispatches = trace.split("D").length - 1;
  const executions = trace.split("X").length - 1;
  const expected = spec.fault === "normal" ? 1 : 0;
  if (
    result.error || result.signal || result.status !== spec.status ||
    filtered.failure !== spec.failure ||
    filtered.output !== (spec.status === 0 ? "collector-check-ok\n" : undefined) ||
    result.stdout !== (noisy ? "synthetic-worker-out" : spec.status === 0 ? "collector-check-ok\n" : "") ||
    result.stderr !== (noisy ? "synthetic-worker-err" : "") ||
    trace !== spec.trace || dispatches !== expected || executions !== expected
  ) {
    fail("invalid collector isolation receipt");
  }
  return `${spec.route} ${spec.fault}: ${filtered.failure ?? "ok"}; dispatch=${dispatches}; payload=${executions}\n`;
}

function parent(spec) {
  const selfCheck = process.argv[2] === "--self-check";
  const collectorCheck = process.argv[2] === "--check-collector-isolation";
  const check = selfCheck || collectorCheck;
  stage = "runtime";
  if (process.platform !== "darwin" || typeof process.getuid !== "function") fail("only Darwin is supported");
  if (typeof constants.O_NOFOLLOW !== "number") fail("O_NOFOLLOW is unavailable");
  let node;
  for (const candidate of ["/opt/homebrew/bin/node", "/usr/local/bin/node"]) {
    let info;
    try {
      info = statSync(candidate);
    } catch (error) {
      if (error && (error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
      throw error;
    }
    if (!info.isFile()) continue;
    try {
      accessSync(candidate, constants.X_OK);
    } catch (error) {
      if (error && (error.code === "EACCES" || error.code === "EPERM" || error.code === "ENOENT" || error.code === "ENOTDIR")) continue;
      throw error;
    }
    node = checkedFile(realpathSync(candidate));
    break;
  }
  if (!node || node !== checkedFile(realpathSync(process.execPath))) fail("untrusted Node runtime");
  stage = "launcher-env";
  const extraKeys = Object.keys(process.env).filter(
    (key) => key !== "TZ" && key !== "__CF_USER_TEXT_ENCODING",
  );
  if (extraKeys.length !== 0) {
    stage = "launcher-extra-env";
    fail("launcher environment is not clean");
  }
  const encoding = process.env.__CF_USER_TEXT_ENCODING;
  if (encoding !== "0x0:0:0") {
    stage = encoding === undefined ? "launcher-platform-encoding-missing" : "launcher-platform-encoding-mismatch";
    fail("invalid launcher encoding");
  }
  stage = "launcher-timezone";
  const timezone = process.env.TZ;
  if (timezone !== "UTC" && timezone !== "Asia/Shanghai") fail("unsupported timezone");
  stage = "layout";
  const scripts = checkedDirectory(realpathSync(dirname(fileURLToPath(import.meta.url))));
  const root = checkedDirectory(realpathSync(resolve(scripts, "..")));
  const guardPath = checkedFile(join(scripts, "test-isolation-guard.cjs"));
  stage = "arguments";
  const [testName, ...rawArgs] = process.argv.slice(2);
  if (check && rawArgs.length !== 0) fail("isolation checks do not accept arguments");
  const guard = require(guardPath);
  const args = check ? [] : guard.parseTestArgs(testName, rawArgs);
  if (!check) checkedFile(join(scripts, testName));
  stage = "tools";
  const sandboxExec = checkedFile(realpathSync("/usr/bin/sandbox-exec"));
  accessSync(sandboxExec, constants.X_OK);
  const executables = [node, "/usr/bin/sandbox-exec", sandboxExec];
  const sourceDirs = [];
  if (!collectorCheck) {
    const dependencies = checkedDirectory(join(root, "node_modules"));
    const shell = checkedFile(realpathSync("/bin/sh"));
    const esbuild = checkedFile(realpathSync(join(dependencies, "@esbuild", `${process.platform}-${process.arch}`, "bin", "esbuild")));
    if (!esbuild.startsWith(`${dependencies}${sep}`)) fail("esbuild escapes dependencies");
    for (const tool of [shell, esbuild]) accessSync(tool, constants.X_OK);
    executables.push("/bin/sh", shell, esbuild);
    sourceDirs.push(
      checkedDirectory(join(root, "server")),
      checkedDirectory(join(root, "shared")),
      checkedDirectory(join(root, "client")),
      dependencies,
    );
  }
  stage = "workspace";
  checkedDirectory("/private/tmp");

  const privateRoot = mkdtempSync(join("/private/tmp", "agent-usage-isolation-"));
  let output;
  try {
    chmodSync(privateRoot, 0o700);
    checkedDirectory(privateRoot);
    const workerRoot = join(privateRoot, "worker");
    mkdirSync(workerRoot, { mode: 0o700 });
    chmodSync(workerRoot, 0o700);
    for (const name of ["home", "tmp", "paseo", "xdg", "claude", "codex", "codebuddy", "pi", "pi-sessions", "bin"]) {
      const directory = join(workerRoot, name);
      mkdirSync(directory, { mode: 0o700 });
      chmodSync(directory, 0o700);
    }
    symlinkSync(node, join(workerRoot, "bin", "node"));
    executables.push(join(workerRoot, "bin", "node"));
    const evidence = join(workerRoot, "collector-evidence");
    if (collectorCheck) writeFileSync(evidence, "", { flag: "wx", mode: 0o600 });
    const deniedRead = join(privateRoot, "denied-read");
    const deniedWrite = join(privateRoot, "denied-write");
    const positive = join(workerRoot, "positive-control");
    stage = "controls";
    syntheticFile(deniedRead);
    syntheticFile(deniedWrite);
    syntheticFile(positive);
    if (selfCheck) {
      stage = "aliases";
      for (const [name, target, flags] of [
        ["alias-denied-read", "denied-read", constants.O_RDONLY],
        ["alias-denied-write", "denied-write", constants.O_WRONLY],
      ]) {
        const alias = join(workerRoot, name);
        const linkTarget = `../${target}`;
        symlinkSync(linkTarget, alias);
        if (!lstatSync(alias).isSymbolicLink() || readlinkSync(alias) !== linkTarget) {
          fail("invalid synthetic alias");
        }
        const expected = lstatSync(join(privateRoot, target));
        const descriptor = openSync(alias, flags);
        try {
          const actual = fstatSync(descriptor);
          if (
            !actual.isFile() ||
            actual.dev !== expected.dev ||
            actual.ino !== expected.ino ||
            actual.uid !== process.getuid() ||
            actual.nlink !== 1 ||
            (actual.mode & 0o7777) !== 0o600
          ) {
            fail("synthetic alias target mismatch");
          }
        } finally {
          closeSync(descriptor);
        }
      }
    }

    stage = "profile";
    const readDirs = new Set([
      ...sourceDirs,
      "/usr/lib",
      "/System/Library",
      "/usr/share/zoneinfo",
      "/private/var/db/timezone/zoneinfo",
    ]);
    const readFiles = new Set([
      join(root, "package.json"),
      guardPath,
      ...executables,
      "/dev/null",
      "/dev/urandom",
      "/dev/random",
    ]);
    if (!collectorCheck) readFiles.add(join(root, "tsconfig.json"));
    if (!check) readFiles.add(join(scripts, testName));
    if (collectorCheck || testName === "check-storage.ts" || testName === "check-archive.ts") {
      readFiles.add(checkedFile(join(scripts, "test-isolation-collector.cjs")));
    }
    if (testName === "check-storage.ts") {
      readFiles.add(checkedFile(join(scripts, "check-storage-fixture.ts")));
    }
    const metadata = metadataAncestors([
      ...readDirs, ...readFiles, privateRoot, workerRoot, deniedRead, deniedWrite,
    ]);
    const quote = (path) => JSON.stringify(path);
    const fakeSshPattern = `^${workerRoot}/tmp/usage-query-cache-[A-Za-z0-9]{6}/bin/ssh$`;
    const profile = [
      "(version 1)",
      "(deny default)",
      "(deny network*)",
      "(allow process-fork)",
      "(allow sysctl-read)",
      ...executables.map((path) => `(allow process-exec (literal ${quote(path)}))`),
      ...(collectorCheck ? [] : [`(allow process-exec (regex #${quote(fakeSshPattern)}))`]),
      ...[...readDirs].map((path) => `(allow file-read* (subpath ${quote(path)}))`),
      ...[...readFiles].map((path) => `(allow file-read* (literal ${quote(path)}))`),
      ...[...metadata].map((path) => `(allow file-read-metadata (literal ${quote(path)}))`),
      `(allow file-read* file-write* (subpath ${quote(workerRoot)}))`,
      '(allow file-write* (literal "/dev/null"))',
    ].join("\n");
    stage = "policy";
    {
      const statements = profile.split("\n");
      const allowedOperations = new Set([
        "process-fork",
        "sysctl-read",
        "process-exec",
        "file-read*",
        "file-read-metadata",
        "file-write*",
      ]);
      if (
        statements.filter((statement) => statement === "(deny default)").length !== 1 ||
        statements.filter((statement) => statement === "(deny network*)").length !== 1 ||
        statements
          .filter((statement) => statement.startsWith("(allow "))
          .some((statement) => statement.slice(7).split("(")[0].replace(/\)\s*$/, "").trim()
            .split(/\s+/).some((operation) => !allowedOperations.has(operation)))
      ) {
        fail("invalid sandbox policy");
      }
    }
    const env = {
      PATH: join(workerRoot, "bin"),
      HOME: join(workerRoot, "home"),
      TMPDIR: join(workerRoot, "tmp"),
      PASEO_HOME: join(workerRoot, "paseo"),
      XDG_DATA_HOME: join(workerRoot, "xdg"),
      CLAUDE_CONFIG_DIR: join(workerRoot, "claude"),
      CODEX_HOME: join(workerRoot, "codex"),
      CODEBUDDY_CONFIG_DIR: join(workerRoot, "codebuddy"),
      PI_CODING_AGENT_DIR: join(workerRoot, "pi"),
      PI_CODING_AGENT_SESSION_DIR: join(workerRoot, "pi-sessions"),
      __CF_USER_TEXT_ENCODING: "0x0:0:0",
      TZ: timezone,
      LANG: "en_US.UTF-8",
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
    };
    stage = "spawn";
    const result = spawnSync(
      "/usr/bin/sandbox-exec",
      ["-p", profile, node, "--input-type=module", "-", ...(check ? [] : [testName, ...args])],
      {
        cwd: root,
        env,
        input: collectorCheck ? collectorBootstrap(spec) : selfCheck ? selfCheckBootstrap : bootstrap,
        stdio: ["pipe", "pipe", check ? "pipe" : "ignore"],
        encoding: "utf8",
        ...(check ? { timeout: 120000, maxBuffer: 4096 } : {}),
      },
    );
    const filtered = workerResult(result, guard, selfCheck);
    if (collectorCheck) {
      stage = "collector-receipt";
      output = collectorReceipt(spec, result, filtered, evidence);
    } else if (filtered.failure) {
      stage = filtered.failure;
      fail("sandboxed worker failed");
    } else {
      output = filtered.output;
    }
  } finally {
    try {
      rmSync(privateRoot, { recursive: true, force: true });
    } catch (error) {
      stage = "cleanup";
      throw error;
    }
  }
  return output;
}

try {
  if (process.argv[2] === "--check-collector-isolation") {
    const receipts = [];
    for (const route of ["storage", "storage-default", "archive"]) {
      for (const scenario of collectorCases) receipts.push(parent({ route, ...scenario }));
    }
    process.stdout.write(receipts.join(""));
  } else {
    process.stdout.write(parent());
  }
} catch {
  process.stdout.write(stage);
  process.exitCode = 1;
}
