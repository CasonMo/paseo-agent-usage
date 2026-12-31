import { createHash } from "node:crypto";
import { posix } from "node:path";
import type {
  RemoteIdentity,
  RemoteLedgerEntry,
  RemotePullOutcome,
  RemoteResolutionOutcome,
  RemoteVerifyInfo,
} from "./storage";

const HEX64 = /^[0-9a-f]{64}$/;
const OP_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/;
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const BATCH_PATTERN = /^[A-Za-z0-9_.-]{1,120}$/;
const DEFAULT_CACHE_DIR = "~/.cache/agent-usage-plugin";
const CONTROL = /[\u0000-\u001f\u007f]/;

export interface NormalizedRemoteIdentity {
  target: string;
  port: number;
  cacheDir: string;
}

export interface CleanRemoteVerify {
  targetId: string;
  remoteTargetId: string;
  verified: boolean;
  hasState: boolean;
  fresh: boolean;
  generation: string | null;
  seq: number;
  lastOp: string | null;
  stateBytes: number;
  stateSha256: string | null;
  pending: boolean;
  errorCode: string | null;
}

export interface CleanRemoteCommit {
  generation: string;
  seq: number;
  batchId: string;
  op: string | null;
  stateBytes: number;
  stateSha256: string;
  targetId: string;
}

export interface RemoteStepResult {
  outcome: RemoteResolutionOutcome;
  entry: RemoteLedgerEntry;
  clearLive: boolean;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validText(value: unknown, max = 200): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value);
}

function validHex(value: unknown): value is string {
  return typeof value === "string" && HEX64.test(value);
}

function validOp(value: unknown): value is string {
  return typeof value === "string" && OP_PATTERN.test(value);
}

function validId(value: unknown): value is string {
  return typeof value === "string" && ID_PATTERN.test(value);
}

function validCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function normalizeCacheDir(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return DEFAULT_CACHE_DIR;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return DEFAULT_CACHE_DIR;
  if (CONTROL.test(value)) return null;
  if (value === "~" || value === "~/") return "~";
  if (value.startsWith("~/")) {
    const marker = "/__agent_usage_home__";
    const normalized = posix.normalize(`${marker}/${value.slice(2)}`);
    if (normalized !== marker && !normalized.startsWith(`${marker}/`)) return null;
    return normalized === marker ? "~" : `~${normalized.slice(marker.length)}`;
  }
  if (value.startsWith("~") || !value.startsWith("/")) return null;
  const normalized = posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : "/";
}

export function normalizeRemoteIdentity(identity: RemoteIdentity): NormalizedRemoteIdentity | null {
  if (!isPlainObject(identity)) return null;
  if (typeof identity.target !== "string") return null;
  const rawTarget = identity.target.trim();
  if (!rawTarget || rawTarget.startsWith("-") || /\s/.test(rawTarget) || CONTROL.test(rawTarget)) return null;
  const at = rawTarget.lastIndexOf("@");
  if (at === 0) return null;
  const target = at > 0 ? `${rawTarget.slice(0, at)}@${rawTarget.slice(at + 1).toLowerCase()}` : rawTarget.toLowerCase();
  const rawPort = identity.port ?? null;
  let port = 22;
  if (rawPort !== null) {
    if (typeof rawPort !== "number" || !Number.isSafeInteger(rawPort) || rawPort < 1 || rawPort > 65535) return null;
    port = rawPort;
  }
  const cacheDir = normalizeCacheDir(identity.cacheDir);
  if (!cacheDir) return null;
  return { target, port, cacheDir };
}

export function identityIdOf(identity: NormalizedRemoteIdentity): string {
  return createHash("sha256")
    .update(JSON.stringify(["agent-usage-remote-v2", identity.target, identity.port, identity.cacheDir]))
    .digest("hex");
}

