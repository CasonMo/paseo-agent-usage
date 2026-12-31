import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CallRecord, FileState, ScanState, SessionEntry, UsageBucket } from "../server/scan/state";

process.env.TZ = "Asia/Shanghai";

const FIXED_NOW_ISO = "2026-12-29T12:00:00+08:00";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const FULL_WARMUP = 3;
const FULL_ROUNDS = 20;
const SMOKE_WARMUP = 1;
const SMOKE_ROUNDS = 3;
const HARNESSES = ["claude", "codex", "opencode", "pi", "codebuddy", "agy"] as const;
const PROJECTS = [
  "example-project-a",
  "example-project-b",
  "example-project-c",
  "example-project-d",
  "example-project-e",
  "example-project-f",
];
const MODELS: Record<string, [string, string]> = {
  claude: ["claude-test-a", "claude-test-b"],
  codex: ["gpt-test-a", "gpt-test-b"],
  opencode: ["opencode-test-a", "opencode-test-b"],
  pi: ["pi-test-a", "pi-test-b"],
  codebuddy: ["codebuddy-test-a", "codebuddy-test-b"],
  agy: ["agy-test-a", "agy-test-b"],
};
const ENV_KEYS = [
  "HOME",
  "TMPDIR",
  "PASEO_HOME",
  "XDG_DATA_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CODEBUDDY_CONFIG_DIR",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
] as const;
const ACTIVE_FILES = 32;
const ARCHIVE_FILES = 16;
const AGY_CONVERSATIONS = 8;
const HOST_COUNT = 2;
const CHECKPOINT_DELTA_CALLS = 32;
const SAVE_DELTA_CALLS = 64;
const DRAIN_QUEUED_WRITES = 4;

const round4 = (value: number): number => Number(value.toFixed(4));

interface Stats {
  p50: number;
  p95: number;
  min: number;
  max: number;
  samplesMs: number[];
}

function stats(values: readonly number[]): Stats {
  const sorted = [...values].sort((left, right) => left - right);
  const pick = (fraction: number): number => {
    const index = (sorted.length - 1) * fraction;
    const low = Math.floor(index);
    const high = Math.ceil(index);
    const interpolated = low === high ? sorted[low]! : sorted[low]! + (sorted[high]! - sorted[low]!) * (index - low);
    return round4(interpolated);
  };
  return {
    p50: pick(0.5),
    p95: pick(0.95),
    min: round4(sorted[0]!),
    max: round4(sorted[sorted.length - 1]!),
    samplesMs: values.map(round4),
  };
}

function selfCheck(): void {
  const two = stats([0, 10]);
  assert.equal(two.p50, 5);
  assert.equal(two.p95, 9.5);
  const five = stats([5, 1, 4, 2, 3]);
  assert.equal(five.p50, 3);
  assert.equal(five.p95, 4.8);
}

