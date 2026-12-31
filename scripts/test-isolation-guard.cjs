"use strict";

const {
  closeSync,
  constants: { O_NOFOLLOW, O_RDONLY, O_WRONLY },
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  realpathSync,
} = require("node:fs");
const { basename, dirname, join } = require("node:path");

const tests = new Set([
  "check-agy.ts",
  "check-archive.ts",
  "check-codebuddy.ts",
  "check-opencode.ts",
  "check-prefs.ts",
  "check-pricing.ts",
  "check-query-cache.ts",
  "check-state-v13.ts",
  "check-storage.ts",
  "bench-baseline.ts",
  "bench-query.ts",
  "bench-storage.ts",
]);
const directories = [
  "home", "tmp", "paseo", "xdg", "claude", "codex",
  "codebuddy", "pi", "pi-sessions", "bin",
];
const workerPaths = {
  PATH: "bin",
  HOME: "home",
  TMPDIR: "tmp",
  PASEO_HOME: "paseo",
  XDG_DATA_HOME: "xdg",
  CLAUDE_CONFIG_DIR: "claude",
  CODEX_HOME: "codex",
  CODEBUDDY_CONFIG_DIR: "codebuddy",
  PI_CODING_AGENT_DIR: "pi",
  PI_CODING_AGENT_SESSION_DIR: "pi-sessions",
};
const fixed = {
  LANG: "en_US.UTF-8",
  npm_config_offline: "true",
  npm_config_update_notifier: "false",
};
const allowedKeys = new Set([...Object.keys(workerPaths), ...Object.keys(fixed), "__CF_USER_TEXT_ENCODING", "TZ"]);
const failures = [
  { reason: "preflight", worker: 70, descendant: 73 },
  { reason: "encoding-missing", worker: 71, descendant: 74 },
  { reason: "encoding-mismatch", worker: 72, descendant: 75 },
];

function stopIsolation(scope, error) {
  const failure = failures.find(({ reason }) => reason === error?.code) ?? failures[0];
  process.exit(failure[scope]);
}

function relayChildFailure(status) {
  const failure = failures.find(({ worker }) => worker === status);
  if (failure) process.exit(failure.descendant);
}

function failureStage(status) {
  for (const { reason, worker, descendant } of failures) {
    if (status === worker) return `worker-${reason}`;
    if (status === descendant) return `descendant-${reason}`;
  }
}

function fail(message) {
  throw new Error(`test isolation: ${message}`);
}

function checkDirectory(path) {
  const info = lstatSync(path);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    info.uid !== process.getuid() ||
    (info.mode & 0o7777) !== 0o700 ||
    realpathSync(path) !== path
  ) {
    fail("invalid private directory");
  }
}

function checkSentinel(path) {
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
  return info;
}

function expectDenied(path, flags) {
  let descriptor;
  try {
    descriptor = openSync(path, flags);
  } catch (error) {
    if (error && error.code === "EPERM") return;
    fail("sentinel access failed unexpectedly");
  }
  closeSync(descriptor);
  fail("sentinel access was not denied");
}

function expectAllowed(path, flags, expected) {
  const descriptor = openSync(path, flags);
  try {
    const info = fstatSync(descriptor);
    if (
      !info.isFile() ||
      info.dev !== expected.dev ||
      info.ino !== expected.ino ||
      info.uid !== process.getuid() ||
      info.nlink !== 1 ||
      (info.mode & 0o7777) !== 0o600
    ) {
      fail("positive control mismatch");
    }
  } finally {
    closeSync(descriptor);
  }
}

function parseTestArgs(testName, args) {
  if (!tests.has(testName) || !Array.isArray(args)) fail("unsupported test");
  const allowed = testName === "bench-storage.ts"
    ? new Set(["--smoke", "--order"])
    : new Set();
  const seen = new Set();
  const parsed = [];
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (!allowed.has(flag) || seen.has(flag)) fail("unsupported or duplicate argument");
    seen.add(flag);
    parsed.push(flag);
    if (flag === "--smoke") continue;
    const value = args[++index];
    if (typeof value !== "string" || !value || value.startsWith("--")) fail("missing argument value");
    if (flag === "--order") {
      if (value !== "AB" && value !== "BA") fail("invalid order");
      parsed.push(value);
    }
  }
  return parsed;
}

function checkEnvironment(env) {
  if (process.platform !== "darwin" || typeof process.getuid !== "function") {
    fail("invalid worker initialization");
  }
  if (typeof O_NOFOLLOW !== "number") fail("O_NOFOLLOW is unavailable");
  const encoding = env.__CF_USER_TEXT_ENCODING;
  if (encoding !== "0x0:0:0") {
    const error = new Error("test isolation: invalid encoding");
    error.code = encoding === undefined ? "encoding-missing" : "encoding-mismatch";
    throw error;
  }
  if (env.TZ !== "UTC" && env.TZ !== "Asia/Shanghai") fail("invalid timezone");
  const keys = Object.keys(env);
  if (keys.length !== allowedKeys.size || keys.some((key) => !allowedKeys.has(key))) fail("unexpected environment");
  for (const [key, value] of Object.entries(fixed)) {
    if (env[key] !== value) fail("invalid environment value");
  }
}

