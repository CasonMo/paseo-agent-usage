import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { serializeHostsFile } from "../server/remote/hosts-file";
import { loadState, saveState, STATE_VERSION, type ScanState } from "../server/scan/state";
import {
  acquireWriteFence,
  inspectStore,
  openStateStore,
  readRemoteStateVerified,
  recoverStore,
  remoteTargetIdOf,
  StorageError,
  verifyInfoFromInspection,
  type OpenStoreResult,
  type RemoteIdentity,
  type RemoteVerifyInfo,
  type StateStore,
  type StorageErrorCode,
  type WriteFence,
} from "../server/scan/storage";
import {
  abortChildIsolation,
  addLocalIncrement,
  addRemoteIncrement,
  assertGoldAnchors,
  buildCollectorCandidate,
  canonical,
  copyDir,
  createGuard,
  createSandbox,
  listFiles,
  requestTotal,
  runStorageCollector,
  sha256File,
  snapshotDir,
  syntheticGoldState,
  syntheticRemoteState,
  testIsolatedEnv,
  writeClaudeLog,
  writeLegacyState,
  type Sandbox,
} from "./check-storage-fixture";

const MANIFEST_NAME = ".agent-usage-manifest.json";
const PENDING_NAME = ".agent-usage-pending.json";
const REMOTE_NAME = ".agent-usage-remote.json";
const LOCK_NAME = ".agent-usage.lock";
const BACKUP_DIR_NAME = ".agent-usage-backups";

interface CaseResult {
  name: string;
  status: "passed" | "failed";
}

type FsHook = (first: string, second: string) => void;

interface FsHooks {
  renameSync?: FsHook;
  unlinkSync?: FsHook;
  openSync?: FsHook;
}

function cloneState(state: ScanState): ScanState {
  return JSON.parse(JSON.stringify(state)) as ScanState;
}

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

async function withFsHooks<T>(hooks: FsHooks, fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, (...args: unknown[]) => unknown>();
  const target = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const method of Object.keys(hooks) as Array<keyof FsHooks>) {
    const original = target[method]!;
    saved.set(method, original);
    target[method] = function (this: unknown, ...args: unknown[]): unknown {
      (hooks[method] as FsHook)(String(args[0]), args.length > 1 ? String(args[1]) : "");
      return original.apply(fs, args);
    };
  }
  try {
    return await fn();
  } finally {
    for (const [method, original] of saved) target[method] = original;
  }
}

async function readJson<T>(path: string): Promise<T> {
  return JSON.parse(await readFile(path, "utf8")) as T;
}

function parseProjection(stdout: Buffer): { v?: unknown; buckets?: Record<string, { r: number }> } {
  const text = stdout.toString("utf8");
  assert.equal(text.length > 0, true, "collector produced no projection");
  const parsed = JSON.parse(text) as { v?: unknown; buckets?: Record<string, { r: number }> };
  assert.equal(parsed.v, 2, "collector projection version must stay v2");
  return parsed;
}

async function expectStorageError(
  fn: () => Promise<unknown>,
  codes: readonly StorageErrorCode[],
  context: string,
): Promise<StorageError> {
  try {
    await fn();
  } catch (error) {
    assert.ok(error instanceof StorageError, `${context}: expected StorageError`);
    assert.ok(codes.includes(error.code), `${context}: expected ${codes.join("/")} but got ${error.code}`);
    return error;
  }
  assert.fail(`${context}: expected rejection`);
}

async function openFresh(sandbox: Sandbox, label: string): Promise<{ dir: string; opened: OpenStoreResult; store: StateStore }> {
  const raw = join(sandbox.root, label);
  const opened = await openStateStore(raw);
  assert.equal(opened.mode, "read-write", `${label}: fresh store must open writable`);
  assert.equal(opened.fresh, true, `${label}: fresh store must be marked fresh`);
  return { dir: fs.realpathSync(raw), opened, store: opened.store };
}

async function adoptLocal(
  sandbox: Sandbox,
  label: string,
  state: ScanState,
): Promise<{ dir: string; opened: OpenStoreResult; store: StateStore; fence: WriteFence; guardPath: string }> {
  const raw = join(sandbox.root, label);
  await writeLegacyState(raw, state);
  const dir = fs.realpathSync(raw);
  const { guardPath, fence } = await createGuard(sandbox, dir, label);
  const opened = await openStateStore(dir, { kind: "local", fence });
  assert.equal(opened.mode, "read-write", `${label}: adopted legacy store must open writable with a fence`);
  assert.equal(opened.fresh, false);
  assert.equal(opened.meta.origin, "adopted");
  assert.equal(opened.meta.seq, 1);
  return { dir, opened, store: opened.store, fence, guardPath };
}

async function adoptRemote(
  sandbox: Sandbox,
  label: string,
  dir: string,
  state: ScanState,
): Promise<{ dir: string; opened: OpenStoreResult; store: StateStore; fence: WriteFence; guardPath: string }> {
  await writeLegacyState(dir, state);
  const real = fs.realpathSync(dir);
  const { guardPath, fence } = await createGuard(sandbox, real, label);
  const opened = await openStateStore(real, { kind: "remote", fence });
  assert.equal(opened.mode, "read-write", `${label}: adopted remote store must open writable with a fence`);
  assert.equal(opened.fresh, false);
  assert.equal(opened.meta.origin, "adopted");
  assert.equal(opened.meta.seq, 1);
  return { dir: real, opened, store: opened.store, fence, guardPath };
}

function remoteVerify(dir: string): RemoteVerifyInfo {
  return verifyInfoFromInspection(inspectStore(dir, "remote"));
}

function identityFor(target: string, cacheDir: string | null): RemoteIdentity {
  return { target, port: null, cacheDir };
}

async function seedRemoteBinding(
  local: StateStore,
  identity: RemoteIdentity,
  remoteDir: string,
  hostName: string,
  op: string,
): Promise<RemoteVerifyInfo> {
  await local.beginRemote(identity, op, hostName);
  const info = remoteVerify(remoteDir);
  assert.equal(info.verified, true, "seed remote state must be verified");
  assert.equal(info.hasState, true);
  const result = await local.completeRemote(identity, {
    ok: true,
    op,
    commit: {
      generation: info.generation!,
      seq: info.seq,
      batchId: "seed-batch",
      op,
      stateBytes: info.stateBytes,
      stateSha256: info.stateSha256!,
      targetId: info.targetId,
    },
  });
  assert.equal(result.outcome, "has-new", "seed binding must record the initial remote commit");
  return info;
}

async function committedLocal(sandbox: Sandbox, label: string, state: ScanState): Promise<{ dir: string; store: StateStore; opened: OpenStoreResult }> {
  const { dir, opened, store } = await openFresh(sandbox, label);
  await store.saveState(state, "seed");
  return { dir, store, opened };
}

function tempFiles(dir: string): string[] {
  return fs.readdirSync(dir).filter((name) => name.startsWith(".commit-") || name.startsWith(".prev-"));
}

async function testGoldV13RoundTrip(sandbox: Sandbox): Promise<void> {
  const dir = join(sandbox.root, "gold");
  const original = syntheticGoldState();
  await saveState(dir, original);
  assert.deepEqual(await readdir(dir), [MANIFEST_NAME, "state.json"].sort(), "state dir must contain state.json and its manifest");
  assert.equal((await sha256File(join(dir, "state.json"))).length, 64);

  const loaded = await loadState(dir);
  assert.equal(loaded.version, STATE_VERSION);
  assert.deepEqual(canonical(loaded), canonical(original), "v13 gold state must round-trip without field loss");
  assertGoldAnchors(loaded, "gold round-trip");

  addLocalIncrement(loaded);
  assert.equal(requestTotal(loaded.buckets), 6, "one appended local call must total exactly 6");
  await saveState(dir, loaded);
  const reloaded = await loadState(dir);
  assert.equal(requestTotal(reloaded.buckets), 6, "appended local call must persist exactly once");
  assert.equal(requestTotal(reloaded.archive?.buckets ?? {}), 1, "deleted-source archive must survive append");
  assert.equal(requestTotal(reloaded.agy?.["conv-1"]?.buckets ?? {}), 1, "agy archive must survive append");
  assert.equal(reloaded.sessions["claude\u0001sess-live"]?.r, 3, "live session must grow from 2 to 3 exactly once");
  await saveState(dir, reloaded);
  const again = await loadState(dir);
  assert.deepEqual(canonical(again), canonical(reloaded), "repeated save/load must be zero-delta");
}