function mulberry32(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function shanghaiHourKey(timestampMs: number): string {
  return new Date(timestampMs + 8 * 3_600_000).toISOString().slice(0, 13);
}

function bucketKey(hourKey: string, harness: string, model: string, project: string): string {
  return [hourKey, harness, model, project].join("\u0001");
}

function makeSession(index: number, model: string, project: string): SessionEntry {
  const start = FIXED_NOW_MS - (index % 59 + 1) * 86_400_000 - (index % 23) * 3_600_000;
  const input = 1000 + (index % 97) * 40;
  const output = 200 + (index % 31) * 12;
  const cacheRead = 3000 + (index % 71) * 90;
  const cacheWrite = 100 + (index % 17) * 8;
  return {
    s: start,
    e: start + (5 + (index % 40)) * 60_000,
    r: 2 + (index % 7),
    i: input,
    o: output,
    cr: cacheRead,
    cw: cacheWrite,
    rz: index % 50,
    cost: round4((index % 13) * 0.01),
    credits: 0,
    p: project,
    title: `Synthetic session ${index + 1}`,
    models: { [model]: [input, output, cacheRead, cacheWrite] },
  };
}

interface StateSummary {
  version: number;
  bucketKeys: number;
  bucketRequests: number;
  sessionKeys: number;
  sessionRequests: number;
  activeFiles: number;
  activeFileOffsetSum: number;
  activeFileContributionRequests: number;
  filesDigest: string;
  recentRecords: number;
  recentInputSum: number;
  archiveBuckets: number;
  archiveRequests: number;
  archiveSessions: number;
  archiveFiles: number;
  archiveLedgerFiles: number;
  agyConversations: number;
  agyKeys: number;
  agyArchived: number;
  agyRequests: number;
  hosts: number;
  hostRequests: number;
  hostSessions: number;
  opencodeWatermark: number;
  piSeen: number;
  lastScanAt: number | null;
}

function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

function summaryOf(state: ScanState): StateSummary {
  let bucketRequests = 0;
  for (const bucket of Object.values(state.buckets ?? {})) bucketRequests += bucket.r;
  let sessionRequests = 0;
  for (const session of Object.values(state.sessions ?? {})) sessionRequests += session.r;
  const fileEntries = Object.entries(state.files ?? {}).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  let activeFileOffsetSum = 0;
  let activeFileContributionRequests = 0;
  const digestParts: string[] = [];
  for (const [key, file] of fileEntries) {
    activeFileOffsetSum += file.offset;
    digestParts.push(`${key}:${file.offset}:${file.size}:${file.ledgerFrom0 ? 1 : 0}`);
    for (const bucket of Object.values(file.buckets ?? {})) activeFileContributionRequests += bucket.r;
  }
  let recentRecords = 0;
  let recentInputSum = 0;
  for (const list of Object.values(state.recent ?? {})) {
    for (const record of list) {
      recentRecords += 1;
      recentInputSum += record.i;
    }
  }
  let archiveRequests = 0;
  for (const bucket of Object.values(state.archive?.buckets ?? {})) archiveRequests += bucket.r;
  const archiveFiles = Object.values(state.archive?.files ?? {});
  let agyKeys = 0;
  let agyArchived = 0;
  let agyRequests = 0;
  for (const entry of Object.values(state.agy ?? {})) {
    agyKeys += entry.keys?.length ?? 0;
    if (entry.archived) agyArchived += 1;
    for (const bucket of Object.values(entry.buckets ?? {})) agyRequests += bucket.r;
  }
  let hostRequests = 0;
  let hostSessions = 0;
  for (const host of Object.values(state.hosts ?? {})) {
    for (const bucket of Object.values(host.buckets ?? {})) hostRequests += bucket.r;
    hostSessions += Object.keys(host.sessions ?? {}).length;
  }
  return {
    version: state.version,
    bucketKeys: Object.keys(state.buckets ?? {}).length,
    bucketRequests,
    sessionKeys: Object.keys(state.sessions ?? {}).length,
    sessionRequests,
    activeFiles: fileEntries.length,
    activeFileOffsetSum,
    activeFileContributionRequests,
    filesDigest: fnv1a(digestParts.join("|")),
    recentRecords,
    recentInputSum,
    archiveBuckets: Object.keys(state.archive?.buckets ?? {}).length,
    archiveRequests,
    archiveSessions: Object.keys(state.archive?.sessions ?? {}).length,
    archiveFiles: archiveFiles.length,
    archiveLedgerFiles: archiveFiles.filter((file) => file.ledgerFrom0 === true).length,
    agyConversations: Object.keys(state.agy ?? {}).length,
    agyKeys,
    agyArchived,
    agyRequests,
    hosts: Object.keys(state.hosts ?? {}).length,
    hostRequests,
    hostSessions,
    opencodeWatermark: state.opencode?.watermark ?? 0,
    piSeen: state.pi?.seen?.length ?? 0,
    lastScanAt: state.meta?.lastScanAt ?? null,
  };
}

function buildBaseState(): ScanState {
  const random = mulberry32(0x51a7e123);
  const state: ScanState = {
    version: 13,
    buckets: {},
    sessions: {},
    files: {},
    recent: {},
    opencode: {
      watermark: 4200,
      lastId: "synthetic-msg",
      legacyWatermark: 17,
      legacyLastId: "synthetic-legacy",
      seen: ["synthetic-op-1", "synthetic-op-2", "synthetic-op-3"],
    },
    pi: { seen: Array.from({ length: 32 }, (unused, index) => `synthetic-pi-${index}@${FIXED_NOW_MS}`) },
    hosts: {},
    archive: { buckets: {}, sessions: {}, files: {} },
    agy: {},
    meta: { lastScanAt: FIXED_NOW_MS, scanError: null },
  };
  const endHour = Math.floor(FIXED_NOW_MS / 3_600_000) * 3_600_000;
  const currentHourKey = shanghaiHourKey(FIXED_NOW_MS);
  for (let cursor = endHour - 59 * 24 * 3_600_000; cursor <= endHour; cursor += 3_600_000) {
    const hourKey = shanghaiHourKey(cursor);
    assert.ok(hourKey <= currentHourKey, "synthetic bucket key must not be in the future");
    for (const harness of HARNESSES) {
      const model = MODELS[harness]![Math.floor(random() * 2)]!;
      const project = PROJECTS[Math.floor(random() * PROJECTS.length)]!;
      const calls = 1 + Math.floor(random() * 4);
      state.buckets[bucketKey(hourKey, harness, model, project)] = {
        r: calls,
        i: calls * (800 + Math.floor(random() * 5000)),
        o: calls * (120 + Math.floor(random() * 900)),
        cr: calls * (200 + Math.floor(random() * 4000)),
        cw: calls * Math.floor(random() * 400),
        rz: calls * Math.floor(random() * 120),
        cost: round4(random() * 0.4),
        credits: 0,
      };
    }
  }
  for (let index = 0; index < 900; index += 1) {
    const harness = HARNESSES[index % HARNESSES.length]!;
    const model = MODELS[harness]![index % 2]!;
    const project = PROJECTS[index % PROJECTS.length]!;
    state.sessions[`${harness}\u0001synthetic-session-${index}`] = makeSession(index, model, project);
  }
  const spacing = (30 * 86_400_000) / 400;
  for (const harness of HARNESSES) {
    state.recent[harness] = Array.from({ length: 400 }, (unused, index) => ({
      t: FIXED_NOW_MS - (400 - index) * spacing,
      m: MODELS[harness]![index % 2]!,
      p: PROJECTS[index % PROJECTS.length]!,
      s: `synthetic-session-${index}`,
      i: 500 + (index % 41) * 10,
      o: 100 + (index % 19) * 5,
      cr: 800 + (index % 23) * 20,
      cw: 50 + (index % 11) * 4,
      rz: index % 30,
      cost: 0,
      credits: 0,
    }));
  }
  for (let index = 0; index < ACTIVE_FILES; index += 1) {
    const harness = HARNESSES[index % HARNESSES.length]!;
    const model = MODELS[harness]![index % 2]!;
    const project = PROJECTS[index % PROJECTS.length]!;
    const file: FileState = {
      offset: 4096 + index * 137,
      size: 4096 + index * 137,
      mtimeMs: FIXED_NOW_MS - index * 60_000,
      project,
      model,
      session: `synthetic-session-${index}`,
      sessionTitle: `Synthetic file ${index + 1}`,
      ledgerFrom0: true,
    };
    if (index < 16) {
      const hourKey = shanghaiHourKey(FIXED_NOW_MS - (index + 1) * 3_600_000);
      file.buckets = {
        [bucketKey(hourKey, harness, model, project)]: { r: 1, i: 100 + index, o: 20, cr: 10, cw: 5, rz: 1, cost: 0.01, credits: 0 },
      };
      file.sessions = {
        [`${harness}\u0001synthetic-file-session-${index}`]: makeSession(index + 2000, model, project),
      };
    }
    state.files[`synthetic-active-${index}.jsonl`] = file;
  }
  for (let index = 0; index < ARCHIVE_FILES; index += 1) {
    const harness = HARNESSES[index % HARNESSES.length]!;
    const model = MODELS[harness]![index % 2]!;
    const project = PROJECTS[index % PROJECTS.length]!;
    const hourKey = shanghaiHourKey(FIXED_NOW_MS - (60 + index) * 86_400_000);
    const key = bucketKey(hourKey, harness, model, project);
    const bucket: UsageBucket = { r: 2, i: 2000 + index, o: 300, cr: 500, cw: 40, rz: 10, cost: 0.25, credits: 0 };
    const sessionKey = `${harness}\u0001synthetic-archived-session-${index}`;
    const session = makeSession(index + 3000, model, project);
    state.archive!.buckets[key] = bucket;
    state.archive!.sessions[sessionKey] = session;
    state.archive!.files![`synthetic-archived-${index}.jsonl`] = {
      buckets: { [key]: bucket },
      sessions: { [sessionKey]: session },
      ledgerFrom0: true,
    };
  }
  for (let index = 0; index < AGY_CONVERSATIONS; index += 1) {
    const model = MODELS.agy![index % 2]!;
    const project = PROJECTS[index % PROJECTS.length]!;
    const hourKey = shanghaiHourKey(FIXED_NOW_MS - (index + 2) * 86_400_000);
    const key = bucketKey(hourKey, "agy", model, project);
    const bucket: UsageBucket = { r: 1, i: 3000 + index, o: 400, cr: 600, cw: 50, rz: 20, cost: 0, credits: 0 };
    const session = makeSession(index + 4000, model, project);
    state.agy![`synthetic-agy-${index}`] = {
      buckets: { [key]: bucket },
      session,
      keys: [`synthetic-agy-key-${index}-a`, `synthetic-agy-key-${index}-b`],
      ...(index % 2 === 0 ? { archived: true as const } : {}),
    };
  }
  for (let index = 0; index < HOST_COUNT; index += 1) {
    const model = MODELS.codex![index % 2]!;
    const project = PROJECTS[index % PROJECTS.length]!;
    const hourKey = shanghaiHourKey(FIXED_NOW_MS - 3_600_000);
    const key = bucketKey(hourKey, "codex", model, project);
    const bucket: UsageBucket = { r: 2, i: 6000 + index, o: 700, cr: 900, cw: 60, rz: 30, cost: 0.1, credits: 0 };
    const session = makeSession(index + 5000, model, project);
    const record: CallRecord = {
      t: FIXED_NOW_MS - 60_000,
      m: model,
      p: project,
      s: `synthetic-session-${index}`,
      i: 1000,
      o: 200,
      cr: 300,
      cw: 40,
      rz: 10,
      cost: 0.1,
      credits: 0,
    };
    state.hosts[`synthetic-host-${index}`] = {
      target: "user@example.com",
      buckets: { [key]: bucket },
      recent: { codex: [record] },
      sessions: { [`codex\u0001synthetic-remote-session-${index}`]: session },
      lastPullAt: FIXED_NOW_MS - 60_000,
      lastAttemptAt: FIXED_NOW_MS - 60_000,
      lastError: null,
      node: "synthetic-node",
      generatedAt: FIXED_NOW_MS - 60_000,
    };
  }
  return state;
}

function applyDelta(base: ScanState, calls: number): ScanState {
  const state = structuredClone(base);
  for (let index = 0; index < Math.ceil(calls / 4); index += 1) {
    const key = `synthetic-active-${index % ACTIVE_FILES}.jsonl`;
    const file = state.files[key];
    if (!file) continue;
    file.offset += 512;
    file.size += 512;
    file.mtimeMs = FIXED_NOW_MS;
  }
  const hourKey = shanghaiHourKey(FIXED_NOW_MS - 3_600_000);
  for (let index = 0; index < calls; index += 1) {
    const harness = HARNESSES[index % HARNESSES.length]!;
    const model = MODELS[harness]![index % 2]!;
    const project = PROJECTS[index % PROJECTS.length]!;
    const delta = { i: 700 + index, o: 120 + index, cr: 400 + index, cw: 30, rz: 10, cost: 0.01 };
    const key = bucketKey(hourKey, harness, model, project);
    const bucket = (state.buckets[key] ??= { r: 0, i: 0, o: 0, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0 });
    bucket.r += 1;
    bucket.i += delta.i;
    bucket.o += delta.o;
    bucket.cr += delta.cr;
    bucket.cw += delta.cw;
    bucket.rz += delta.rz;
    bucket.cost = round4(bucket.cost + delta.cost);
    const sessionId = `synthetic-session-${index % 900}`;
    const sessionKey = `${harness}\u0001${sessionId}`;
    const session = (state.sessions[sessionKey] ??= {
      s: FIXED_NOW_MS,
      e: FIXED_NOW_MS,
      r: 0,
      i: 0,
      o: 0,
      cr: 0,
      cw: 0,
      rz: 0,
      cost: 0,
      credits: 0,
      p: project,
    });
    session.r += 1;
    session.i += delta.i;
    session.o += delta.o;
    session.cr += delta.cr;
    session.cw += delta.cw;
    session.rz += delta.rz;
    session.cost = round4(session.cost + delta.cost);
    session.e = FIXED_NOW_MS;
    const models = (session.models ??= {});
    const previous = models[model] ?? [0, 0, 0, 0];
    models[model] = [
      previous[0] + delta.i,
      previous[1] + delta.o,
      previous[2] + delta.cr,
      previous[3] + delta.cw,
    ];
    const records = (state.recent[harness] ??= []);
    records.push({
      t: FIXED_NOW_MS + index,
      m: model,
      p: project,
      s: sessionId,
      i: delta.i,
      o: delta.o,
      cr: delta.cr,
      cw: delta.cw,
      rz: delta.rz,
      cost: delta.cost,
      credits: 0,
    });
    if (records.length > 400) records.splice(0, records.length - 400);
  }
  state.meta.lastScanAt = FIXED_NOW_MS + calls;
  state.opencode.watermark += calls;
  state.pi.seen.push(`synthetic-delta-${calls}`);
  return state;
}

interface SideModule {
  STATE_VERSION?: number;
  loadState?: (dir: string) => Promise<ScanState>;
  saveState?: (dir: string, state: ScanState) => Promise<void>;
}

interface StoreHandle {
  saveState?: (state: ScanState, op?: string | null) => Promise<unknown>;
  commit?: (batch: Record<string, unknown>) => Promise<unknown>;
  drain?: () => Promise<unknown>;
  close?: () => Promise<void>;
  writable?: () => boolean;
}

interface OpenStoreResultLike {
  store: StoreHandle;
  mode: string;
  fresh: boolean;
  state: ScanState | null;
  error: unknown;
}

interface WriteFenceLike {
  check?: () => boolean;
}

interface StorageModule {
  openStateStore: (dir: string, options?: Record<string, unknown>) => Promise<OpenStoreResultLike>;
  acquireWriteFence?: (targetDir: string, guardPath: string) => WriteFenceLike;
  inspectStore?: (dir: string, kind?: string) => Record<string, unknown>;
}

interface Session {
  checkpoint?: (state: ScanState) => Promise<unknown>;
  save?: (state: ScanState) => Promise<unknown>;
  drain?: () => Promise<unknown>;
  close: () => Promise<void>;
}

interface Driver {
  root: string;
  api: "legacy" | "legacy-fallback" | "2a-store";
  module: SideModule;
  storage?: StorageModule;
  loadCold: (dir: string) => Promise<{ state: ScanState; loadBoundary: string }>;
  open: (dir: string) => Promise<Session>;
}

type ScenarioResult =
  | { status: "N/A"; reason: string }
  | { status: "measured"; [key: string]: unknown };

const NA = (reason: string): ScenarioResult => ({ status: "N/A", reason });

async function importSide(root: string, label: string): Promise<SideModule> {
  const stateFile = join(root, "server", "scan", "state.ts");
  try {
    await fsp.access(stateFile);
  } catch {
    throw new Error(`${label}: server/scan/state.ts is missing`);
  }
  const module = (await import(pathToFileURL(stateFile).href)) as SideModule;
  assert.ok(module && typeof module === "object", `${label}: module import failed`);
  assert.equal(module.STATE_VERSION, 13, `${label}: expected ScanState v13`);
  return module;
}

async function importStorage(root: string): Promise<StorageModule | null> {
  const storageFile = join(root, "server", "scan", "storage.ts");
  try {
    await fsp.access(storageFile);
  } catch {
    return null;
  }
  return (await import(pathToFileURL(storageFile).href)) as StorageModule;
}

async function createDriver(root: string, label: string, isBaseline: boolean): Promise<Driver> {
  const module = await importSide(root, label);
  const storage = await importStorage(root);
  if (storage && typeof storage.openStateStore === "function") {
    return {
      root,
      api: "2a-store",
      module,
      storage,
      async loadCold(dir: string) {
        const opened = await storage.openStateStore(dir);
        try {
          assert.ok(opened.state, "openStateStore returned no verified state");
          assert.notEqual(opened.mode, "unavailable", "openStateStore returned unavailable");
          return { state: opened.state, loadBoundary: "openStateStore (lock+validate)+close" };
        } finally {
          if (typeof opened.store?.close === "function") await opened.store.close();
        }
      },
      async open(dir: string) {
        const opened = await storage.openStateStore(dir);
        assert.ok(opened.store, "openStateStore returned no store");
        assert.equal(opened.mode, "read-write", "openStateStore did not open read-write");
        const saveState = opened.store.saveState;
        assert.ok(typeof saveState === "function", "openStateStore has no saveState");
        return {
          checkpoint: async (state: ScanState) => await saveState.call(opened.store, state, "checkpoint"),
          save: async (state: ScanState) => await saveState.call(opened.store, state, "save"),
          drain: typeof opened.store.drain === "function" ? opened.store.drain.bind(opened.store) : undefined,
          close: async () => {
            if (typeof opened.store.close === "function") await opened.store.close();
          },
        };
      },
    };
  }
  assert.ok(typeof module.loadState === "function", `${label}: missing loadState`);
  assert.ok(typeof module.saveState === "function", `${label}: missing saveState`);
  return {
    root,
    api: isBaseline ? "legacy" : "legacy-fallback",
    module,
    async loadCold(dir: string) {
      return { state: await module.loadState!(dir), loadBoundary: "module.loadState (read+sanitize)" };
    },
    async open(dir: string) {
      const save = async (state: ScanState): Promise<void> => module.saveState!(dir, state);
      return { checkpoint: save, save, close: async () => {} };
    },
  };
}

const writeCounter = { enabled: false, bytes: 0, calls: 0 };
let writeDepth = 0;
let peakTracker: { root: string; peak: number } | null = null;

function syncDirBytes(dir: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      try {
        if (entry.isDirectory()) total += syncDirBytes(child);
        else if (entry.isFile()) total += fs.lstatSync(child).size;
      } catch {
        // Transient files may vanish between readdir and lstat.
      }
    }
  } catch {
    // Directory may not exist yet.
  }
  return total;
}