function checkPaths(env, root, paths) {
  for (const [key, name] of Object.entries(paths)) {
    if (env[key] !== join(root, name)) fail("invalid environment path");
  }
}

function checkWorkerRoot(worker, requireEmpty) {
  const privateRoot = dirname(worker);
  if (
    dirname(privateRoot) !== "/private/tmp" ||
    !/^agent-usage-isolation-[A-Za-z0-9]{6}$/.test(privateRoot.slice("/private/tmp/".length)) ||
    worker !== join(privateRoot, "worker")
  ) {
    fail("invalid worker location");
  }
  checkDirectory(privateRoot);
  checkDirectory(worker);
  for (const name of directories) checkDirectory(join(worker, name));
  if (requireEmpty) {
    for (const name of directories.filter((value) => value !== "bin")) {
      if (readdirSync(join(worker, name)).length !== 0) fail("worker directory is not empty");
    }
  }
  const binEntries = readdirSync(join(worker, "bin"));
  const nodeLink = join(worker, "bin", "node");
  if (
    binEntries.length !== 1 ||
    binEntries[0] !== "node" ||
    !lstatSync(nodeLink).isSymbolicLink() ||
    realpathSync(nodeLink) !== realpathSync(process.execPath)
  ) {
    fail("invalid private runtime");
  }
  const deniedRead = join(privateRoot, "denied-read");
  const deniedWrite = join(privateRoot, "denied-write");
  const positive = join(worker, "positive-control");
  checkSentinel(deniedRead);
  checkSentinel(deniedWrite);
  const positiveInfo = checkSentinel(positive);
  expectAllowed(positive, O_RDONLY | O_NOFOLLOW, positiveInfo);
  expectAllowed(positive, O_WRONLY | O_NOFOLLOW, positiveInfo);
  expectDenied(deniedRead, O_RDONLY | O_NOFOLLOW);
  expectDenied(deniedWrite, O_WRONLY | O_NOFOLLOW);
}

function checkTestIsolation(requireEmpty) {
  try {
    if (typeof requireEmpty !== "boolean") fail("invalid worker initialization");
    checkEnvironment(process.env);
    const worker = dirname(process.env.TMPDIR);
    checkPaths(process.env, worker, workerPaths);
    checkWorkerRoot(worker, requireEmpty);
  } catch (error) {
    stopIsolation("worker", error);
  }
}

function checkChildIsolation(env) {
  checkEnvironment(env);
  const root = dirname(env.TMPDIR);
  const worker = dirname(dirname(root));
  if (dirname(root) !== join(worker, "tmp")) fail("invalid child location");
  const paths = { ...workerPaths };
  if (/^agent-usage-archive-edge-[A-Za-z0-9]{6}$/.test(basename(root))) {
    paths.HOME = ".";
    paths.PASEO_HOME = "empty-paseo";
    paths.XDG_DATA_HOME = "empty-xdg";
    paths.CODEX_HOME = "empty-codex";
    paths.CODEBUDDY_CONFIG_DIR = "empty-cb";
    paths.PI_CODING_AGENT_DIR = "empty-pi";
    paths.PI_CODING_AGENT_SESSION_DIR = "empty-pi-sessions";
  } else if (/^agent-usage-storage-(env|collector)-[A-Za-z0-9]{6}$/.test(basename(root))) {
    if (basename(root).startsWith("agent-usage-storage-collector-") && env.HOME === join(root, "remote-home")) {
      paths.HOME = "remote-home";
    }
    paths.PI_CODING_AGENT_SESSION_DIR = "pi/sessions";
  } else {
    fail("invalid child root");
  }
  checkPaths(env, root, paths);
  checkWorkerRoot(worker, false);
  checkDirectory(root);
  for (const name of Object.values(paths)) checkDirectory(join(root, name));
}

function prepareChild(env) {
  try {
    const childEnv = Object.assign(Object.create(null), env);
    checkChildIsolation(childEnv);
    if (dirname(dirname(childEnv.TMPDIR)) !== process.env.TMPDIR || childEnv.TZ !== process.env.TZ) {
      fail("invalid child parent");
    }
    return childEnv;
  } catch (error) {
    stopIsolation("worker", error);
  }
}

exports.parseTestArgs = parseTestArgs;
exports.checkTestIsolation = checkTestIsolation;
exports.checkChildEnvironment = (env) => {
  try {
    checkEnvironment(env);
  } catch (error) {
    stopIsolation("worker", error);
  }
};
exports.checkChildIsolation = () => {
  try {
    checkChildIsolation(process.env);
  } catch (error) {
    stopIsolation("worker", error);
  }
};
exports.prepareChild = prepareChild;
exports.abortChildIsolation = () => stopIsolation("descendant");
exports.relayChildFailure = relayChildFailure;
exports.failureStage = failureStage;