async function testStorageGoldAdoptAppend(sandbox: Sandbox): Promise<void> {
  const original = syntheticGoldState();
  const dir = join(sandbox.root, "gold-store");
  await writeLegacyState(dir, original);
  const originalBytes = await readFile(join(dir, "state.json"));
  const { guardPath, fence } = await createGuard(sandbox, fs.realpathSync(dir), "gold-store");
  const opened = await openStateStore(fs.realpathSync(dir), { kind: "local", fence });
  assert.equal(opened.mode, "read-write");
  assert.equal(opened.meta.origin, "adopted");
  assert.equal(opened.meta.seq, 1);
  assert.deepEqual(canonical(opened.state), canonical(original), "adoption must keep the exact v13 payload");
  assertGoldAnchors(opened.state!, "storage adoption");

  const backupRoot = join(fs.realpathSync(dir), BACKUP_DIR_NAME);
  const backups = await readdir(backupRoot);
  assert.equal(backups.length, 1, "legacy adoption must create exactly one backup");
  const backupDir = join(backupRoot, backups[0]!);
  const backupBytes = await readFile(join(backupDir, "state.json"));
  assert.equal(backupBytes.equals(originalBytes), true, "backup bytes must match the original v13 file");
  const backupManifest = await readJson<{ stateBytes?: number; stateSha256?: string; stateVersion?: number }>(join(backupDir, "manifest.json"));
  assert.equal(backupManifest.stateVersion, 13);
  assert.equal(backupManifest.stateBytes, originalBytes.length);
  assert.equal(backupManifest.stateSha256, await sha256File(join(backupDir, "state.json")));
  await opened.store.close();

  const reopened = await openStateStore(fs.realpathSync(dir), { kind: "local", fence });
  assert.equal(reopened.mode, "read-write");
  assert.equal((await readdir(backupRoot)).length, 1, "reopening must not duplicate the backup");
  assert.equal(reopened.meta.seq, 1);
  assert.equal(reopened.store.writable(), true);

  const next = cloneState(reopened.state!);
  addLocalIncrement(next);
  const commit = await reopened.store.saveState(next, "op-append");
  assert.equal(commit.seq, 2);
  assert.equal(commit.parentSeq, 1);
  assert.equal(requestTotal(reopened.store.state!.buckets), 6);
  assert.equal(requestTotal(reopened.store.state!.hosts["lab-1"]?.buckets ?? {}), 1);
  assert.equal(requestTotal(reopened.store.state!.archive?.buckets ?? {}), 1);
  assert.equal(requestTotal(reopened.store.state!.agy?.["conv-1"]?.buckets ?? {}), 1);
  assert.equal(reopened.store.state!.archive?.files?.["/synthetic/archived.jsonl"]?.ledgerFrom0, true);
  assert.equal(reopened.store.state!.sessions["claude\u0001sess-live"]?.r, 3);
  assert.equal(reopened.store.state!.opencode.watermark, 42);
  await reopened.store.close();

  for (let pass = 0; pass < 2; pass += 1) {
    const again = await openStateStore(fs.realpathSync(dir), { kind: "local", fence });
    assert.equal(again.mode, "read-write");
    assert.equal(again.meta.seq, 2, "reopen must not replay or bump seq");
    assert.equal(requestTotal(again.state!.buckets), 6, "reopen must not lose or duplicate usage");
    assert.equal(requestTotal(again.state!.archive?.buckets ?? {}), 1);
    assert.equal(requestTotal(again.state!.agy?.["conv-1"]?.buckets ?? {}), 1);
    assert.equal(again.state!.archive?.files?.["/synthetic/archived.jsonl"]?.ledgerFrom0, true);
    assert.equal(again.state!.sessions["claude\u0001sess-live"]?.r, 3);
    assert.equal(again.state!.opencode.watermark, 42);
    if (pass === 1) {
      const extra = cloneState(again.state!);
      addLocalIncrement(extra);
      await again.store.saveState(extra, "op-append-2");
      assert.equal(requestTotal(again.store.state!.buckets), 7, "one more append must add exactly one");
      assert.equal(requestTotal(again.store.state!.archive?.buckets ?? {}), 1);
      assert.equal(again.store.state!.sessions["claude\u0001sess-live"]?.r, 4);
    }
    await again.store.close();
  }
  assert.equal(fs.existsSync(guardPath), true);
}

async function testOfflineCollectorCacheDirs(sandbox: Sandbox): Promise<void> {
  const logPath = await writeClaudeLog(sandbox, "sess-collector", [{ id: "msg-collector-1", input: 1200, output: 300 }]);
  assert.equal((await listFiles(sandbox.claudeDir)).length, 1);
  const candidate = await buildCollectorCandidate(sandbox);

  const custom = await runStorageCollector(candidate, sandbox.remoteCustomCache, sandbox.env, ["--op", "op-collector"]);
  assert.equal(custom.code, 0, "custom-cache collector must exit cleanly");
  const customProjection = parseProjection(custom.stdout);
  assert.equal(requestTotal(customProjection.buckets ?? {}), 1, "custom-cache projection must contain the synthetic call");
  const customInspect = inspectStore(sandbox.remoteCustomCache, "remote");
  assert.equal(customInspect.verified, true);
  const customCommitCount = customInspect.seq;
  assert.equal(customCommitCount >= 1, true, "collector must persist at least one commit");
  const customProjectionCommit = (JSON.parse(custom.stdout.toString("utf8")) as { commit?: { op?: string; seq?: number; targetId?: string } }).commit;
  assert.equal(customProjectionCommit?.op, "op-collector", "collector projection must carry its durable commit receipt");
  assert.equal(customProjectionCommit?.seq, customCommitCount);
  assert.equal(customProjectionCommit?.targetId, remoteTargetIdOf(sandbox.remoteCustomCache));
  const customState = (await readRemoteStateVerified(sandbox.remoteCustomCache)).state;
  assert.equal(requestTotal(customState.buckets), 1, "custom cacheDir state must contain exactly one call");
  assert.deepEqual(await readdir(sandbox.localDir), [], "collector must not touch local PASEO_HOME data");

  const defaultEnv = sandbox.childEnv({ HOME: sandbox.remoteHome });
  const fallback = await runStorageCollector(candidate, null, defaultEnv, ["--op", "op-collector-default"]);
  assert.equal(fallback.code, 0, "default-cache collector must exit cleanly");
  const fallbackProjection = parseProjection(fallback.stdout);
  assert.equal(requestTotal(fallbackProjection.buckets ?? {}), 1, "default-cache projection must contain the synthetic call");
  const fallbackInspect = inspectStore(sandbox.remoteDefaultCache, "remote");
  assert.equal(fallbackInspect.verified, true);
  assert.equal(fallbackInspect.seq >= 1, true);
  const fallbackState = (await readRemoteStateVerified(sandbox.remoteDefaultCache)).state;
  assert.equal(requestTotal(fallbackState.buckets), 1, "default remote cache state must contain exactly one call");
  assert.deepEqual(await readdir(sandbox.localDir), [], "default-cache collector must not touch local PASEO_HOME data");
  assert.equal((await listFiles(sandbox.logDir)).includes(logPath), false);

  const customBefore = await snapshotDir(sandbox.remoteCustomCache);
  const verified = await runStorageCollector(candidate, sandbox.remoteCustomCache, sandbox.env, ["--verify-only"]);
  assert.equal(verified.code, 0, "verify-only must exit cleanly");
  const verifiedJson = JSON.parse(verified.stdout.toString("utf8")) as {
    verify?: boolean;
    verified?: boolean;
    seq?: number;
    targetId?: string;
    pending?: boolean;
  };
  assert.equal(verifiedJson.verify, true);
  assert.equal(verifiedJson.verified, true);
  assert.equal(verifiedJson.seq, customCommitCount);
  assert.equal(verifiedJson.pending, false);
  assert.equal(verifiedJson.targetId, remoteTargetIdOf(sandbox.remoteCustomCache));
  assert.deepEqual(await snapshotDir(sandbox.remoteCustomCache), customBefore, "verify-only must not create lock or write files");

  const missingDir = join(sandbox.root, "collector-missing-cache");
  const missingVerify = await runStorageCollector(candidate, missingDir, sandbox.env, ["--verify-only"]);
  assert.equal(missingVerify.code, 0, "verify-only on a missing cache must not fail");
  assert.equal(fs.existsSync(missingDir), false, "verify-only must not create the cache directory");
}