function recordPeak(): void {
  if (writeDepth > 0 || !peakTracker) return;
  const bytes = syncDirBytes(peakTracker.root);
  if (bytes > peakTracker.peak) peakTracker.peak = bytes;
}

function installWriteCounter(): () => void {
  const originalFsp = {
    writeFile: fsp.writeFile,
    appendFile: fsp.appendFile,
    copyFile: fsp.copyFile,
    open: fsp.open,
  };
  const originalFs = {
    writeFileSync: fs.writeFileSync,
    appendFileSync: fs.appendFileSync,
    copyFileSync: fs.copyFileSync,
    writeSync: fs.writeSync,
  };
  const bytesOf = (data: unknown): number => {
    if (typeof data === "string") return Buffer.byteLength(data, "utf8");
    if (data instanceof ArrayBuffer) return data.byteLength;
    if (ArrayBuffer.isView(data)) return data.byteLength;
    return 0;
  };
  const account = (bytes: number): void => {
    if (!writeCounter.enabled || writeDepth > 0) return;
    writeCounter.bytes += bytes;
    writeCounter.calls += 1;
  };
  (fsp as unknown as Record<string, unknown>).writeFile = async (...args: unknown[]) => {
    const bytes = bytesOf(args[1]);
    writeDepth += 1;
    let result: unknown;
    try {
      result = await (originalFsp.writeFile as unknown as (...input: unknown[]) => Promise<unknown>)(...args);
    } finally {
      writeDepth -= 1;
    }
    account(bytes);
    recordPeak();
    return result;
  };
  (fsp as unknown as Record<string, unknown>).appendFile = async (...args: unknown[]) => {
    const bytes = bytesOf(args[1]);
    writeDepth += 1;
    let result: unknown;
    try {
      result = await (originalFsp.appendFile as unknown as (...input: unknown[]) => Promise<unknown>)(...args);
    } finally {
      writeDepth -= 1;
    }
    account(bytes);
    recordPeak();
    return result;
  };
  (fsp as unknown as Record<string, unknown>).copyFile = async (...args: unknown[]) => {
    const info = await fsp.stat(args[0] as string);
    writeDepth += 1;
    let result: unknown;
    try {
      result = await (originalFsp.copyFile as unknown as (...input: unknown[]) => Promise<unknown>)(...args);
    } finally {
      writeDepth -= 1;
    }
    account(info.size);
    recordPeak();
    return result;
  };
  (fsp as unknown as Record<string, unknown>).open = async (...args: unknown[]) => {
    const handle = await (originalFsp.open as unknown as (...input: unknown[]) => Promise<Record<string, unknown>>)(...args);
    const originalWrite = (handle.write as (...input: unknown[]) => Promise<{ bytesWritten?: number }>).bind(handle);
    const originalWriteFile = (handle.writeFile as (...input: unknown[]) => Promise<unknown>).bind(handle);
    handle.write = async (...writeArgs: unknown[]) => {
      writeDepth += 1;
      let result: { bytesWritten?: number };
      try {
        result = await originalWrite(...writeArgs);
      } finally {
        writeDepth -= 1;
      }
      account(Number(result?.bytesWritten ?? 0));
      recordPeak();
      return result;
    };
    handle.writeFile = async (...writeArgs: unknown[]) => {
      const bytes = bytesOf(writeArgs[0]);
      writeDepth += 1;
      let result: unknown;
      try {
        result = await originalWriteFile(...writeArgs);
      } finally {
        writeDepth -= 1;
      }
      account(bytes);
      recordPeak();
      return result;
    };
    return handle;
  };
  (fs as unknown as Record<string, unknown>).writeFileSync = (...args: unknown[]) => {
    const bytes = bytesOf(args[1]);
    writeDepth += 1;
    let result: unknown;
    try {
      result = (originalFs.writeFileSync as unknown as (...input: unknown[]) => unknown)(...args);
    } finally {
      writeDepth -= 1;
    }
    account(bytes);
    recordPeak();
    return result;
  };
  (fs as unknown as Record<string, unknown>).appendFileSync = (...args: unknown[]) => {
    const bytes = bytesOf(args[1]);
    writeDepth += 1;
    let result: unknown;
    try {
      result = (originalFs.appendFileSync as unknown as (...input: unknown[]) => unknown)(...args);
    } finally {
      writeDepth -= 1;
    }
    account(bytes);
    recordPeak();
    return result;
  };
  (fs as unknown as Record<string, unknown>).copyFileSync = (...args: unknown[]) => {
    const info = fs.statSync(args[0] as string);
    writeDepth += 1;
    let result: unknown;
    try {
      result = (originalFs.copyFileSync as unknown as (...input: unknown[]) => unknown)(...args);
    } finally {
      writeDepth -= 1;
    }
    account(info.size);
    recordPeak();
    return result;
  };
  (fs as unknown as Record<string, unknown>).writeSync = (...args: unknown[]) => {
    writeDepth += 1;
    let result = 0;
    try {
      result = (originalFs.writeSync as unknown as (...input: unknown[]) => number)(...args);
    } finally {
      writeDepth -= 1;
    }
    account(Number(result ?? 0));
    recordPeak();
    return result;
  };
  syncBuiltinESMExports();
  return () => {
    (fsp as unknown as Record<string, unknown>).writeFile = originalFsp.writeFile;
    (fsp as unknown as Record<string, unknown>).appendFile = originalFsp.appendFile;
    (fsp as unknown as Record<string, unknown>).copyFile = originalFsp.copyFile;
    (fsp as unknown as Record<string, unknown>).open = originalFsp.open;
    (fs as unknown as Record<string, unknown>).writeFileSync = originalFs.writeFileSync;
    (fs as unknown as Record<string, unknown>).appendFileSync = originalFs.appendFileSync;
    (fs as unknown as Record<string, unknown>).copyFileSync = originalFs.copyFileSync;
    (fs as unknown as Record<string, unknown>).writeSync = originalFs.writeSync;
    syncBuiltinESMExports();
  };
}

