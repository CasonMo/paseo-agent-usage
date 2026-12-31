import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import { chmod, cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { acquireWriteFence, type WriteFence } from "../server/scan/storage";
import { build } from "esbuild";
import {
  addBucket,
  applySession,
  archiveFileContribution,
  emptyState,
  mergeBuckets,
  mergeSessionEntry,
  recordCall,
  type CallRecord,
  type FileState,
  type ScanState,
  type SessionEntry,
} from "../server/scan/state";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const COLLECTOR_BUNDLE = join(REPO_ROOT, "server", "remote", "collector.bundle.js");
export const COLLECTOR_ENTRY = join(REPO_ROOT, "server", "remote", "collector.ts");
export const SYNTHETIC_MARKER = "synthetic-proof-12345678";
const SEP = "\u0001";
const AGY_SESSION_KEY = ["agy", "conv-1"].join(SEP);
export const SESSION_KEYS = [AGY_SESSION_KEY, ["claude", "sess-archived"].join(SEP), ["claude", "sess-live"].join(SEP), ["codex", "sess-codex-live"].join(SEP)];

export const { createSandbox, runStorageCollector, testIsolatedEnv, abortChildIsolation } = createRequire(import.meta.url)("./test-isolation-gate.cjs") as {
  createSandbox(label: string): Promise<Sandbox>;
  runStorageCollector(bundle: string, cacheDir: string | null, env: NodeJS.ProcessEnv, extraArgs?: string[]): Promise<{ code: number; stdout: Buffer }>;
  testIsolatedEnv(sandbox: Sandbox): Promise<void>;
  abortChildIsolation(): never;
};

export interface Sandbox {
  root: string;
  home: string;
  tmp: string;
  paseo: string;
  localDir: string;
  remoteHome: string;
  remoteDefaultCache: string;
  remoteCustomCache: string;
  claudeDir: string;
  binDir: string;
  logDir: string;
  env: NodeJS.ProcessEnv;
  childEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
  cleanup(): Promise<void>;
}

async function mkdir700(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
}

export function syntheticGoldState(): ScanState {
  const state = emptyState();
  state.meta = { lastScanAt: 1_771_000_000_000, scanError: null };
  addBucket(state.buckets, "2026-02-15T09", "claude", "claude-sonnet-4-6", "acme-project", {
    r: 2,
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 1_000,
    cost: 3.5,
    credits: 0.25,
  });
  addBucket(state.buckets, "2026-02-15T08", "codex", "gpt-5-5", "beta-project", {
    r: 1,
    i: 500_000,
    o: 100_000,
    cost: 0,
  });
  applySession(state.sessions, "claude", "sess-live", {
    t: 1_771_000_000_000,
    r: 2,
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 1_000,
    cost: 3.5,
    credits: 0.25,
    p: "acme-project",
    model: "claude-sonnet-4-6",
    title: "Synthetic live session",
  });
  applySession(state.sessions, "codex", "sess-codex-live", {
    t: 1_771_000_000_000,
    r: 1,
    i: 500_000,
    o: 100_000,
    cost: 0,
    p: "beta-project",
    model: "gpt-5-5",
    title: "Synthetic codex session",
  });
  const record: CallRecord = {
    t: 1_771_000_000_000,
    m: "claude-sonnet-4-6",
    p: "acme-project",
    s: "sess-live",
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 1_000,
    cost: 3.5,
    credits: 0.25,
  };
  recordCall(state, "claude", record);
  state.files["/synthetic/live.jsonl"] = {
    offset: 100,
    size: 100,
    mtimeMs: 1_770_000_000_000,
    project: "acme-project",
    model: "claude-sonnet-4-6",
    session: "sess-live",
    sessionTitle: "Synthetic live session",
    ledgerFrom0: true,
  };
  state.opencode = { watermark: 42, lastId: "msg-1", legacyWatermark: 7, legacyLastId: "old-1", seen: ["a", "b"] };
  state.pi = { seen: ["entry-1@1700000000000"] };

  const archivedBuckets: ScanState["buckets"] = {};
  addBucket(archivedBuckets, "2026-01-02T03", "claude", "claude-sonnet-4-6", "acme-project", {
    r: 1,
    i: 10_000,
    o: 1_000,
    cost: 0.5,
  });
  const archivedSessions: Record<string, SessionEntry> = {};
  applySession(archivedSessions, "claude", "sess-archived", {
    t: 1_767_000_000_000,
    r: 1,
    i: 10_000,
    o: 1_000,
    cost: 0.5,
    p: "acme-project",
    model: "claude-sonnet-4-6",
    title: "Synthetic archived session",
  });
  const archivedFile: FileState = {
    offset: 128,
    size: 128,
    mtimeMs: 1_770_000_000_000,
    buckets: archivedBuckets,
    sessions: archivedSessions,
    ledgerFrom0: true,
  };
  archiveFileContribution(state, archivedFile, "/synthetic/archived.jsonl");
  mergeBuckets(state.buckets, archivedBuckets, 1);
  mergeSessionEntry(state.sessions, "claude\u0001sess-archived", archivedSessions["claude\u0001sess-archived"]!, 1);

  const agyBuckets: ScanState["buckets"] = {};
  addBucket(agyBuckets, "2026-01-03T04", "agy", "gpt-5-5", "acme-project", {
    r: 1,
    i: 20_000,
    o: 2_000,
    cost: 0,
  });
  const agySession: SessionEntry = {
    s: 1_768_000_000_000,
    e: 1_768_000_060_000,
    r: 1,
    i: 20_000,
    o: 2_000,
    cr: 0,
    cw: 0,
    rz: 0,
    cost: 0,
    credits: 0,
    p: "acme-project",
    title: "Synthetic agy session",
    models: { "gpt-5-5": [20_000, 2_000, 0, 0] },
  };
  state.agy = { "conv-1": { buckets: agyBuckets, session: agySession, keys: ["k1"], archived: true } };
  mergeBuckets(state.buckets, agyBuckets, 1);
  mergeSessionEntry(state.sessions, AGY_SESSION_KEY, agySession, 1);

  const hostBuckets: ScanState["buckets"] = {};
  addBucket(hostBuckets, "2026-02-15T10", "codex", "gpt-5-5", "remote-project", {
    r: 1,
    i: 200_000,
    cost: 0,
  });
  const hostSessions: Record<string, SessionEntry> = {};
  applySession(hostSessions, "codex", "sess-remote", {
    t: 1_771_000_100_000,
    r: 1,
    i: 200_000,
    cost: 0,
    p: "remote-project",
    model: "gpt-5-5",
    title: "Synthetic remote session",
  });
  state.hosts["lab-1"] = {
    target: "lab-1",
    buckets: hostBuckets,
    recent: {
      codex: [
        {
          t: 1_771_000_100_000,
          m: "gpt-5-5",
          p: "remote-project",
          s: "sess-remote",
          i: 200_000,
          o: 0,
          cr: 0,
          cw: 0,
          rz: 0,
          cost: 0,
          credits: 0,
        },
      ],
    },
    sessions: hostSessions,
    lastPullAt: 1_771_000_200_000,
    lastAttemptAt: 1_771_000_200_000,
    lastError: null,
    node: "lab-node",
    generatedAt: 1_771_000_200_000,
  };
  return state;
}

export function addLocalIncrement(state: ScanState): void {
  addBucket(state.buckets, "2026-02-15T11", "claude", "claude-sonnet-4-6", "acme-project", {
    r: 1,
    i: 50_000,
    o: 5_000,
    cost: 0.25,
  });
  applySession(state.sessions, "claude", "sess-live", {
    t: 1_771_000_300_000,
    r: 1,
    i: 50_000,
    o: 5_000,
    cost: 0.25,
    p: "acme-project",
    model: "claude-sonnet-4-6",
  });
}

export function requestTotal(buckets: Record<string, { r: number }> | undefined): number {
  return Object.values(buckets ?? {}).reduce((sum, bucket) => sum + bucket.r, 0);
}

export function sessionTotal(sessions: Record<string, SessionEntry>): number {
  return Object.values(sessions).reduce((sum, session) => sum + session.r, 0);
}

export function assertGoldAnchors(state: ScanState, context: string): void {
  assert.equal(requestTotal(state.buckets), 5, `${context}: local total = active 3 + file archive 1 + agy archive 1`);
  assert.equal(
    requestTotal(state.buckets) - requestTotal(state.archive?.buckets ?? {}) - requestTotal(state.agy?.["conv-1"]?.buckets ?? {}),
    3,
    `${context}: active local requests must stay 3`,
  );
  assert.equal(requestTotal(state.hosts["lab-1"]?.buckets ?? {}), 1, `${context}: remote total must stay 1`);
  assert.equal(requestTotal(state.archive?.buckets ?? {}), 1, `${context}: file archive ledger must stay 1`);
  assert.equal(requestTotal(state.agy?.["conv-1"]?.buckets ?? {}), 1, `${context}: agy archive ledger must stay 1`);
  assert.equal(sessionTotal(state.sessions), 5, `${context}: session total must stay 5 without loss or duplication`);
  assert.deepEqual(Object.keys(state.sessions).sort(), SESSION_KEYS, `${context}: session keys must stay unique`);
  assert.deepEqual(
    SESSION_KEYS.map((key) => state.sessions[key]?.r),
    [1, 1, 2, 1],
    `${context}: session request counts must stay exact`,
  );
  assert.equal(state.archive?.files?.["/synthetic/archived.jsonl"]?.ledgerFrom0, true, `${context}: archive file marker must survive`);
  assert.equal(
    state.archive?.files?.["/synthetic/archived.jsonl"]?.sessions?.["claude\u0001sess-archived"]?.r,
    1,
    `${context}: archived file session must stay 1`,
  );
  assert.equal(state.agy?.["conv-1"]?.session?.r, 1, `${context}: agy session must stay 1`);
  assert.equal(state.agy?.["conv-1"]?.keys?.[0], "k1", `${context}: agy dedup ledger must survive`);
  assert.equal(state.hosts["lab-1"]?.sessions["codex\u0001sess-remote"]?.r, 1, `${context}: remote session must stay 1`);
  assert.deepEqual(state.opencode.seen, ["a", "b"], `${context}: opencode dedup keys must survive`);
  assert.equal(state.opencode.watermark, 42, `${context}: opencode watermark must survive`);
  assert.deepEqual(state.pi.seen, ["entry-1@1700000000000"], `${context}: pi dedup keys must survive`);
  assert.equal(state.files["/synthetic/live.jsonl"]?.offset, 100, `${context}: active file offset must survive`);
  assert.equal(state.files["/synthetic/live.jsonl"]?.ledgerFrom0, true, `${context}: active file ledger marker must survive`);
}

export function canonical(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

export async function sha256File(path: string): Promise<string> {
  return createHash("sha256").update(await readFile(path)).digest("hex");
}

export async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (current: string, prefix: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(join(current, entry.name), relative);
      else out.push(relative);
    }
  };
  await walk(dir, "");
  return out.sort();
}