async function testB1(sandbox: Sandbox): Promise<void> {
  const { dir, store, fence } = await adoptLocal(sandbox, "b1", syntheticGoldState());
  const next = cloneState(store.state!);
  addLocalIncrement(next);
  const prefs = { language: "zh", refreshMinutes: 30, coCreateDismissed: false, archiveRetentionDays: 1 };
  const manifestHash = await sha256File(join(dir, MANIFEST_NAME));
  const stateHash = await sha256File(join(dir, "state.json"));

  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(dir, "state.json")) throw errno("ENOSPC");
      },
    },
    async () => {
      await assert.rejects(() => store.commit({ state: next, prefs, op: "b1" }), "half-batch commit must fail");
    },
  );
  assert.equal(store.writable(), false, "failed commit must freeze the writer");
  await assert.rejects(() => store.saveState(next), "frozen store must reject later commits");
  await store.close();

  assert.equal(await sha256File(join(dir, "state.json")), stateHash, "state.json must stay at the previous batch");
  const diskPrefs = await readJson<{ archiveRetentionDays?: number }>(join(dir, "prefs.json"));
  assert.equal(diskPrefs.archiveRetentionDays, 1, "prefs was replaced before the injected crash point");
  assert.equal(await sha256File(join(dir, MANIFEST_NAME)), manifestHash, "manifest must remain at the previous batch");
  const pending = await readJson<{ seq?: number; parentSeq?: number }>(join(dir, PENDING_NAME));
  assert.equal(pending.seq, 2);
  assert.equal(pending.parentSeq, 1);

  const half = await openStateStore(dir, { kind: "local", fence });
  assert.equal(half.mode, "read-only", "half batch must reopen read-only");
  assert.equal(half.store.writable(), false);
  assert.equal(half.error?.code, "batch");
  assert.equal(requestTotal(half.state?.buckets ?? {}), 5, "read-only snapshot must be the old verified batch");
  await assert.rejects(() => half.store.saveState(next), "half batch must reject writes before scheduling");
  assert.equal(await sha256File(join(dir, "state.json")), stateHash);
  assert.equal(await sha256File(join(dir, MANIFEST_NAME)), manifestHash);
  await half.store.close();

  const recovered = await recoverStore(dir, { action: "complete", fence });
  assert.equal(recovered.mode, "read-write");
  assert.equal(recovered.meta.seq, 2);
  assert.equal(requestTotal(recovered.state!.buckets), 6, "matched batch recovery must include the committed increment");
  assert.equal(requestTotal(recovered.state!.hosts["lab-1"]?.buckets ?? {}), 1);
  assert.equal(requestTotal(recovered.state!.archive?.buckets ?? {}), 1, "retention recovery must not prune archive");
  assert.equal(requestTotal(recovered.state!.agy?.["conv-1"]?.buckets ?? {}), 1);
  assert.equal(recovered.state!.archive?.files?.["/synthetic/archived.jsonl"]?.ledgerFrom0, true);
  assert.equal(recovered.state!.sessions["claude\u0001sess-live"]?.r, 3);
  assert.equal(fs.existsSync(join(dir, PENDING_NAME)), false);
  const stateAfter = await sha256File(join(dir, "state.json"));
  const manifestAfter = await sha256File(join(dir, MANIFEST_NAME));
  await recovered.store.close();

  const replay = await recoverStore(dir, { action: "complete", fence });
  assert.equal(replay.meta.seq, 2, "recovery replay must not bump seq");
  assert.equal(await sha256File(join(dir, "state.json")), stateAfter, "recovery replay must be zero-delta");
  assert.equal(await sha256File(join(dir, MANIFEST_NAME)), manifestAfter);
  assert.equal(requestTotal(replay.state!.buckets), 6);
  await replay.store.close();

  for (let pass = 0; pass < 2; pass += 1) {
    const reopened = await openStateStore(dir, { kind: "local", fence });
    assert.equal(reopened.mode, "read-write");
    assert.equal(reopened.meta.seq, 2);
    assert.equal(requestTotal(reopened.state!.buckets), 6);
    assert.equal(requestTotal(reopened.state!.archive?.buckets ?? {}), 1);
    assert.equal(reopened.state!.sessions["claude\u0001sess-live"]?.r, 3);
    await reopened.store.close();
  }
}

async function testB1Rollback(sandbox: Sandbox): Promise<void> {
  const { dir, store, fence } = await adoptLocal(sandbox, "b1-rollback", syntheticGoldState());
  const next = cloneState(store.state!);
  addLocalIncrement(next);
  const prefs = { language: "zh", refreshMinutes: 30, coCreateDismissed: false, archiveRetentionDays: 1 };
  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(dir, "state.json")) throw errno("ENOSPC");
      },
    },
    async () => {
      await assert.rejects(() => store.commit({ state: next, prefs, op: "b1-rollback" }));
    },
  );
  await store.close();

  const rolled = await recoverStore(dir, { action: "rollback", fence });
  assert.equal(rolled.mode, "read-write");
  assert.equal(rolled.meta.seq, 1, "rollback must keep the previous manifest");
  assert.equal(requestTotal(rolled.state!.buckets), 5, "rollback must keep the previous usage");
  assert.equal(requestTotal(rolled.state!.archive?.buckets ?? {}), 1);
  assert.equal(fs.existsSync(join(dir, "prefs.json")), false, "rollback must remove a newly created config file");
  assert.equal(fs.existsSync(join(dir, PENDING_NAME)), false);
  assert.equal(tempFiles(dir).length, 0, "rollback must clean prepared temp files");
  await rolled.store.close();

  const reopened = await openStateStore(dir, { kind: "local", fence });
  assert.equal(reopened.mode, "read-write");
  assert.equal(reopened.meta.seq, 1);
  assert.equal(requestTotal(reopened.state!.buckets), 5);
  await reopened.store.close();
}

async function testB2(sandbox: Sandbox): Promise<void> {
  const { dir, store, fence } = await adoptLocal(sandbox, "b2", syntheticGoldState());
  const next = cloneState(store.state!);
  const host = next.hosts["lab-1"]!;
  delete next.hosts["lab-1"];
  next.hosts["lab-2"] = { ...host, target: "synthetic-host" };
  const hostsText = serializeHostsFile([
    { name: "lab-2", target: "synthetic-host", enabled: true, cacheDir: "/synthetic/cache" },
  ]);
  const manifestHash = await sha256File(join(dir, MANIFEST_NAME));

  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(dir, "state.json")) throw errno("ENOSPC");
      },
    },
    async () => {
      await assert.rejects(() => store.commit({ state: next, hostsText, op: "b2" }), "rename half-batch must fail");
    },
  );
  await store.close();

  const hostsOnDisk = await readJson<Array<{ name: string }>>(join(dir, "hosts.json"));
  assert.deepEqual(hostsOnDisk.map((item) => item.name), ["lab-2"], "config file was replaced before the crash point");
  const stateOnDisk = await readJson<ScanState>(join(dir, "state.json"));
  assert.deepEqual(Object.keys(stateOnDisk.hosts), ["lab-1"], "state file still holds the old host mapping");
  assert.equal(await sha256File(join(dir, MANIFEST_NAME)), manifestHash);

  const half = await openStateStore(dir, { kind: "local", fence });
  assert.equal(half.mode, "read-only", "rename half batch must reopen read-only");
  assert.equal(half.store.writable(), false);
  assert.equal(half.error?.code, "batch");
  await assert.rejects(() => half.store.saveState(next));
  await half.store.close();

  const recovered = await recoverStore(dir, { action: "complete", fence });
  assert.equal(recovered.mode, "read-write");
  assert.equal(recovered.meta.seq, 2);
  assert.deepEqual(Object.keys(recovered.state!.hosts), ["lab-2"], "recovered state must expose only one host mapping");
  assert.equal(requestTotal(recovered.state!.hosts["lab-2"]?.buckets ?? {}), 1, "renamed host projection must keep its usage");
  assert.equal(recovered.state!.hosts["lab-2"]?.sessions["codex\u0001sess-remote"]?.r, 1);
  assert.equal(requestTotal(recovered.state!.buckets), 5, "local usage must stay unchanged");
  assert.equal(requestTotal(recovered.state!.archive?.buckets ?? {}), 1);
  assert.equal(recovered.state!.archive?.files?.["/synthetic/archived.jsonl"]?.ledgerFrom0, true);
  const hostsAfter = await readJson<Array<{ name: string }>>(join(dir, "hosts.json"));
  assert.deepEqual(hostsAfter.map((item) => item.name), ["lab-2"], "recovered config must expose only one host mapping");
  await recovered.store.close();

  for (let pass = 0; pass < 2; pass += 1) {
    const reopened = await openStateStore(dir, { kind: "local", fence });
    assert.equal(reopened.mode, "read-write");
    assert.equal(reopened.meta.seq, 2);
    assert.deepEqual(Object.keys(reopened.state!.hosts), ["lab-2"]);
    assert.equal(requestTotal(reopened.state!.hosts["lab-2"]?.buckets ?? {}), 1);
    await reopened.store.close();
  }
}