async function runCounted<T>(work: () => Promise<T>): Promise<{ result: T; bytes: number; calls: number }> {
  writeCounter.bytes = 0;
  writeCounter.calls = 0;
  writeCounter.enabled = true;
  try {
    const result = await work();
    return { result, bytes: writeCounter.bytes, calls: writeCounter.calls };
  } finally {
    writeCounter.enabled = false;
  }
}

async function measure<T>(work: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = performance.now();
  const value = await work();
  return { value, ms: performance.now() - started };
}

async function dirBytes(dir: string): Promise<number> {
  let total = 0;
  try {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const child = join(dir, entry.name);
      try {
        if (entry.isDirectory()) total += await dirBytes(child);
        else if (entry.isFile()) total += (await fsp.stat(child)).size;
      } catch {
        // Sample only sees a consistent-enough snapshot; transient files may vanish during rename.
      }
    }
  } catch {
    // Directory may not exist yet in the first sample.
  }
  return total;
}

async function measurePeak(root: string, work: () => Promise<void>): Promise<Record<string, unknown>> {
  const beforeBytes = await dirBytes(root);
  let peakBytes = beforeBytes;
  peakTracker = { root, peak: beforeBytes };
  let running = true;
  const sampler = (async () => {
    while (running) {
      peakBytes = Math.max(peakBytes, await dirBytes(root));
      await new Promise((resolve) => setImmediate(resolve));
    }
  })();
  try {
    await work();
  } finally {
    running = false;
    await sampler;
    peakBytes = Math.max(peakBytes, peakTracker?.peak ?? 0);
    peakTracker = null;
  }
  const afterBytes = await dirBytes(root);
  return {
    method: "fs write/rename boundary directory walk plus setImmediate sampling",
    probeRuns: 1,
    beforeBytes,
    afterBytes,
    peakDiskBytes: Math.max(peakBytes, afterBytes),
  };
}