export async function snapshotDir(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const relative of await listFiles(dir)) {
    out[relative] = await sha256File(join(dir, relative));
  }
  return out;
}

export async function copyDir(source: string, target: string): Promise<void> {
  await mkdir700(dirname(target));
  await cp(source, target, { recursive: true, force: true, errorOnExist: false });
}

export async function writeLegacyState(dir: string, state: ScanState): Promise<string> {
  await mkdir700(dir);
  const path = join(dir, "state.json");
  await writeFile(path, JSON.stringify(state), { mode: 0o600 });
  await chmod(path, 0o600);
  return path;
}

export async function createGuard(sandbox: Sandbox, targetDir: string, label: string): Promise<{ guardPath: string; fence: WriteFence }> {
  const guardDir = join(sandbox.root, `guard-${label}`);
  await mkdir700(guardDir);
  const guardPath = join(guardDir, "fence.json");
  const token = randomBytes(24).toString("hex");
  const payload = { v: 1, target: fs.realpathSync(targetDir), token, acquiredAt: 1_771_000_000_000 };
  await writeFile(guardPath, JSON.stringify(payload), { mode: 0o600 });
  await chmod(guardPath, 0o600);
  return { guardPath, fence: acquireWriteFence(targetDir, guardPath) };
}

export function syntheticRemoteState(): ScanState {
  const state = emptyState();
  state.meta = { lastScanAt: 1_771_000_500_000, scanError: null };
  addBucket(state.buckets, "2026-02-15T09", "claude", "claude-sonnet-4-6", "remote-project", {
    r: 1,
    i: 10_000,
    o: 2_000,
    cr: 1_000,
    cw: 100,
    rz: 50,
    cost: 0.15,
    credits: 0.01,
  });
  applySession(state.sessions, "claude", "sess-remote-1", {
    t: 1_771_000_500_000,
    r: 1,
    i: 10_000,
    o: 2_000,
    cr: 1_000,
    cw: 100,
    rz: 50,
    cost: 0.15,
    credits: 0.01,
    p: "remote-project",
    model: "claude-sonnet-4-6",
    title: "Synthetic remote session",
  });
  state.files["/remote/synthetic.jsonl"] = {
    offset: 64,
    size: 64,
    mtimeMs: 1_770_000_000_000,
    project: "remote-project",
    model: "claude-sonnet-4-6",
    session: "sess-remote-1",
    sessionTitle: "Synthetic remote session",
    ledgerFrom0: true,
  };
  state.opencode = { watermark: 3, lastId: "remote-msg-1" };
  state.pi = { seen: ["remote-entry-1@1700000000000"] };
  return state;
}