async function testB3(sandbox: Sandbox): Promise<void> {
  const first = await adoptLocal(sandbox, "b3a", syntheticGoldState());
  const next = cloneState(first.store.state!);
  addLocalIncrement(next);
  const manifestHash = await sha256File(join(first.dir, MANIFEST_NAME));

  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(first.dir, MANIFEST_NAME)) throw errno("EIO");
      },
    },
    async () => {
      await assert.rejects(() => first.store.commit({ state: next, op: "b3a" }), "manifest publish failure must reject");
    },
  );
  assert.equal(requestTotal((await readJson<ScanState>(join(first.dir, "state.json"))).buckets), 6, "state file was replaced before manifest publish");
  assert.equal(await sha256File(join(first.dir, MANIFEST_NAME)), manifestHash, "manifest must remain at the previous batch");
  assert.equal(fs.existsSync(join(first.dir, PENDING_NAME)), true);
  await first.store.close();

  const pendingStore = await openStateStore(first.dir, { kind: "local", fence: first.fence });
  assert.equal(pendingStore.mode, "read-only", "state replaced before manifest must stay read-only pending verification");
  assert.equal(pendingStore.error?.code, "pending");
  assert.equal(pendingStore.store.writable(), false);
  assert.equal(requestTotal(pendingStore.state!.buckets), 6);
  await assert.rejects(() => pendingStore.store.saveState(next));
  await pendingStore.store.close();

  const completed = await recoverStore(first.dir, { action: "complete", fence: first.fence });
  assert.equal(completed.mode, "read-write");
  assert.equal(completed.meta.seq, 2);
  assert.equal(requestTotal(completed.state!.buckets), 6);
  assert.equal(requestTotal(completed.state!.archive?.buckets ?? {}), 1);
  assert.equal(completed.state!.sessions["claude\u0001sess-live"]?.r, 3);
  assert.equal(fs.existsSync(join(first.dir, PENDING_NAME)), false);
  const stateHash = await sha256File(join(first.dir, "state.json"));
  const manifestAfter = await sha256File(join(first.dir, MANIFEST_NAME));
  await completed.store.close();

  const confirmAgain = await recoverStore(first.dir, { action: "complete", fence: first.fence });
  assert.equal(confirmAgain.meta.seq, 2, "manifest confirmation must happen only once");
  assert.equal(await sha256File(join(first.dir, "state.json")), stateHash);
  assert.equal(await sha256File(join(first.dir, MANIFEST_NAME)), manifestAfter);
  assert.equal(requestTotal(confirmAgain.state!.buckets), 6);
  await confirmAgain.store.close();

  const second = await adoptLocal(sandbox, "b3b", syntheticGoldState());
  const secondNext = cloneState(second.store.state!);
  addLocalIncrement(secondNext);
  await withFsHooks(
    {
      unlinkSync(first) {
        if (basename(first) === PENDING_NAME) throw errno("EPERM");
      },
    },
    async () => {
      await second.store.commit({ state: secondNext, op: "b3b" });
    },
  );
  assert.equal(fs.existsSync(join(second.dir, PENDING_NAME)), true, "pending marker must remain for the confirmed batch");
  const stateAfterCommit = await sha256File(join(second.dir, "state.json"));
  const manifestAfterCommit = await sha256File(join(second.dir, MANIFEST_NAME));
  assert.equal(requestTotal((await readJson<ScanState>(join(second.dir, "state.json"))).buckets), 6);
  await second.store.close();

  const inspected = inspectStore(second.dir, "local");
  assert.equal(inspected.pending, true);
  assert.equal(inspected.verified, false);

  const readOnlyReopen = await openStateStore(second.dir, { kind: "local", fence: second.fence, readOnly: true });
  assert.equal(readOnlyReopen.mode, "read-only");
  assert.equal(readOnlyReopen.error?.code, "pending");
  assert.equal(fs.existsSync(join(second.dir, PENDING_NAME)), true, "read-only verification must not clear the pending marker");
  await readOnlyReopen.store.close();

  const confirmed = await openStateStore(second.dir, { kind: "local", fence: second.fence });
  assert.equal(confirmed.mode, "read-write");
  assert.equal(confirmed.meta.seq, 2);
  assert.equal(requestTotal(confirmed.state!.buckets), 6);
  assert.equal(fs.existsSync(join(second.dir, PENDING_NAME)), false, "reopening must clear the pending marker exactly once");
  assert.equal(await sha256File(join(second.dir, "state.json")), stateAfterCommit, "confirmation must not rewrite state");
  assert.equal(await sha256File(join(second.dir, MANIFEST_NAME)), manifestAfterCommit, "confirmation must not rewrite manifest");
  await confirmed.store.close();

  for (let pass = 0; pass < 2; pass += 1) {
    const reopened = await openStateStore(second.dir, { kind: "local", fence: second.fence });
    assert.equal(reopened.mode, "read-write");
    assert.equal(reopened.meta.seq, 2);
    assert.equal(requestTotal(reopened.state!.buckets), 6);
    await reopened.store.close();
  }
}

async function testB4(sandbox: Sandbox): Promise<void> {
  const foreign = await adoptLocal(sandbox, "b4-foreign", syntheticGoldState());
  const foreignNext = cloneState(foreign.store.state!);
  addLocalIncrement(foreignNext);
  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(foreign.dir, "prefs.json")) throw errno("ENOSPC");
      },
    },
    async () => {
      await assert.rejects(() => foreign.store.commit({ state: foreignNext, prefs: { language: "zh", refreshMinutes: 30 }, op: "b4-foreign" }));
    },
  );
  await foreign.store.close();
  const foreignPrefs = Buffer.from(JSON.stringify({ language: "en", refreshMinutes: 5, coCreateDismissed: false }), "utf8");
  await writeFile(join(foreign.dir, "prefs.json"), foreignPrefs, { mode: 0o600 });
  const foreignStateHash = await sha256File(join(foreign.dir, "state.json"));
  const foreignManifestHash = await sha256File(join(foreign.dir, MANIFEST_NAME));
  let foreignError: unknown = null;
  try {
    const recovered = await recoverStore(foreign.dir, { action: "complete", fence: foreign.fence });
    await recovered.store.close();
  } catch (error) {
    foreignError = error;
  }
  assert.ok(foreignError instanceof StorageError, "recovery must reject a foreign config of another batch");
  assert.equal((await readFile(join(foreign.dir, "prefs.json"))).equals(foreignPrefs), true, "foreign config must not be overwritten");
  assert.equal(await sha256File(join(foreign.dir, "state.json")), foreignStateHash);
  assert.equal(await sha256File(join(foreign.dir, MANIFEST_NAME)), foreignManifestHash);

  const lost = await adoptLocal(sandbox, "b4-lost", syntheticGoldState());
  const lostNext = cloneState(lost.store.state!);
  addLocalIncrement(lostNext);
  fs.rmSync(lost.guardPath, { force: true });
  await expectStorageError(() => lost.store.saveState(lostNext), ["fence"], "commit after losing the guard must be rejected");
  assert.equal(requestTotal((await readJson<ScanState>(join(lost.dir, "state.json"))).buckets), 5, "lost fence must not change committed state");
  assert.equal(lost.store.writable(), false);
  const noFence = await openStateStore(lost.dir, { kind: "local", fence: lost.fence });
  assert.equal(noFence.mode, "read-only", "missing guard must reopen read-only");
  assert.equal(noFence.error?.code, "fence");
  assert.equal(noFence.store.writable(), false);
  await assert.rejects(() => noFence.store.saveState(lostNext));
  await noFence.store.close();
  await expectStorageError(async () => acquireWriteFence(lost.dir, lost.guardPath), ["fence"], "missing guard file must not yield a fence");
  const insideGuard = join(lost.dir, "inside-guard.json");
  await writeFile(
    insideGuard,
    JSON.stringify({ v: 1, target: fs.realpathSync(lost.dir), token: "0123456789abcdef0123456789abcdef", acquiredAt: 1 }),
    { mode: 0o600 },
  );
  await expectStorageError(async () => acquireWriteFence(lost.dir, insideGuard), ["fence"], "guard inside the target must be rejected");
  await lost.store.close();

  const broken = await adoptLocal(sandbox, "b4-broken", syntheticGoldState());
  await broken.store.commit({ prefs: { language: "en", refreshMinutes: 30 }, op: "b4-prep" });
  const brokenNext = cloneState(broken.store.state!);
  addLocalIncrement(brokenNext);
  const brokenStateHash = await sha256File(join(broken.dir, "state.json"));
  const brokenManifestHash = await sha256File(join(broken.dir, MANIFEST_NAME));
  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(broken.dir, "state.json")) throw errno("ENOSPC");
      },
    },
    async () => {
      await assert.rejects(() => broken.store.commit({ state: brokenNext, prefs: { language: "zh", refreshMinutes: 10 }, op: "b4-broken" }));
    },
  );
  await broken.store.close();
  for (const name of tempFiles(broken.dir)) fs.rmSync(join(broken.dir, name), { force: true });
  await expectStorageError(() => recoverStore(broken.dir, { action: "complete", fence: broken.fence }), ["recovery"], "broken prepared temp must reject completion");
  await expectStorageError(() => recoverStore(broken.dir, { action: "rollback", fence: broken.fence }), ["recovery"], "broken rollback temp must reject rollback");
  assert.equal(await sha256File(join(broken.dir, "state.json")), brokenStateHash);
  assert.equal(await sha256File(join(broken.dir, MANIFEST_NAME)), brokenManifestHash);

  const backup = await adoptLocal(sandbox, "b4-backup", syntheticGoldState());
  const backupNext = cloneState(backup.store.state!);
  addLocalIncrement(backupNext);
  await backup.store.commit({ state: backupNext, op: "b4-backup", backup: true });
  await backup.store.close();
  const backupRoot = join(backup.dir, BACKUP_DIR_NAME);
  const backupEntries = await readdir(backupRoot);
  assert.equal(backupEntries.length >= 1, true);
  let oldBackup: Buffer | null = null;
  for (const entry of backupEntries) {
    const bytes = await readFile(join(backupRoot, entry, "state.json"));
    const parsed = JSON.parse(bytes.toString("utf8")) as ScanState;
    if (requestTotal(parsed.buckets) === 5) oldBackup = bytes;
  }
  assert.ok(oldBackup, "older backup of the pre-increment state must exist");

  const intact = await recoverStore(backup.dir, { action: "complete", fence: backup.fence });
  assert.equal(requestTotal(intact.state!.buckets), 6, "opening a newer commit must not auto-restore an older backup");
  assert.equal(intact.meta.seq, 2);
  await intact.store.close();

  const restoredCopy = join(sandbox.root, "b4-restore-copy");
  await copyDir(backup.dir, restoredCopy);
  await writeFile(join(restoredCopy, "state.json"), oldBackup, { mode: 0o600 });
  const copyGuard = await createGuard(sandbox, restoredCopy, "b4-restore-copy");
  const copyOpened = await openStateStore(restoredCopy, { kind: "local", fence: copyGuard.fence });
  assert.notEqual(copyOpened.mode, "read-write", "restoring an older backup over a newer batch must not be writable");
  assert.equal(copyOpened.store.writable(), false);
  assert.equal(copyOpened.error?.code, "batch");
  const copyBytes = await readFile(join(restoredCopy, "state.json"));
  await assert.rejects(() => copyOpened.store.saveState(cloneState(backupNext)), "older backup restore copy must reject writes");
  assert.equal((await readFile(join(restoredCopy, "state.json"))).equals(copyBytes), true, "older backup restore copy must not be silently rewritten");
  await copyOpened.store.close();
}