function under(root: string, path: string): string {
  const prefix = root.endsWith(sep) ? root : root + sep;
  assert.ok(path === root || path.startsWith(prefix), "scenario directory escaped isolated temp root");
  return path;
}

async function ensureDir(dir: string): Promise<string> {
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  return dir;
}

async function setupBase(driver: Driver, dir: string, base: ScanState): Promise<void> {
  await ensureDir(dir);
  const session = await driver.open(dir);
  try {
    const save = session.save ?? session.checkpoint;
    assert.ok(save, "storage API cannot save an initial state");
    await save(structuredClone(base));
  } finally {
    await session.close();
  }
}

async function readPersisted(dir: string, expected: StateSummary, context: string): Promise<{ bytes: number }> {
  const buffer = await fsp.readFile(join(dir, "state.json"));
  const parsed = JSON.parse(buffer.toString("utf8")) as ScanState;
  assert.deepEqual(summaryOf(parsed), expected, `${context}: persisted state summary mismatch`);
  return { bytes: buffer.byteLength };
}

async function readStoreSeq(dir: string): Promise<number | null> {
  try {
    const parsed = JSON.parse(await fsp.readFile(join(dir, ".agent-usage-manifest.json"), "utf8")) as { seq?: unknown };
    return typeof parsed.seq === "number" ? parsed.seq : null;
  } catch {
    return null;
  }
}

async function writeLegacyState(dir: string, state: ScanState): Promise<Buffer> {
  await ensureDir(dir);
  const bytes = Buffer.from(JSON.stringify(state), "utf8");
  await fsp.writeFile(join(dir, "state.json"), bytes, { mode: 0o600 });
  await fsp.chmod(join(dir, "state.json"), 0o600);
  await fsp.chmod(dir, 0o700);
  return bytes;
}

async function createWriteFence(driver: Driver, scenarioRoot: string, targetDir: string): Promise<WriteFenceLike> {
  const storage = driver.storage;
  const acquire = storage?.acquireWriteFence;
  assert.ok(storage && acquire, "storage module exposes no acquireWriteFence");
  const canonicalTarget = await fsp.realpath(targetDir);
  const guardPath = join(scenarioRoot, "write-fence.json");
  const token = ["synthetic", "fence", "token", "0001"].join("-");
  await fsp.writeFile(
    guardPath,
    JSON.stringify({ v: 1, target: canonicalTarget, token, acquiredAt: FIXED_NOW_MS }),
    { mode: 0o600 },
  );
  await fsp.chmod(guardPath, 0o600);
  const fence = acquire.call(storage, targetDir, guardPath);
  if (typeof fence.check === "function") assert.equal(fence.check(), true, "write fence is not valid");
  return fence;
}

async function collectBackupStates(dir: string, out: Buffer[] = []): Promise<Buffer[]> {
  try {
    for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
      const child = join(dir, entry.name);
      if (entry.isDirectory()) await collectBackupStates(child, out);
      else if (entry.isFile() && entry.name === "state.json") out.push(await fsp.readFile(child));
    }
  } catch {
    return out;
  }
  return out;
}

function writeBytesSummary(values: readonly number[]): { min: number; max: number; stable: boolean; observedVia: string } {
  return {
    min: Math.min(...values),
    max: Math.max(...values),
    stable: Math.min(...values) === Math.max(...values),
    observedVia: "node:fs and node:fs.promises wrappers",
  };
}

async function benchColdLoad(
  driver: Driver,
  base: ScanState,
  baseSummary: StateSummary,
  root: string,
  warmup: number,
  rounds: number,
): Promise<ScenarioResult> {
  const scenarioRoot = await ensureDir(under(root, join(root, "cold-load")));
  const dir = join(scenarioRoot, "state");
  await setupBase(driver, dir, base);
  const stateFileBytes = (await fsp.stat(join(dir, "state.json"))).size;
  const times: number[] = [];
  const writeBytes: number[] = [];
  let loadBoundary = "";
  for (let round = 0; round < warmup + rounds; round += 1) {
    const counted = await runCounted(() => measure(() => driver.loadCold(dir)));
    const loaded = counted.result.value;
    loadBoundary = loaded.loadBoundary;
    assert.deepEqual(summaryOf(loaded.state), baseSummary, "cold-load: loaded state summary mismatch");
    writeBytes.push(counted.bytes);
    if (round >= warmup) times.push(counted.result.ms);
  }
  return {
    status: "measured",
    boundary: loadBoundary,
    rounds,
    ms: stats(times),
    stateFileBytes,
    appWriteBytesPerOp: writeBytesSummary(writeBytes),
  };
}

async function benchSerialization(base: ScanState, warmup: number, rounds: number): Promise<ScenarioResult> {
  const times: number[] = [];
  let payloadBytes = -1;
  for (let round = 0; round < warmup + rounds; round += 1) {
    const started = performance.now();
    const text = JSON.stringify(base);
    const elapsed = performance.now() - started;
    const bytes = Buffer.byteLength(text, "utf8");
    assert.ok(bytes > 0, "serialization: empty payload");
    if (payloadBytes < 0) payloadBytes = bytes;
    else assert.equal(bytes, payloadBytes, "serialization: payload size changed between samples");
    if (round >= warmup) times.push(elapsed);
  }
  return {
    status: "measured",
    boundary: "JSON.stringify only; excludes disk I/O",
    rounds,
    ms: stats(times),
    payloadBytes,
  };
}