function parseEntry(key: string, raw: unknown): RemoteLedgerEntry | null {
  if (!isPlainObject(raw)) return null;
  if (!validHex(key) || raw.identityId !== key) return null;
  if (!validText(raw.hostName)) return null;
  if (!validText(raw.target, 255) || /\s/.test(raw.target) || raw.target.startsWith("-")) return null;
  if (!Number.isSafeInteger(raw.port) || (raw.port as number) < 1 || (raw.port as number) > 65535) return null;
  if (raw.remoteTargetId !== null && !validHex(raw.remoteTargetId)) return null;
  if (raw.generation !== null && !validId(raw.generation)) return null;
  if (!validCount(raw.lastSeq) || !validCount(raw.lastBytes)) return null;
  if (raw.lastSha256 !== null && !validHex(raw.lastSha256)) return null;
  if (raw.lastOp !== null && !validOp(raw.lastOp)) return null;
  if (raw.state !== "idle" && raw.state !== "unknown") return null;
  const pendingRaw = raw.pending;
  let pending: RemoteLedgerEntry["pending"] = null;
  if (pendingRaw !== null) {
    if (!isPlainObject(pendingRaw)) return null;
    if (!validOp(pendingRaw.op) || !validCount(pendingRaw.baseSeq) || !validCount(pendingRaw.baseBytes)) return null;
    if (!Number.isSafeInteger(pendingRaw.startedAt) || (pendingRaw.startedAt as number) < 0) return null;
    if (pendingRaw.baseGeneration !== null && !validId(pendingRaw.baseGeneration)) return null;
    if (pendingRaw.baseSha256 !== null && !validHex(pendingRaw.baseSha256)) return null;
    pending = {
      op: pendingRaw.op,
      baseSeq: pendingRaw.baseSeq as number,
      baseGeneration: pendingRaw.baseGeneration as string | null,
      baseSha256: pendingRaw.baseSha256 as string | null,
      baseBytes: pendingRaw.baseBytes as number,
      startedAt: pendingRaw.startedAt as number,
    };
  }
  const lastSeq = raw.lastSeq as number;
  const lastBytes = raw.lastBytes as number;
  const bound = lastSeq > 0;
  if ((raw.generation !== null) !== bound) return null;
  if ((raw.lastSha256 !== null) !== bound) return null;
  if (bound ? lastBytes <= 0 || raw.remoteTargetId === null : lastBytes !== 0) return null;
  if (raw.state === "idle" ? pending !== null : pending === null) return null;
  if (pending) {
    if (
      pending.baseSeq !== lastSeq ||
      pending.baseGeneration !== raw.generation ||
      pending.baseSha256 !== raw.lastSha256 ||
      pending.baseBytes !== lastBytes
    ) {
      return null;
    }
    if (!bound && raw.lastOp !== null) return null;
  }
  return {
    identityId: key,
    hostName: raw.hostName as string,
    target: raw.target,
    port: raw.port as number,
    remoteTargetId: raw.remoteTargetId as string | null,
    generation: raw.generation as string | null,
    lastSeq,
    lastBytes,
    lastSha256: raw.lastSha256 as string | null,
    lastOp: raw.lastOp as string | null,
    state: raw.state,
    pending,
  };
}

export function parseRemoteLedger(raw: unknown): { v: 1; entries: Record<string, RemoteLedgerEntry> } | null {
  if (!isPlainObject(raw) || raw.v !== 1 || !isPlainObject(raw.entries)) return null;
  const entries: Record<string, RemoteLedgerEntry> = {};
  for (const [key, value] of Object.entries(raw.entries)) {
    const entry = parseEntry(key, value);
    if (!entry) return null;
    entries[key] = entry;
  }
  return { v: 1, entries };
}

export function parseRemoteVerify(verify: RemoteVerifyInfo): CleanRemoteVerify | null {
  if (!isPlainObject(verify)) return null;
  const raw = verify as unknown as Record<string, unknown>;
  if (!validHex(raw.targetId) || !validHex(raw.remoteTargetId) || raw.targetId !== raw.remoteTargetId) return null;
  if (
    typeof raw.verified !== "boolean" ||
    typeof raw.hasState !== "boolean" ||
    typeof raw.fresh !== "boolean" ||
    typeof raw.pending !== "boolean"
  ) {
    return null;
  }
  if (raw.errorCode !== null && typeof raw.errorCode !== "string") return null;
  if (raw.generation !== null && !validId(raw.generation)) return null;
  if (!validCount(raw.seq) || !validCount(raw.stateBytes)) return null;
  if (raw.lastOp !== null && !validOp(raw.lastOp)) return null;
  if (raw.stateSha256 !== null && !validHex(raw.stateSha256)) return null;
  if (raw.hasState) {
    if (raw.fresh || raw.verified !== true) return null;
    if (raw.generation === null || raw.seq < 1 || raw.stateBytes < 1 || raw.stateSha256 === null) return null;
  } else {
    if (!raw.fresh) return null;
    if (raw.generation !== null || raw.seq !== 0 || raw.stateBytes !== 0 || raw.stateSha256 !== null || raw.lastOp !== null) {
      return null;
    }
  }
  return {
    targetId: raw.targetId,
    remoteTargetId: raw.remoteTargetId,
    verified: raw.verified,
    hasState: raw.hasState,
    fresh: raw.fresh,
    generation: raw.generation as string | null,
    seq: raw.seq,
    lastOp: raw.lastOp as string | null,
    stateBytes: raw.stateBytes,
    stateSha256: raw.stateSha256 as string | null,
    pending: raw.pending,
    errorCode: raw.errorCode as string | null,
  };
}