async function remoteFlow(sandbox: Sandbox, mode: "custom" | "default"): Promise<void> {
  const label = `r1-${mode}`;
  const localDir = join(sandbox.root, `${label}-local`);
  const localOpened = await openStateStore(localDir);
  assert.equal(localOpened.mode, "read-write");
  const local = localOpened.store;
  await local.saveState(syntheticGoldState(), "seed-local");
  const realLocalDir = fs.realpathSync(localDir);
  const localStatePath = join(realLocalDir, "state.json");
  const localStateHash = await sha256File(localStatePath);

  const remoteDir = mode === "custom" ? join(sandbox.root, `${label}-remote-custom`) : sandbox.remoteDefaultCache;
  const remote = await adoptRemote(sandbox, label, remoteDir, syntheticRemoteState());
  await remote.store.close();
  const identity = identityFor("synthetic-host", mode === "custom" ? fs.realpathSync(remoteDir) : null);

  await seedRemoteBinding(local, identity, fs.realpathSync(remoteDir), "lab-1", "op-seed");
  const remoteReopened = await openStateStore(fs.realpathSync(remoteDir), { kind: "remote", fence: remote.fence });
  const remoteNext = cloneState(remoteReopened.state!);
  addRemoteIncrement(remoteNext);
  await remoteReopened.store.saveState(remoteNext, "op-r1");
  await remoteReopened.store.close();
  assert.equal(requestTotal((await readJson<ScanState>(join(remoteDir, "state.json"))).buckets), 2);

  const began = await local.beginRemote(identity, "op-r1", "lab-1");
  assert.equal(began.state, "unknown");
  assert.equal(began.pending?.baseSeq, 1);
  assert.equal(await sha256File(localStatePath), localStateHash, "beginning a remote op must not touch local state");

  const disconnected = await local.completeRemote(identity, { ok: false, op: "op-r1", errorCode: "write" });
  assert.equal(disconnected.outcome, "unknown", "disconnect must stay unknown");
  assert.equal(disconnected.entry.state, "unknown");
  assert.ok(disconnected.entry.pending);
  const truncated = await local.completeRemote(identity, { ok: true, op: "op-r1", commit: null });
  assert.equal(truncated.outcome, "unknown", "truncated receipt must stay unknown");
  const wrongOp = await local.completeRemote(identity, {
    ok: true,
    op: "other-op",
    commit: { generation: "x", seq: 2, batchId: "x", op: "other-op", stateBytes: 1, stateSha256: "x", targetId: "x" },
  });
  assert.equal(wrongOp.outcome, "unknown", "mismatched op receipt must stay unknown");
  assert.equal(await sha256File(localStatePath), localStateHash);
  await local.close();

  const localReopened = await openStateStore(localDir);
  assert.equal(localReopened.mode, "read-write");
  const persisted = await localReopened.store.remoteState(identity);
  assert.equal(persisted?.state, "unknown", "unknown state must survive a local restart");
  assert.ok(persisted?.pending, "pending marker must survive a local restart");
  await expectStorageError(
    () => localReopened.store.beginRemote(identity, "op-second", "lab-1"),
    ["remote"],
    "a second remote write must be rejected while the target is unknown",
  );
  assert.equal(await sha256File(localStatePath), localStateHash);

  const beforeVerify = await snapshotDir(remoteDir);
  const info = remoteVerify(remoteDir);
  assert.equal(info.verified, true);
  assert.equal(info.pending, false);
  assert.equal(info.seq, 2);
  assert.equal(info.hasState, true);
  const afterVerify = await snapshotDir(remoteDir);
  assert.deepEqual(afterVerify, beforeVerify, "reconnect verification must not write to the remote directory");
  assert.equal(Object.keys(afterVerify).includes(LOCK_NAME), false, "verification must not create a lock");

  const settled = await localReopened.store.settleRemote(identity, info);
  assert.equal(settled.outcome, "has-new", "verified remote increment must take the has-new branch");
  assert.equal(settled.entry.lastSeq, 2);
  assert.equal(settled.entry.pending, null);
  assert.equal(settled.entry.state, "idle");
  assert.equal(await sha256File(localStatePath), localStateHash, "remote ledger settlement must not overwrite local projections");
  const oldHost = await readJson<ScanState>(localStatePath);
  assert.equal(requestTotal(oldHost.hosts["lab-1"]?.buckets ?? {}), 1, "old projection must stay untouched until a new one is committed");
  await localReopened.store.close();
}

async function testR1(sandbox: Sandbox): Promise<void> {
  await remoteFlow(sandbox, "custom");
  await remoteFlow(sandbox, "default");
}