async function benchPersist(
  driver: Driver,
  kind: "checkpoint" | "save",
  base: ScanState,
  deltaCalls: number,
  root: string,
  warmup: number,
  rounds: number,
): Promise<ScenarioResult> {
  const scenarioRoot = await ensureDir(under(root, join(root, kind)));
  const dir = join(scenarioRoot, "state");
  await setupBase(driver, dir, base);
  const session = await driver.open(dir);
  let closed = false;
  try {
    const operation = kind === "checkpoint" ? session.checkpoint : session.save;
    if (!operation) {
      return NA(
        driver.api === "legacy"
          ? `legacy storage has no separate ${kind} method`
          : `candidate openStateStore exposes no ${kind} method`,
      );
    }
    const times: number[] = [];
    const writeBytes: number[] = [];
    const payloadBytes: number[] = [];
    const stateFileBytes: number[] = [];
    let lastState: ScanState = base;
    let previousSeq = await readStoreSeq(dir);
    for (let round = 0; round < warmup + rounds; round += 1) {
      const state = applyDelta(base, deltaCalls + round * 4);
      const expected = summaryOf(state);
      const payload = Buffer.byteLength(JSON.stringify(state), "utf8");
      lastState = state;
      const counted = await runCounted(async () => {
        return measure(async () => {
          await operation(state);
        }).then(({ ms }) => ms);
      });
      assert.deepEqual(summaryOf(state), expected, `${kind}: in-memory state summary mismatch`);
      const persisted = await readPersisted(dir, expected, kind);
      assert.equal(persisted.bytes, payload, `${kind}: saved state bytes differ from serialized payload`);
      payloadBytes.push(payload);
      stateFileBytes.push(persisted.bytes);
      const nextSeq = await readStoreSeq(dir);
      if (previousSeq !== null && nextSeq !== null) {
        assert.equal(nextSeq, previousSeq + 1, `${kind}: commit sequence did not advance by one`);
      }
      previousSeq = nextSeq;
      writeBytes.push(counted.bytes);
      if (round >= warmup) times.push(counted.result);
    }
    await session.close();
    closed = true;
    const { state: reloaded } = await driver.loadCold(dir);
    assert.deepEqual(summaryOf(reloaded), summaryOf(lastState), `${kind}: reload summary mismatch`);
    const peakRoot = await ensureDir(under(root, join(root, `${kind}-peak`)));
    const peakDir = join(peakRoot, "state");
    await setupBase(driver, peakDir, base);
    const peakSession = await driver.open(peakDir);
    let peak: Record<string, unknown>;
    try {
      const operationForPeak = kind === "checkpoint" ? peakSession.checkpoint : peakSession.save;
      assert.ok(operationForPeak, `${kind}: peak probe operation missing`);
      const peakState = applyDelta(base, deltaCalls + 4);
      const peakSummary = summaryOf(peakState);
      peak = await measurePeak(peakRoot, async () => {
        await operationForPeak(peakState);
      });
      await readPersisted(peakDir, peakSummary, `${kind}-peak`);
    } finally {
      await peakSession.close();
    }
    return {
      status: "measured",
      semantics:
        driver.api === "2a-store"
          ? kind === "checkpoint"
            ? "2a-store saveState op=checkpoint (checkpoint commit path)"
            : "2a-store saveState op=save (normal commit path)"
          : driver.api === "legacy"
          ? kind === "checkpoint"
            ? "legacy saveState at checkpoint boundary (no durable commit or fence)"
            : "legacy saveState full rewrite"
          : `legacy-fallback saveState ${kind}`,
      rounds,
      ms: stats(times),
      payloadBytes: { min: Math.min(...payloadBytes), max: Math.max(...payloadBytes) },
      stateFileBytes: { min: Math.min(...stateFileBytes), max: Math.max(...stateFileBytes) },
      appWriteBytesPerOp: writeBytesSummary(writeBytes),
      peakDisk: peak,
    };
  } finally {
    if (!closed) await session.close();
  }
}

async function benchDrain(
  driver: Driver,
  base: ScanState,
  root: string,
  warmup: number,
  rounds: number,
): Promise<ScenarioResult> {
  if (driver.api !== "2a-store") {
    return NA(
      driver.api === "legacy"
        ? "P1 legacy storage exposes no drain/exit barrier API"
        : "candidate does not export openStateStore yet; drain is N/A",
    );
  }
  const scenarioRoot = await ensureDir(under(root, join(root, "drain")));
  const dir = join(scenarioRoot, "state");
  await setupBase(driver, dir, base);
  const session = await driver.open(dir);
  let closed = false;
  try {
    if (!session.save) return NA("candidate openStateStore exposes no save method for queued writes");
    if (!session.drain) return NA("candidate openStateStore exposes no drain method");
    const queued = Array.from({ length: DRAIN_QUEUED_WRITES }, (unused, index) =>
      applyDelta(base, 8 * (index + 1)),
    );
    const expectedLast = summaryOf(queued[queued.length - 1]!);
    const times: number[] = [];
    const writeBytes: number[] = [];
    let stateFileBytes = -1;
    for (let round = 0; round < warmup + rounds; round += 1) {
      const states = queued.map((state) => structuredClone(state));
      const previousSeq = await readStoreSeq(dir);
      const counted = await runCounted(async () => {
        const started = performance.now();
        const pending: Promise<unknown>[] = [];
        for (const state of states) pending.push(Promise.resolve(session.save!(state)));
        const drained = await session.drain!();
        if (drained && typeof drained === "object" && "drained" in drained) {
          assert.equal((drained as { drained?: boolean }).drained, true, "drain: store reported not drained");
        }
        await Promise.all(pending);
        return performance.now() - started;
      });
      const persisted = await readPersisted(dir, expectedLast, "drain");
      const nextSeq = await readStoreSeq(dir);
      if (previousSeq !== null && nextSeq !== null) {
        assert.equal(
          nextSeq,
          previousSeq + DRAIN_QUEUED_WRITES,
          "drain: queued commits did not all advance the commit sequence",
        );
      }
      if (stateFileBytes < 0) stateFileBytes = persisted.bytes;
      else assert.equal(persisted.bytes, stateFileBytes, "drain: state file size changed between samples");
      writeBytes.push(counted.bytes);
      if (round >= warmup) times.push(counted.result);
    }
    await session.close();
    closed = true;
    const { state: reloaded } = await driver.loadCold(dir);
    assert.deepEqual(summaryOf(reloaded), expectedLast, "drain: reload summary mismatch");
    const peakRoot = await ensureDir(under(root, join(root, "drain-peak")));
    const peakDir = join(peakRoot, "state");
    await setupBase(driver, peakDir, base);
    const peakSession = await driver.open(peakDir);
    let peak: Record<string, unknown>;
    try {
      assert.ok(peakSession.save && peakSession.drain, "drain: peak probe API missing");
      const peakStates = queued.map((state) => structuredClone(state));
      peak = await measurePeak(peakRoot, async () => {
        const pending: Promise<unknown>[] = [];
        for (const state of peakStates) pending.push(Promise.resolve(peakSession.save!(state)));
        await peakSession.drain!();
        await Promise.all(pending);
      });
      await readPersisted(peakDir, expectedLast, "drain-peak");
    } finally {
      await peakSession.close();
    }
    return {
      status: "measured",
      rounds,
      queuedWrites: DRAIN_QUEUED_WRITES,
      ms: stats(times),
      stateFileBytes,
      appWriteBytesPerOp: writeBytesSummary(writeBytes),
      peakDisk: peak,
    };
  } finally {
    if (!closed) await session.close();
  }
}

async function benchBackup(
  driver: Driver,
  base: ScanState,
  baseSummary: StateSummary,
  root: string,
): Promise<ScenarioResult> {
  const storage = driver.storage;
  if (driver.api !== "2a-store" || !storage) {
    return NA(
      driver.api === "legacy"
        ? "P1 legacy storage exposes no backup API"
        : "candidate does not export openStateStore yet; backup is N/A",
    );
  }
  if (typeof storage.acquireWriteFence !== "function") {
    return NA("candidate storage exposes no acquireWriteFence; one-time adoption backup cannot be exercised");
  }
  const scenarioRoot = await ensureDir(under(root, join(root, "backup")));
  const dir = join(scenarioRoot, "state");
  const originalBytes = await writeLegacyState(dir, base);
  const fence = await createWriteFence(driver, scenarioRoot, dir);
  const counted = await runCounted(async () => {
    const { ms } = await measure(async () => {
      const opened = await storage.openStateStore(dir, { fence });
      try {
        assert.ok(opened.state, "backup: adoption returned no state");
        assert.equal(opened.mode, "read-write", "backup: adoption did not open read-write");
        assert.deepEqual(summaryOf(opened.state), baseSummary, "backup: adopted state summary mismatch");
      } finally {
        if (typeof opened.store?.close === "function") await opened.store.close();
      }
    });
    return ms;
  });
  const backupBuffers = await collectBackupStates(join(dir, ".agent-usage-backups"));
  assert.ok(backupBuffers.length >= 1, "backup: no one-time backup state found");
  assert.ok(
    backupBuffers.some((buffer) => buffer.equals(originalBytes)),
    "backup: backup bytes differ from the original v13 state",
  );
  if (typeof storage.inspectStore === "function") {
    const inspected = storage.inspectStore(join(dir), "local");
    assert.equal(inspected.verified, true, "backup: adopted store is not verified");
    assert.equal(inspected.origin, "adopted", "backup: store origin is not adopted");
    assert.equal(inspected.seq, 1, "backup: adoption did not establish the initial commit sequence");
  }
  const peakRoot = await ensureDir(under(root, join(root, "backup-peak")));
  const peakDir = join(peakRoot, "state");
  await writeLegacyState(peakDir, base);
  const peakFence = await createWriteFence(driver, peakRoot, peakDir);
  let peak: Record<string, unknown>;
  peak = await measurePeak(peakRoot, async () => {
    const opened = await storage.openStateStore(peakDir, { fence: peakFence });
    if (typeof opened.store?.close === "function") await opened.store.close();
  });
  return {
    status: "measured",
    boundary: "legacy v13 adoption with write fence: one-time backup + verify copy + manifest (includes lock/validation)",
    runs: 1,
    singleMs: round4(counted.result),
    payloadBytes: originalBytes.length,
    stateFileBytes: (await fsp.stat(join(dir, "state.json"))).size,
    appWriteBytes: counted.bytes,
    backupVerified: true,
    backupStates: backupBuffers.length,
    peakDisk: peak,
    note: "one-time backup timing is a single run; peak probe uses a separate isolated one-shot adoption",
  };
}

