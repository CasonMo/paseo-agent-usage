"use strict";

const { spawn } = require("node:child_process");
const { lstatSync, mkdtempSync, mkdirSync, realpathSync, symlinkSync } = require("node:fs");
const { rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");

const storagePrefix = "agent-usage-storage-";
const collectorProgram = String.raw`
if (process.argv[1] !== "-") process.exit(70);
process.argv.splice(1, 1);
const { dirname, join } = require("node:path");
const { lstatSync, realpathSync } = require("node:fs");
const root = dirname(process.env.TMPDIR);
const bundle = process.argv[1];
const allowed = [
  join(root, "collector.candidate.js"),
  join(process.cwd(), "server", "remote", "collector.bundle.js"),
  join(dirname(dirname(root)), "scripts", "synthetic-collector.cjs"),
];
if (!allowed.includes(bundle) || !lstatSync(bundle, { throwIfNoEntry: false })?.isFile() || realpathSync(bundle) !== bundle) {
  process.exit(70);
}
require(bundle);
`;
const probeProgram = String.raw`
const want = ["PATH","HOME","TMPDIR","PASEO_HOME","XDG_DATA_HOME","CLAUDE_CONFIG_DIR","CODEX_HOME","CODEBUDDY_CONFIG_DIR","PI_CODING_AGENT_DIR","PI_CODING_AGENT_SESSION_DIR","__CF_USER_TEXT_ENCODING","TZ","LANG","npm_config_offline","npm_config_update_notifier"];
if (Object.keys(process.env).length !== want.length || want.some((key) => !process.env[key])) process.exit(2);
if (!process.env.HOME.startsWith(process.argv[2])) process.exit(3);
if (!process.env.PASEO_HOME.startsWith(process.argv[2])) process.exit(4);
if (process.env.TZ !== process.argv[3]) process.exit(5);
if (process.env.npm_config_offline !== "true") process.exit(6);
`;

module.exports = function collectorTools(guard, preload, mark) {
  const { abortChildIsolation } = guard;

  function environment(root, archive) {
    const paths = {
      PATH: join(root, "bin"),
      HOME: archive ? root : join(root, "home"),
      TMPDIR: join(root, "tmp"),
      PASEO_HOME: join(root, archive ? "empty-paseo" : "paseo"),
      XDG_DATA_HOME: join(root, archive ? "empty-xdg" : "xdg"),
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      CODEX_HOME: join(root, archive ? "empty-codex" : "codex"),
      CODEBUDDY_CONFIG_DIR: join(root, archive ? "empty-cb" : "codebuddy"),
      PI_CODING_AGENT_DIR: join(root, archive ? "empty-pi" : "pi"),
      PI_CODING_AGENT_SESSION_DIR: join(root, archive ? "empty-pi-sessions" : "pi/sessions"),
    };
    const env = {
      ...paths,
      __CF_USER_TEXT_ENCODING: "0x0:0:0",
      TZ: process.env.TZ,
      LANG: "en_US.UTF-8",
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
    };
    guard.checkChildEnvironment(env);
    for (const path of Object.values(paths)) mkdirSync(path, { recursive: true, mode: 0o700 });
    return env;
  }

  function createArchiveSandbox() {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "agent-usage-archive-edge-")));
    return { root, cacheDir: join(root, "collector-cache"), env: environment(root, true) };
  }

  async function createSandbox(label) {
    if (!/^[a-zA-Z0-9-]+$/.test(label)) abortChildIsolation();
    const root = realpathSync(mkdtempSync(join(tmpdir(), `${storagePrefix}${label}-`)));
    const env = environment(root, false);
    const localDir = join(env.PASEO_HOME, "plugin-data", "agent-usage-plugin");
    const remoteHome = join(root, "remote-home");
    const remoteCustomCache = join(root, "remote-custom-cache");
    const logDir = join(root, "log");
    for (const path of [localDir, remoteHome, remoteCustomCache, logDir]) {
      mkdirSync(path, { recursive: true, mode: 0o700 });
    }
    symlinkSync(process.execPath, join(env.PATH, "node"));
    return {
      root,
      home: env.HOME,
      tmp: env.TMPDIR,
      paseo: env.PASEO_HOME,
      localDir,
      remoteHome,
      remoteDefaultCache: join(remoteHome, ".cache", "agent-usage-plugin"),
      remoteCustomCache,
      claudeDir: env.CLAUDE_CONFIG_DIR,
      binDir: env.PATH,
      logDir,
      env,
      childEnv(extra = {}) {
        const keys = Object.keys(extra);
        if (keys.length === 0) return { ...env };
        if (keys.length !== 1 || keys[0] !== "HOME" || extra.HOME !== remoteHome) abortChildIsolation();
        try {
          if (dirname(remoteHome) !== root) abortChildIsolation();
          for (const path of [root, remoteHome]) {
            const info = lstatSync(path);
            if (!info.isDirectory() || info.isSymbolicLink() || realpathSync(path) !== path) abortChildIsolation();
          }
        } catch {
          abortChildIsolation();
        }
        return { ...env, HOME: remoteHome };
      },
      async cleanup() {
        if (!root.startsWith(join(realpathSync(tmpdir()), storagePrefix))) abortChildIsolation();
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  function runIsolatedChild(args, env, program, timeout) {
    const childEnv = guard.prepareChild(env);
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ["--require", preload, "--input-type=commonjs", "-", ...args], {
        env: childEnv,
        stdio: ["pipe", "pipe", "ignore", "pipe"],
        timeout,
        killSignal: "SIGKILL",
      });
      const receipt = child.stdio[3];
      const output = [];
      let length = 0;
      let ready = "";
      let released = false;
      let inputFailed = false;
      function abort() {
        child.kill("SIGKILL");
        abortChildIsolation();
      }
      child.on("error", abortChildIsolation);
      child.stdin.on("error", () => { inputFailed = true; });
      child.stdout.on("error", abort);
      receipt.on("error", abort);
      receipt.on("data", (chunk) => {
        ready += chunk.toString("latin1");
        if (ready.length > 5) abort();
      });
      receipt.on("end", () => {
        released = ready === "ready";
        if (!released) {
          child.stdin.end();
          return;
        }
        mark?.("D");
        child.stdin.end(program);
      });
      child.stdout.on("data", (chunk) => {
        length += chunk.length;
        if (length > 1024 * 1024) abort();
        output.push(chunk);
      });
      child.on("close", (code, signal) => {
        guard.relayChildFailure(code);
        if (mark && (signal || code !== 0)) process.exit(1);
        if (signal || code === null || !released || inputFailed) abortChildIsolation();
        resolve({ code, stdout: code === 0 ? Buffer.concat(output) : Buffer.alloc(0) });
      });
    }).catch(abortChildIsolation);
  }

  function runStorageCollector(bundle, cacheDir, env, extraArgs = []) {
    const args = [bundle];
    if (cacheDir !== null) args.push("--cache-dir", cacheDir);
    return runIsolatedChild([...args, ...extraArgs], env, collectorProgram, 45_000);
  }

  function runArchiveCollector(bundle, sandbox, retention) {
    const args = [bundle, "--cache-dir", sandbox.cacheDir];
    if (retention !== undefined) args.push("--archive-retention-days", String(retention));
    return runIsolatedChild(args, sandbox.env, collectorProgram, 45_000);
  }

  async function testIsolatedEnv(sandbox) {
    const result = await runIsolatedChild([sandbox.root, sandbox.env.TZ], sandbox.env, probeProgram, 10_000);
    if (result.code !== 0) abortChildIsolation();
  }

  return { createSandbox, createArchiveSandbox, runStorageCollector, runArchiveCollector, testIsolatedEnv, abortChildIsolation };
};