async function testR2(sandbox: Sandbox): Promise<void> {
  const local = await committedLocal(sandbox, "r2-local", syntheticGoldState());
  const remoteA = await adoptRemote(sandbox, "r2-a", join(sandbox.root, "r2-remote-a"), syntheticRemoteState());
  await remoteA.store.close();
  const identityA = identityFor("synthetic-host", fs.realpathSync(remoteA.dir));
  await seedRemoteBinding(local.store, identityA, remoteA.dir, "lab-1", "op-seed");

  const checkpointStore = await openStateStore(remoteA.dir, { kind: "remote", fence: remoteA.fence });
  const checkpointState = cloneState(checkpointStore.state!);
  addRemoteIncrement(checkpointState);
  await checkpointStore.store.saveState(checkpointState, "checkpoint");
  await checkpointStore.store.close();
  await local.store.beginRemote(identityA, "op-r2a", "lab-1");
  const checkpointInfo = remoteVerify(remoteA.dir);
  assert.equal(checkpointInfo.verified, true);
  assert.equal(checkpointInfo.seq, 2);
  const checkpointSettled = await local.store.settleRemote(identityA, checkpointInfo);
  assert.equal(checkpointSettled.outcome, "has-new", "a verified checkpoint-only commit counts as new");
  assert.equal(checkpointSettled.entry.lastSeq, 2);

  const remoteB = await adoptRemote(sandbox, "r2-b", join(sandbox.root, "r2-remote-b"), syntheticRemoteState());
  await remoteB.store.close();
  const identityB = identityFor("synthetic-host", fs.realpathSync(remoteB.dir));
  await seedRemoteBinding(local.store, identityB, remoteB.dir, "lab-1", "op-seed");
  await local.store.beginRemote(identityB, "op-r2b", "lab-1");
  const halfRemote = await openStateStore(remoteB.dir, { kind: "remote", fence: remoteB.fence });
  const halfNext = cloneState(halfRemote.state!);
  addRemoteIncrement(halfNext);
  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(remoteB.dir, MANIFEST_NAME)) throw errno("EIO");
      },
    },
    async () => {
      await assert.rejects(() => halfRemote.store.saveState(halfNext, "op-r2b"));
    },
  );
  await halfRemote.store.close();
  const halfInfo = remoteVerify(remoteB.dir);
  assert.equal(halfInfo.verified, false, "state replaced without manifest must not verify");
  assert.equal(halfInfo.pending, true);
  const halfSettled = await local.store.settleRemote(identityB, halfInfo);
  assert.equal(halfSettled.outcome, "unknown", "half remote batch must stay unknown");
  assert.equal(halfSettled.entry.state, "unknown");
  await expectStorageError(
    () => local.store.beginRemote(identityB, "op-r2b-again", "lab-1"),
    ["remote"],
    "unknown remote target must reject a new request",
  );

  await local.store.close();
}

async function testR2LatePacket(sandbox: Sandbox): Promise<void> {
  const local = await committedLocal(sandbox, "r2-late-local", syntheticGoldState());
  const remote = await adoptRemote(sandbox, "r2-late-remote", join(sandbox.root, "r2-late-remote"), syntheticRemoteState());
  await remote.store.close();
  const identity = identityFor("synthetic-host", remote.dir);
  const seedInfo = await seedRemoteBinding(local.store, identity, remote.dir, "lab-1", "op-seed");
  const remoteStore = await openStateStore(remote.dir, { kind: "remote", fence: remote.fence });
  const remoteNext = cloneState(remoteStore.state!);
  addRemoteIncrement(remoteNext);
  await remoteStore.store.saveState(remoteNext, "op-late");
  await remoteStore.store.close();
  const lateInfo = remoteVerify(remote.dir);
  assert.equal(lateInfo.verified, true);
  assert.notEqual(lateInfo.stateSha256, seedInfo.stateSha256);
  const localStateHash = await sha256File(join(local.dir, "state.json"));
  await local.store.beginRemote(identity, "op-late", "lab-1");
  const failed = await local.store.completeRemote(identity, { ok: false, op: "op-late", errorCode: "write" });
  assert.equal(failed.outcome, "unknown");
  const late = await local.store.completeRemote(identity, {
    ok: true,
    op: "op-late",
    commit: {
      generation: lateInfo.generation!,
      seq: lateInfo.seq,
      batchId: "late-batch",
      op: "op-late",
      stateBytes: lateInfo.stateBytes,
      stateSha256: lateInfo.stateSha256!,
      targetId: lateInfo.targetId,
    },
  });
  assert.equal(late.outcome, "unknown", "a late success packet must not unfreeze unknown state");
  assert.equal(late.entry.state, "unknown");
  assert.equal(await sha256File(join(local.dir, "state.json")), localStateHash);
  await local.store.close();
}

async function testR3(sandbox: Sandbox): Promise<void> {
  const local = await committedLocal(sandbox, "r3-local", syntheticGoldState());
  const localStatePath = join(local.dir, "state.json");
  const localHash = await sha256File(localStatePath);
  const remoteA = await adoptRemote(sandbox, "r3-a", join(sandbox.root, "r3-remote-a"), syntheticRemoteState());
  await remoteA.store.close();
  const identityA = identityFor("synthetic-host", remoteA.dir);
  const seedInfo = await seedRemoteBinding(local.store, identityA, remoteA.dir, "lab-1", "op-seed");

  await local.store.beginRemote(identityA, "op-no-write", "lab-1");
  const before = await snapshotDir(remoteA.dir);
  const noWriteInfo = remoteVerify(remoteA.dir);
  assert.equal(noWriteInfo.verified, true);
  assert.equal(noWriteInfo.seq, seedInfo.seq);
  assert.equal(noWriteInfo.stateSha256, seedInfo.stateSha256);
  assert.deepEqual(await snapshotDir(remoteA.dir), before, "no-write verification must not modify remote files");
  const noWrite = await local.store.settleRemote(identityA, noWriteInfo);
  assert.equal(noWrite.outcome, "no-new", "verified unchanged target may take the no-new branch");
  assert.equal(noWrite.entry.state, "idle");
  assert.equal(await sha256File(localStatePath), localHash);

  await local.store.beginRemote(identityA, "op-offline", "lab-1");
  await local.store.close();
  const reopened = await openStateStore(local.dir);
  const offlineInfo: RemoteVerifyInfo = {
    ...noWriteInfo,
    verified: false,
    hasState: false,
    errorCode: "read",
  };
  const offline = await reopened.store.settleRemote(identityA, offlineInfo);
  assert.equal(offline.outcome, "unknown", "offline verification must stay unknown");
  assert.equal(offline.entry.state, "unknown");
  const project = await readJson<ScanState>(localStatePath);
  assert.equal(requestTotal(project.hosts["lab-1"]?.buckets ?? {}), 1, "old projection must stay intact while unknown");
  assert.equal(await sha256File(localStatePath), localHash);

  await reopened.store.beginRemote(identityFor("synthetic-host-2", remoteA.dir), "op-no-binding", "lab-2");
  const noBinding = await reopened.store.settleRemote(identityFor("synthetic-host-2", remoteA.dir), noWriteInfo);
  assert.equal(noBinding.outcome, "unknown", "a fresh ledger entry without target binding cannot take no-new");
  assert.equal(noBinding.entry.state, "unknown");

  const remoteB = await adoptRemote(sandbox, "r3-b", join(sandbox.root, "r3-remote-b"), syntheticRemoteState());
  await remoteB.store.close();
  const infoB = remoteVerify(remoteB.dir);
  assert.notEqual(infoB.targetId, remoteTargetIdOf(remoteA.dir));
  const wrongTarget = await reopened.store.settleRemote(identityA, infoB);
  assert.equal(wrongTarget.outcome, "unknown", "verification from another target must stay unknown");
  assert.equal(wrongTarget.entry.state, "unknown");

  const retargeted = identityFor("synthetic-other-host", remoteA.dir);
  await reopened.store.beginRemote(retargeted, "op-retarget", "other");
  const retargetSettled = await reopened.store.settleRemote(retargeted, noWriteInfo);
  assert.equal(retargetSettled.outcome, "unknown", "a new host identity must not inherit old verification");
  assert.equal(retargetSettled.entry.state, "unknown");

  const aliasParent = join(sandbox.root, "r3-alias-parent");
  fs.symlinkSync(dirname(remoteA.dir), aliasParent);
  const aliasDir = join(aliasParent, basename(remoteA.dir));
  assert.equal(
    inspectStore(aliasDir, "remote").targetId,
    inspectStore(remoteA.dir, "remote").targetId,
    "directory aliases must resolve to the same target id",
  );
  const aliasTarget = verifyInfoFromInspection(inspectStore(aliasDir, "remote"));
  assert.equal(aliasTarget.targetId, remoteTargetIdOf(remoteA.dir));

  const identityC = identityFor("synthetic-host", fs.realpathSync(remoteB.dir));
  await seedRemoteBinding(reopened.store, identityC, remoteB.dir, "lab-1", "op-seed-c");
  const sameStateStore = await openStateStore(remoteB.dir, { kind: "remote", fence: remoteB.fence });
  await sameStateStore.store.saveState(cloneState(sameStateStore.state!), "checkpoint-same-state");
  await sameStateStore.store.close();
  const seqInfo = remoteVerify(remoteB.dir);
  assert.equal(seqInfo.seq, 2);
  assert.equal(seqInfo.stateSha256, infoB.stateSha256, "same-state commit keeps the same state digest");
  await reopened.store.beginRemote(identityC, "op-same-sha", "lab-1");
  const sameShaSettled = await reopened.store.settleRemote(identityC, seqInfo);
  assert.equal(sameShaSettled.outcome, "has-new", "a newer sequence must take has-new even when totals and digest match");
  await reopened.store.close();
}