async function benchRestore(
  driver: Driver,
  base: ScanState,
  baseSummary: StateSummary,
  root: string,
  warmup: number,
  rounds: number,
): Promise<ScenarioResult> {
  const storage = driver.storage;
  if (driver.api !== "2a-store" || !storage) {
    return NA(
      driver.api === "legacy"
        ? "P1 legacy storage exposes no verified restore API"
        : "candidate does not export openStateStore yet; restore is N/A",
    );
  }
  if (typeof storage.acquireWriteFence !== "function") {
    return NA("candidate storage exposes no acquireWriteFence; verified backup restore cannot be exercised");
  }
  const scenarioRoot = await ensureDir(under(root, join(root, "restore")));
  const sourceDir = join(scenarioRoot, "state");
  const originalBytes = await writeLegacyState(sourceDir, base);
  const fence = await createWriteFence(driver, scenarioRoot, sourceDir);
  const adopted = await storage.openStateStore(sourceDir, { fence });
  if (typeof adopted.store?.close === "function") await adopted.store.close();
  const backupBytes = (await collectBackupStates(join(sourceDir, ".agent-usage-backups"))).find((buffer) =>
    buffer.equals(originalBytes),
  );
  assert.ok(backupBytes, "restore: matching one-time backup state not found");
  const payloadBytes = backupBytes.length;
  const times: number[] = [];
  const writeBytes: number[] = [];
  for (let round = 0; round < warmup + rounds; round += 1) {
    const target = await ensureDir(join(scenarioRoot, `target-${round}`));
    const counted = await runCounted(async (): Promise<{ ms: number; state: ScanState | null; mode: string }> => {
      const started = performance.now();
      await fsp.writeFile(join(target, "state.json"), backupBytes, { mode: 0o600 });
      const restored = await storage.openStateStore(target, { readOnly: true });
      try {
        const elapsed = performance.now() - started;
        return { ms: elapsed, state: restored.state, mode: restored.mode };
      } finally {
        if (typeof restored.store?.close === "function") await restored.store.close();
      }
    });
    assert.notEqual(counted.result.mode, "unavailable", "restore: reopened state is unavailable");
    assert.ok(counted.result.state, "restore: reopened state is missing");
    assert.deepEqual(summaryOf(counted.result.state), baseSummary, "restore: restored summary mismatch");
    const restoredBytes = (await fsp.stat(join(target, "state.json"))).size;
    assert.equal(restoredBytes, payloadBytes, "restore: restored state bytes differ from backup");
    writeBytes.push(counted.bytes);
    if (round >= warmup) times.push(counted.result.ms);
    await fsp.rm(target, { recursive: true, force: true });
  }
  const peakRoot = await ensureDir(under(root, join(root, "restore-peak")));
  const peakSource = join(peakRoot, "state");
  await writeLegacyState(peakSource, base);
  const peakFence = await createWriteFence(driver, peakRoot, peakSource);
  const peakAdopted = await storage.openStateStore(peakSource, { fence: peakFence });
  if (typeof peakAdopted.store?.close === "function") await peakAdopted.store.close();
  const peakTarget = await ensureDir(join(peakRoot, "target"));
  let peak: Record<string, unknown>;
  peak = await measurePeak(peakRoot, async () => {
    await fsp.writeFile(join(peakTarget, "state.json"), backupBytes, { mode: 0o600 });
    const restored = await storage.openStateStore(peakTarget, { readOnly: true });
    assert.ok(restored.state, "restore-peak: restored state is missing");
    assert.deepEqual(summaryOf(restored.state), baseSummary, "restore-peak: restored summary mismatch");
    if (typeof restored.store?.close === "function") await restored.store.close();
  });
  return {
    status: "measured",
    boundary:
      "copy one-time backup state.json into a fresh isolated directory, then read-only openStateStore validation (no restore-from-backup API exists)",
    rounds,
    ms: stats(times),
    payloadBytes,
    stateFileBytes: payloadBytes,
    appWriteBytesPerOp: writeBytesSummary(writeBytes),
    peakDisk: peak,
  };
}

interface CliOptions {
  p1?: string;
  candidate: string;
  smoke: boolean;
  out?: string;
  order: "AB" | "BA";
}

const USAGE = `Usage: tsx scripts/bench-storage.ts [options]
  --p1 <path>         Explicit frozen P1 reference root (read-only) for baseline comparison
  --candidate <path>  Candidate repository root (default: this repository)
  --order <AB|BA>     Execution order: AB = P1 baseline then candidate (default), BA = candidate then P1
  --smoke             Reduced warmup/samples for wiring self-test; not comparable to full runs
  --out <file>        Write the JSON report to a file instead of stdout
`;

function parseCli(argv: string[]): CliOptions {
  let p1: string | undefined;
  let candidate = dirname(dirname(fileURLToPath(import.meta.url)));
  let smoke = false;
  let out: string | undefined;
  let order: "AB" | "BA" = "AB";
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--p1") {
      p1 = argv[index + 1];
      assert.ok(p1, "--p1 requires a path");
      index += 1;
    } else if (arg === "--candidate") {
      candidate = argv[index + 1] ?? "";
      assert.ok(candidate, "--candidate requires a path");
      index += 1;
    } else if (arg === "--smoke") {
      smoke = true;
    } else if (arg === "--order") {
      const value = argv[index + 1];
      assert.ok(value === "AB" || value === "BA", "--order must be AB or BA");
      order = value;
      index += 1;
    } else if (arg === "--out") {
      out = argv[index + 1];
      assert.ok(out, "--out requires a path");
      index += 1;
    } else if (arg === "--help" || arg === "-h") {
      process.stdout.write(USAGE);
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return { p1, candidate, smoke, out, order };
}