export function parseRemoteCommit(raw: unknown): CleanRemoteCommit | null {
  if (!isPlainObject(raw)) return null;
  if (!validId(raw.generation)) return null;
  if (!Number.isSafeInteger(raw.seq) || (raw.seq as number) < 1) return null;
  if (typeof raw.batchId !== "string" || !BATCH_PATTERN.test(raw.batchId)) return null;
  if (raw.op !== null && !validOp(raw.op)) return null;
  if (!Number.isSafeInteger(raw.stateBytes) || (raw.stateBytes as number) < 1) return null;
  if (!validHex(raw.stateSha256) || !validHex(raw.targetId)) return null;
  return {
    generation: raw.generation,
    seq: raw.seq as number,
    batchId: raw.batchId,
    op: raw.op as string | null,
    stateBytes: raw.stateBytes as number,
    stateSha256: raw.stateSha256,
    targetId: raw.targetId,
  };
}

export function applyRemoteOutcome(entry: RemoteLedgerEntry, outcome: RemotePullOutcome, live: boolean): RemoteStepResult {
  const pending = entry.pending;
  if (!pending || entry.state !== "unknown") return { outcome: "unknown", entry, clearLive: false };
  if (!isPlainObject(outcome)) return { outcome: "unknown", entry, clearLive: true };
  const raw = outcome as unknown as Record<string, unknown>;
  if (typeof raw.op !== "string" || raw.op !== pending.op) return { outcome: "unknown", entry, clearLive: false };
  if (raw.ok !== true || raw.commit === null || raw.commit === undefined) return { outcome: "unknown", entry, clearLive: true };
  const commit = parseRemoteCommit(raw.commit);
  if (!commit || commit.op !== pending.op) return { outcome: "unknown", entry, clearLive: true };
  if (entry.generation !== null && commit.generation !== entry.generation) return { outcome: "unknown", entry, clearLive: true };
  if (entry.remoteTargetId !== null && commit.targetId !== entry.remoteTargetId) {
    return { outcome: "unknown", entry, clearLive: true };
  }
  if (commit.seq < pending.baseSeq) return { outcome: "unknown", entry, clearLive: true };
  if (commit.seq === pending.baseSeq) {
    if (
      commit.generation !== pending.baseGeneration ||
      commit.stateSha256 !== pending.baseSha256 ||
      commit.stateBytes !== pending.baseBytes
    ) {
      return { outcome: "unknown", entry, clearLive: true };
    }
    if (!live) return { outcome: "unknown", entry, clearLive: true };
    return {
      outcome: "no-new",
      entry: { ...entry, remoteTargetId: entry.remoteTargetId ?? commit.targetId, pending: null, state: "idle" },
      clearLive: true,
    };
  }
  if (!live) return { outcome: "unknown", entry, clearLive: true };
  return {
    outcome: "has-new",
    entry: {
      ...entry,
      remoteTargetId: entry.remoteTargetId ?? commit.targetId,
      generation: commit.generation,
      lastSeq: commit.seq,
      lastBytes: commit.stateBytes,
      lastSha256: commit.stateSha256,
      lastOp: commit.op,
      pending: null,
      state: "idle",
    },
    clearLive: true,
  };
}