async function testRemoteLockVerify(sandbox: Sandbox): Promise<void> {
  const local = await committedLocal(sandbox, "lock-local", syntheticGoldState());
  const remote = await adoptRemote(sandbox, "lock-remote", join(sandbox.root, "lock-remote"), syntheticRemoteState());
  await remote.store.close();
  const identity = identityFor("synthetic-host", remote.dir);
  await seedRemoteBinding(local.store, identity, remote.dir, "lab-1", "op-seed");
  await local.store.beginRemote(identity, "op-lock", "lab-1");

  const holder = await openStateStore(remote.dir, { kind: "remote", fence: remote.fence });
  assert.equal(holder.mode, "read-write");
  const info = remoteVerify(remote.dir);
  const settled = await local.store.settleRemote(identity, info);
  assert.equal(settled.outcome, "unknown", "remote writer lock must keep verification unknown");
  assert.equal(settled.entry.state, "unknown");
  await holder.store.close();
  await local.store.close();
}

async function testLockContentionReadOnly(sandbox: Sandbox): Promise<void> {
  const first = await openFresh(sandbox, "lock-contention");
  await first.store.saveState(syntheticGoldState(), "seed");
  const manifestExists = fs.existsSync(join(first.dir, MANIFEST_NAME));
  assert.equal(manifestExists, true, "fresh store must have a manifest before contention check");

  const second = await openStateStore(first.dir);
  assert.equal(second.mode, "read-only", "second writer on a manifest-backed fresh store must be read-only");
  assert.equal(second.error?.code, "locked");
  assert.equal(second.store.writable(), false);
  await expectStorageError(
    () => second.store.saveState(syntheticGoldState()),
    ["locked", "unavailable", "batch"],
    "second writer must not commit",
  );
  await second.store.close();

  const next = cloneState(first.store.state!);
  addLocalIncrement(next);
  await first.store.saveState(next, "first-writer");
  assert.equal(requestTotal(first.store.state!.buckets), 6, "first writer must keep writing normally");
  await first.store.close();

  const reopened = await openStateStore(first.dir);
  assert.equal(reopened.mode, "read-write");
  assert.equal(reopened.meta.seq, 2);
  assert.equal(requestTotal(reopened.state!.buckets), 6);
  await reopened.store.close();
}

async function testLostLockCommit(sandbox: Sandbox): Promise<void> {
  const { dir, store } = await committedLocal(sandbox, "lost-lock", syntheticGoldState());
  const stateHash = await sha256File(join(dir, "state.json"));
  const manifestHash = await sha256File(join(dir, MANIFEST_NAME));
  const lockPath = join(dir, LOCK_NAME);
  fs.rmSync(lockPath, { force: true });
  await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: "replacement-token-0123456789", startedAt: 1 }), { mode: 0o600 });

  const next = cloneState(store.state!);
  addLocalIncrement(next);
  await expectStorageError(
    () => store.saveState(next, "lost-lock"),
    ["locked", "fence", "unavailable", "batch", "write"],
    "a writer that lost its lock must reject the commit",
  );
  assert.equal(await sha256File(join(dir, "state.json")), stateHash, "lost lock must not change committed state");
  assert.equal(await sha256File(join(dir, MANIFEST_NAME)), manifestHash, "lost lock must not change manifest");
  await store.close();
  assert.equal(fs.existsSync(lockPath), true, "closing the loser must not remove another writer's lock");
}

async function testCorruptLedgerNoEmpty(sandbox: Sandbox): Promise<void> {
  const local = await committedLocal(sandbox, "corrupt-ledger", syntheticGoldState());
  const identity = identityFor("synthetic-host", null);
  await local.store.beginRemote(identity, "op-pending", "lab-1");
  await local.store.close();
  const ledgerPath = join(local.dir, REMOTE_NAME);
  const corrupt = Buffer.from('{"v":1,"entries":', "utf8");
  await writeFile(ledgerPath, corrupt, { mode: 0o600 });

  const reopened = await openStateStore(local.dir);
  assert.equal(reopened.mode, "read-write");
  let ledgerError: unknown = null;
  let entry: { state?: string } | null = null;
  try {
    entry = await reopened.store.remoteState(identity);
  } catch (error) {
    ledgerError = error;
  }
  assert.ok(
    ledgerError instanceof StorageError || (entry !== null && entry.state === "unknown"),
    "corrupt ledger must not read back as empty/idle",
  );

  let beginError: unknown = null;
  try {
    await reopened.store.beginRemote(identity, "op-after-corrupt", "lab-1");
  } catch (error) {
    beginError = error;
  }
  assert.ok(beginError instanceof StorageError, "corrupt ledger must reject new remote operations");
  assert.equal((await readFile(ledgerPath)).equals(corrupt), true, "corrupt ledger bytes must not be silently overwritten");
  await reopened.store.close();
}

async function testLateSuccessAfterRestart(sandbox: Sandbox): Promise<void> {
  const local = await committedLocal(sandbox, "late-restart", syntheticGoldState());
  const remote = await adoptRemote(sandbox, "late-restart-remote", join(sandbox.root, "late-restart-remote"), syntheticRemoteState());
  await remote.store.close();
  const identity = identityFor("synthetic-host", remote.dir);
  await seedRemoteBinding(local.store, identity, remote.dir, "lab-1", "op-seed");
  const remoteStore = await openStateStore(remote.dir, { kind: "remote", fence: remote.fence });
  const remoteNext = cloneState(remoteStore.state!);
  addRemoteIncrement(remoteNext);
  await remoteStore.store.saveState(remoteNext, "op-late");
  await remoteStore.store.close();
  const info = remoteVerify(remote.dir);
  await local.store.beginRemote(identity, "op-late", "lab-1");
  const failed = await local.store.completeRemote(identity, { ok: false, op: "op-late", errorCode: "write" });
  assert.equal(failed.outcome, "unknown");
  const localStateHash = await sha256File(join(local.dir, "state.json"));
  await local.store.close();

  const reopened = await openStateStore(local.dir);
  const late = await reopened.store.completeRemote(identity, {
    ok: true,
    op: "op-late",
    commit: {
      generation: info.generation!,
      seq: info.seq,
      batchId: "late-batch",
      op: "op-late",
      stateBytes: info.stateBytes,
      stateSha256: info.stateSha256!,
      targetId: info.targetId,
    },
  });
  assert.equal(late.outcome, "unknown", "late success after restart must not unfreeze unknown state");
  assert.equal(late.entry.state, "unknown");
  assert.equal(await sha256File(join(local.dir, "state.json")), localStateHash);
  await reopened.store.close();
}

async function testStalePendingNoOverwrite(sandbox: Sandbox): Promise<void> {
  const main = await openFresh(sandbox, "stale-pending-main");
  const stateA = syntheticGoldState();
  await main.store.saveState(stateA, "seed");
  await main.store.close();

  const staleDir = join(sandbox.root, "stale-pending-source");
  await copyDir(main.dir, staleDir);
  const stale = await openStateStore(staleDir);
  assert.equal(stale.mode, "read-write");
  const stateB = cloneState(stateA);
  addLocalIncrement(stateB);
  await withFsHooks(
    {
      renameSync(_from, to) {
        if (to === join(staleDir, "state.json")) throw errno("ENOSPC");
      },
    },
    async () => {
      await assert.rejects(() => stale.store.saveState(stateB, "stale-b"));
    },
  );
  await stale.store.close();

  const mainStore = await openStateStore(main.dir);
  const stateC = cloneState(stateA);
  addLocalIncrement(stateC);
  addLocalIncrement(stateC);
  await mainStore.store.saveState(stateC, "newer-c");
  await mainStore.store.close();
  const stateCHash = await sha256File(join(main.dir, "state.json"));
  const manifestCHash = await sha256File(join(main.dir, MANIFEST_NAME));
  for (const name of [PENDING_NAME, ...tempFiles(staleDir)]) {
    fs.cpSync(join(staleDir, name), join(main.dir, name));
  }
  const pendingBefore = await readJson<{ seq?: number; parentSeq?: number }>(join(main.dir, PENDING_NAME));
  assert.equal(pendingBefore.seq, 2);
  assert.equal(pendingBefore.parentSeq, 1);
  const guard = await createGuard(sandbox, main.dir, "stale-pending-main");

  const opened = await openStateStore(main.dir, { kind: "local", fence: guard.fence });
  assert.equal(opened.mode, "read-only", "stale pending against a newer manifest must open read-only");
  assert.equal(opened.store.writable(), false);
  await opened.store.close();

  let recoveryError: unknown = null;
  try {
    const recovered = await recoverStore(main.dir, { action: "complete", fence: guard.fence });
    await recovered.store.close();
  } catch (error) {
    recoveryError = error;
  }
  assert.ok(recoveryError instanceof StorageError, "stale pending recovery must be rejected against a newer committed batch");
  assert.equal(await sha256File(join(main.dir, "state.json")), stateCHash, "stale pending must not overwrite the newer state");
  assert.equal(await sha256File(join(main.dir, MANIFEST_NAME)), manifestCHash, "stale pending must not overwrite the newer manifest");
}