async function isolateProcessEnv(tempRoot: string): Promise<() => void> {
  const saved = new Map<string, string | undefined>();
  for (const key of [...ENV_KEYS, "npm_config_offline", "npm_config_update_notifier"]) {
    saved.set(key, process.env[key]);
  }
  const envPaths: Record<string, string> = {
    HOME: join(tempRoot, "home"),
    TMPDIR: join(tempRoot, "tmp"),
    PASEO_HOME: join(tempRoot, "paseo-home"),
    XDG_DATA_HOME: join(tempRoot, "xdg-data"),
    CLAUDE_CONFIG_DIR: join(tempRoot, "claude-config"),
    CODEX_HOME: join(tempRoot, "codex-home"),
    CODEBUDDY_CONFIG_DIR: join(tempRoot, "codebuddy-config"),
    PI_CODING_AGENT_DIR: join(tempRoot, "pi-agent"),
    PI_CODING_AGENT_SESSION_DIR: join(tempRoot, "pi-session"),
  };
  for (const [key, value] of Object.entries(envPaths)) {
    await fsp.mkdir(value, { recursive: true, mode: 0o700 });
    process.env[key] = value;
  }
  process.env.npm_config_offline = "true";
  process.env.npm_config_update_notifier = "false";
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function redactError(error: unknown): string {
  const name = error instanceof Error ? error.name : "Error";
  const raw = error instanceof Error ? error.message : String(error);
  const redacted = raw.replace(/(^|[\s("'`])\/[^\s"'`)]+/g, "$1<path>");
  return `${name}: ${redacted}`;
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2));
  selfCheck();
  const warmup = options.smoke ? SMOKE_WARMUP : FULL_WARMUP;
  const rounds = options.smoke ? SMOKE_ROUNDS : FULL_ROUNDS;
  const originalConsole = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  let restoreEnv: (() => void) | undefined;
  let restoreWriteCounter: (() => void) | undefined;
  const tempRoot = await fsp.mkdtemp(join(tmpdir(), "agent-usage-bench-storage-"));
  try {
    restoreEnv = await isolateProcessEnv(tempRoot);
    restoreWriteCounter = installWriteCounter();
    mock.timers.enable({ apis: ["Date"], now: FIXED_NOW_MS });

    const base = buildBaseState();
    const baseSummary = summaryOf(base);
    const basePayloadBytes = Buffer.byteLength(JSON.stringify(base), "utf8");
    assert.equal(baseSummary.bucketKeys, 8502, "fixture bucket count drifted");

    const candidate = await createDriver(options.candidate, "candidate", false);
    const baseline = options.p1 ? await createDriver(options.p1, "baselineP1", true) : null;

    const runSide = async (
      driver: Driver,
      sideRoot: string,
      label: string,
    ): Promise<Record<string, unknown>> => {
      const root = await ensureDir(under(tempRoot, sideRoot));
      const scenarios: Record<string, ScenarioResult> = {
        coldLoad: await benchColdLoad(driver, base, baseSummary, root, warmup, rounds),
        serialization: await benchSerialization(base, warmup, rounds),
        checkpoint: await benchPersist(driver, "checkpoint", base, CHECKPOINT_DELTA_CALLS, root, warmup, rounds),
        save: await benchPersist(driver, "save", base, SAVE_DELTA_CALLS, root, warmup, rounds),
        drain: await benchDrain(driver, base, root, warmup, rounds),
        backup: await benchBackup(driver, base, baseSummary, root),
        restore: await benchRestore(driver, base, baseSummary, root, warmup, rounds),
      };
      return { label, api: driver.api, scenarios };
    };

    const executionOrder: string[] = [];
    const runBaseline = async (): Promise<Record<string, unknown>> => {
      executionOrder.push("baselineP1");
      return await runSide(baseline!, join(tempRoot, "baseline-p1"), "baselineP1");
    };
    const runCandidate = async (): Promise<Record<string, unknown>> => {
      executionOrder.push("candidate");
      return await runSide(candidate, join(tempRoot, "candidate"), "candidate");
    };
    let candidateResult: Record<string, unknown>;
    let baselineResult: Record<string, unknown>;
    if (!baseline) {
      candidateResult = await runCandidate();
      baselineResult = { label: "baselineP1", status: "N/A", reason: "no --p1 path provided" };
    } else if (options.order === "BA") {
      candidateResult = await runCandidate();
      baselineResult = await runBaseline();
    } else {
      baselineResult = await runBaseline();
      candidateResult = await runCandidate();
    }

    const result = {
      meta: {
        schema: 1,
        fixedNow: FIXED_NOW_ISO,
        timezone: "Asia/Shanghai",
        smoke: options.smoke,
        comparable: !options.smoke,
        warmup,
        rounds,
        order: options.order,
        executionOrder,
        interpolation: "sorted (n-1)*p linear interpolation for p50/p95, rounded to 4 decimals",
        fixture: {
          stateVersion: 13,
          bucketKeys: baseSummary.bucketKeys,
          bucketRequests: baseSummary.bucketRequests,
          sessionKeys: baseSummary.sessionKeys,
          sessionRequests: baseSummary.sessionRequests,
          recentRecords: baseSummary.recentRecords,
          activeFiles: baseSummary.activeFiles,
          archiveFiles: baseSummary.archiveFiles,
          agyConversations: baseSummary.agyConversations,
          hosts: baseSummary.hosts,
          payloadBytes: basePayloadBytes,
          checkpointDeltaCalls: CHECKPOINT_DELTA_CALLS,
          saveDeltaCalls: SAVE_DELTA_CALLS,
          drainQueuedWrites: DRAIN_QUEUED_WRITES,
        },
        isolation: {
          envIsolated: true,
          allScenarioDirsUnderTempRoot: true,
          p1ReadOnly: true,
          childProcessesSpawned: 0,
        },
      },
      sides: {
        baselineP1: baselineResult,
        candidate: candidateResult,
      },
      limitations: [
        "Synthetic v13 state only; no real user state, logs, credentials, SSH, network, service, projection, or collector rebuild is invoked.",
        "The explicit --p1 reference is imported read-only; all writes stay under isolated temporary directories and are removed on exit.",
        "P1 has no drain, backup, or verified restore API; those scenarios are N/A for baseline and are never reported as zero.",
        "Candidate 2A scenarios use server/scan/storage.ts openStateStore/saveState/drain; checkpoint and normal save share the commit path and differ only by the commit op label.",
        "Candidate one-time backup is measured through legacy v13 adoption with an externally issued write fence (backup + verify copy + manifest), not a standalone backup API.",
        "Candidate restore copies the verified one-time backup state.json into an isolated directory and reopens it read-only for validation; there is no restore-from-backup API and no adoption/write setup is included.",
        "Candidate storage requires a write fence for adopted stores; fresh installs created by the protocol are writable without one, as exercised by the save/checkpoint/drain fixtures.",
        "Scenario fixtures that cannot run for a side are reported as N/A with a reason; N/A is never treated as zero.",
        "Smoke mode uses reduced warmup/rounds and is a wiring/assertion self-test, not a comparable performance result.",
        "Peak disk is measured on a separate one-shot probe via fs write/rename boundary directory walks plus setImmediate sampling, not a kernel high-water mark.",
        "App write bytes are observed through node:fs and node:fs.promises wrappers plus state file size; uninstrumented write paths would be undercounted.",
        "Cold load for 2A store includes open/lock/validate/close; legacy cold load is loadState read+sanitize.",
        "Serialization covers JSON.stringify only; restore timing includes writing backup bytes plus read-only reopen/validation.",
      ],
    };
    if (options.out) {
      await fsp.writeFile(options.out, JSON.stringify(result, null, 2) + "\n", { mode: 0o600 });
    } else {
      originalConsole.log(JSON.stringify(result, null, 2));
    }
  } finally {
    mock.timers.reset();
    restoreWriteCounter?.();
    restoreEnv?.();
    await fsp.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
    console.log = originalConsole.log;
    console.warn = originalConsole.warn;
    console.error = originalConsole.error;
  }
}

void main().catch((error: unknown) => {
  process.stderr.write(`${redactError(error)}\n`);
  process.exitCode = 1;
});