export async function buildCollectorCandidate(sandbox: Sandbox): Promise<string> {
  const outfile = join(sandbox.root, "collector.candidate.js");
  await build({
    entryPoints: [COLLECTOR_ENTRY],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node14",
    outfile,
    logLevel: "silent",
  });
  return outfile;
}

export function addRemoteIncrement(state: ScanState): void {
  addBucket(state.buckets, "2026-02-15T10", "claude", "claude-sonnet-4-6", "remote-project", {
    r: 1,
    i: 4_000,
    o: 500,
    cost: 0.05,
  });
  applySession(state.sessions, "claude", "sess-remote-1", {
    t: 1_771_000_600_000,
    r: 1,
    i: 4_000,
    o: 500,
    cost: 0.05,
    p: "remote-project",
    model: "claude-sonnet-4-6",
  });
}

export function claudeRow(id: string, sessionId: string, ts: string, input: number, output: number): string {
  return JSON.stringify({
    type: "assistant",
    sessionId,
    timestamp: ts,
    cwd: "/synthetic/acme",
    message: {
      id,
      model: "claude-sonnet-4-6",
      usage: {
        input_tokens: input,
        output_tokens: output,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    },
  });
}

export async function writeClaudeLog(
  sandbox: Sandbox,
  sessionId: string,
  calls: ReadonlyArray<{ id: string; input: number; output: number }>,
): Promise<string> {
  const dir = join(sandbox.claudeDir, "projects", "-synthetic-acme");
  await mkdir700(dir);
  const path = join(dir, `${sessionId}.jsonl`);
  const rows = [JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "Synthetic prompt" } })];
  for (const call of calls) rows.push(claudeRow(call.id, sessionId, "2026-02-15T10:30:00.000+08:00", call.input, call.output));
  await writeFile(path, `${rows.join("\n")}\n`, { mode: 0o600 });
  return path;
}

export function assertNoSyntheticMarker(text: string): void {
  assert.equal(text.includes(SYNTHETIC_MARKER), false, "synthetic token must never appear in output");
}