async function testEntryFailuresAndDrain(sandbox: Sandbox): Promise<void> {
  const versionDir = join(sandbox.root, "entry-version");
  await writeLegacyState(versionDir, syntheticGoldState());
  const valid = await readJson<Record<string, unknown>>(join(versionDir, "state.json"));
  const badVersion = Buffer.from(JSON.stringify({ ...valid, version: 14 }), "utf8");
  await writeFile(join(versionDir, "state.json"), badVersion, { mode: 0o600 });
  const versionOpened = await openStateStore(versionDir);
  assert.equal(versionOpened.mode, "unavailable");
  assert.equal(versionOpened.error?.code, "version");
  assert.equal(versionOpened.store.writable(), false);
  await expectStorageError(() => versionOpened.store.saveState(syntheticGoldState()), ["version", "unavailable"], "v14 must reject writes");
  assert.equal((await readFile(join(versionDir, "state.json"))).equals(badVersion), true, "v14 bytes must stay untouched");
  await versionOpened.store.close();

  const corruptDir = join(sandbox.root, "entry-corrupt");
  await writeLegacyState(corruptDir, syntheticGoldState());
  const corrupt = Buffer.from('{"version":13,"buckets":{"a":', "utf8");
  await writeFile(join(corruptDir, "state.json"), corrupt, { mode: 0o600 });
  const corruptOpened = await openStateStore(corruptDir);
  assert.equal(corruptOpened.mode, "unavailable");
  assert.equal(corruptOpened.error?.code, "corrupt");
  assert.equal(corruptOpened.store.writable(), false);
  await expectStorageError(() => corruptOpened.store.saveState(syntheticGoldState()), ["corrupt", "unavailable"], "truncated state must reject writes");
  assert.equal((await readFile(join(corruptDir, "state.json"))).equals(corrupt), true);
  await corruptOpened.store.close();

  const readDir = await adoptLocal(sandbox, "entry-read-fail", syntheticGoldState());
  await readDir.store.close();
  let readOpened: OpenStoreResult | null = null;
  let readThrown: unknown = null;
  await withFsHooks(
    {
      openSync(first) {
        if (first === join(readDir.dir, "state.json")) throw errno("EACCES");
      },
    },
    async () => {
      try {
        readOpened = await openStateStore(readDir.dir, { kind: "local", fence: readDir.fence });
      } catch (error) {
        readThrown = error;
      }
    },
  );
  if (readThrown !== null) {
    assert.ok(
      readThrown instanceof StorageError && readThrown.code === "read",
      `unreadable state must surface as StorageError(read), got ${readThrown instanceof StorageError ? readThrown.code : "non-StorageError"}`,
    );
  } else {
    assert.equal(readOpened!.mode, "unavailable");
    assert.equal(readOpened!.error?.code, "read");
    assert.equal(readOpened!.store.writable(), false);
    await expectStorageError(() => readOpened!.store.saveState(syntheticGoldState()), ["read", "unavailable"], "unreadable state must reject writes");
    await readOpened!.store.close();
  }

  const writeDir = await adoptLocal(sandbox, "entry-write-fail", syntheticGoldState());
  const writeHash = await sha256File(join(writeDir.dir, "state.json"));
  const writeNext = cloneState(writeDir.store.state!);
  addLocalIncrement(writeNext);
  await withFsHooks(
    {
      openSync(first) {
        if (basename(first).startsWith(".commit-")) throw errno("EACCES");
      },
    },
    async () => {
      await expectStorageError(
        () => writeDir.store.saveState(writeNext, "write-fail"),
        ["write", "permission"],
        "write failure before pending must reject",
      );
    },
  );
  assert.equal(writeDir.store.writable(), false, "write failure must freeze later commits");
  await assert.rejects(() => writeDir.store.saveState(writeNext));
  assert.equal(await sha256File(join(writeDir.dir, "state.json")), writeHash, "write failure before replace must keep original bytes");
  assert.equal(fs.existsSync(join(writeDir.dir, PENDING_NAME)), false, "pre-pending write failure must not leave a pending record");
  await writeDir.store.close();

  const drainDir = await openFresh(sandbox, "entry-drain");
  const base = syntheticGoldState();
  await drainDir.store.saveState(base, "seed");
  const second = cloneState(base);
  addLocalIncrement(second);
  const third = cloneState(second);
  addLocalIncrement(third);
  const p1 = drainDir.store.saveState(second, "queued-1");
  const p2 = drainDir.store.saveState(third, "queued-2");
  const drained = await drainDir.store.drain();
  assert.equal(drained.drained, true);
  assert.equal(drained.commits, 3, "drain must count the seed and both queued commits");
  assert.equal(drained.lastSeq, 3);
  await p1;
  await p2;
  assert.equal(requestTotal(drainDir.store.state!.buckets), 7, "queued commits must apply in order exactly once");
  assert.equal(drainDir.store.state!.sessions["claude\u0001sess-live"]?.r, 4);
  await drainDir.store.close();
  await expectStorageError(() => drainDir.store.saveState(base), ["write", "unavailable"], "closed store must reject commits");
  const afterDrain = await openStateStore(drainDir.dir);
  assert.equal(afterDrain.mode, "read-write");
  assert.equal(afterDrain.meta.seq, 3);
  assert.equal(requestTotal(afterDrain.state!.buckets), 7);
  assert.equal(afterDrain.state!.archive?.files?.["/synthetic/archived.jsonl"]?.ledgerFrom0, true);
  await afterDrain.store.close();
}

async function main(): Promise<void> {
  const results: CaseResult[] = [];
  const cases: Array<{ name: string; label: string; fn: (sandbox: Sandbox) => Promise<void> }> = [
    { name: "env -i isolated child environment", label: "env", fn: testIsolatedEnv },
    { name: "v13 gold round-trip (deleted source + append, no loss/dup)", label: "gold", fn: testGoldV13RoundTrip },
    { name: "storage adoption, backup and gold append", label: "gold-store", fn: testStorageGoldAdoptAppend },
    { name: "offline collector default + custom cacheDir", label: "collector", fn: testOfflineCollectorCacheDirs },
    { name: "B1 local increment + shorter retention crash between prefs and state", label: "b1", fn: testB1 },
    { name: "B1 rollback restores the previous batch", label: "b1r", fn: testB1Rollback },
    { name: "B2 host rename A->B half batch", label: "b2", fn: testB2 },
    { name: "B3 state replaced before manifest / manifest before pending clear", label: "b3", fn: testB3 },
    { name: "B4 foreign config, lost guard, broken temp, old backup over new commit", label: "b4", fn: testB4 },
    { name: "R1 remote disconnect / truncation / local restart / read-only verify (both cacheDirs)", label: "r1", fn: testR1 },
    { name: "R2 checkpoint-only / state replaced without manifest", label: "r2", fn: testR2 },
    { name: "R2 late success packet cannot unfreeze", label: "r2-late", fn: testR2LatePacket },
    { name: "R3 no-write branch / offline / wrong target / no binding / alias / seq bump", label: "r3", fn: testR3 },
    { name: "remote lock held keeps verify unknown", label: "remote-lock", fn: testRemoteLockVerify },
    { name: "second writer on manifest-backed fresh store is read-only", label: "lock-contention", fn: testLockContentionReadOnly },
    { name: "commit after losing the lock is rejected", label: "lost-lock", fn: testLostLockCommit },
    { name: "corrupt remote ledger never falls back to empty", label: "corrupt-ledger", fn: testCorruptLedgerNoEmpty },
    { name: "late success after restart does not unfreeze", label: "late-restart", fn: testLateSuccessAfterRestart },
    { name: "stale/wrong pending cannot overwrite newer committed batch", label: "stale-pending", fn: testStalePendingNoOverwrite },
    { name: "entry failures (version/corrupt/read/write), drain and close", label: "entry", fn: testEntryFailuresAndDrain },
  ];
  for (const item of cases) {
    const sandbox = await createSandbox(item.label);
    try {
      await item.fn(sandbox);
      results.push({ name: item.name, status: "passed" });
    } catch {
      if (item.fn === testIsolatedEnv) abortChildIsolation();
      results.push({ name: item.name, status: "failed" });
    } finally {
      await sandbox.cleanup();
    }
  }
  const counts = { passed: 0, failed: 0 };
  for (const result of results) {
    counts[result.status] += 1;
    console.log(`${result.status.toUpperCase()} ${result.name}`);
  }
  console.log(`storage checks: ${counts.passed} passed, ${counts.failed} failed, ${results.length} total`);
  if (counts.failed > 0) process.exitCode = 1;
}

void main().catch(() => {
  process.exitCode = 1;
});