export function applyRemoteVerify(entry: RemoteLedgerEntry, verify: CleanRemoteVerify): RemoteStepResult {
  const pending = entry.pending;
  if (!pending || entry.state !== "unknown") return { outcome: "unknown", entry, clearLive: false };
  if (verify.pending || verify.errorCode !== null) return { outcome: "unknown", entry, clearLive: false };
  if (entry.remoteTargetId !== null && verify.remoteTargetId !== entry.remoteTargetId) {
    return { outcome: "unknown", entry, clearLive: false };
  }
  if (verify.seq < pending.baseSeq) return { outcome: "unknown", entry, clearLive: false };
  const baseEmpty =
    pending.baseSeq === 0 &&
    pending.baseGeneration === null &&
    pending.baseSha256 === null &&
    pending.baseBytes === 0;
  if (!verify.hasState) {
    if (!verify.fresh || !baseEmpty) return { outcome: "unknown", entry, clearLive: false };
    return {
      outcome: "no-new",
      entry: {
        ...entry,
        remoteTargetId: entry.remoteTargetId ?? verify.remoteTargetId,
        generation: null,
        lastSeq: 0,
        lastBytes: 0,
        lastSha256: null,
        lastOp: null,
        pending: null,
        state: "idle",
      },
      clearLive: true,
    };
  }
  if (verify.fresh) return { outcome: "unknown", entry, clearLive: false };
  if (verify.seq === pending.baseSeq) {
    if (
      verify.generation === null ||
      verify.generation !== pending.baseGeneration ||
      verify.stateSha256 !== pending.baseSha256 ||
      verify.stateBytes !== pending.baseBytes ||
      verify.lastOp !== entry.lastOp
    ) {
      return { outcome: "unknown", entry, clearLive: false };
    }
    return {
      outcome: "no-new",
      entry: {
        ...entry,
        remoteTargetId: entry.remoteTargetId ?? verify.remoteTargetId,
        lastSeq: verify.seq,
        lastBytes: verify.stateBytes,
        lastSha256: verify.stateSha256,
        lastOp: verify.lastOp,
        pending: null,
        state: "idle",
      },
      clearLive: true,
    };
  }
  if (entry.generation !== null && verify.generation !== entry.generation) {
    return { outcome: "unknown", entry, clearLive: false };
  }
  if (pending.baseGeneration !== null && verify.generation !== pending.baseGeneration) {
    return { outcome: "unknown", entry, clearLive: false };
  }
  return {
    outcome: "has-new",
    entry: {
      ...entry,
      remoteTargetId: entry.remoteTargetId ?? verify.remoteTargetId,
      generation: verify.generation,
      lastSeq: verify.seq,
      lastBytes: verify.stateBytes,
      lastSha256: verify.stateSha256,
      lastOp: verify.lastOp,
      pending: null,
      state: "idle",
    },
    clearLive: true,
  };
}

export function hasUnresolvedRemoteFor(
  entries: Record<string, RemoteLedgerEntry>,
  identityId: string,
  identity: NormalizedRemoteIdentity,
): boolean {
  for (const [key, entry] of Object.entries(entries)) {
    if (key === identityId) continue;
    if (entry.state !== "unknown" || entry.pending === null) continue;
    if (entry.target === identity.target && entry.port === identity.port) return true;
  }
  return false;
}

export function findRemoteEntryByTarget(
  entries: Record<string, RemoteLedgerEntry>,
  identity: NormalizedRemoteIdentity,
  remoteTargetId: string,
): RemoteLedgerEntry | null {
  const matches = Object.values(entries).filter(
    (entry) =>
      entry.state === "unknown" &&
      entry.pending !== null &&
      entry.target === identity.target &&
      entry.port === identity.port &&
      entry.remoteTargetId === remoteTargetId,
  );
  return matches.length === 1 ? matches[0] : null;
}

const liveOps = new WeakMap<object, Set<string>>();

function liveKey(identityId: string, op: string): string {
  return `${identityId}:${op}`;
}

export function markRemoteOpLive(rt: object, identityId: string, op: string): void {
  let set = liveOps.get(rt);
  if (!set) {
    set = new Set<string>();
    liveOps.set(rt, set);
  }
  set.add(liveKey(identityId, op));
}

export function isRemoteOpLive(rt: object, identityId: string, op: string): boolean {
  return liveOps.get(rt)?.has(liveKey(identityId, op)) === true;
}

export function clearRemoteOpLive(rt: object, identityId: string, op: string): void {
  liveOps.get(rt)?.delete(liveKey(identityId, op));
}
