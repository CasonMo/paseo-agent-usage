/**
 * Single storage entry for ScanState v13 and the local config batch.
 *
 * Invariants:
 * - A store directory has at most one writer at a time (exclusive lock file).
 * - Existing data is never opened as an implicit empty/fresh store.
 * - Commits persist a pending record before replacing files and a manifest after.
 * - Legacy or recovered stores need an externally issued write fence; without it
 *   they open read-only. Fresh installs created by this protocol stay writable.
 * - On-disk bytes are validated with validateV13 and adopted without sanitizing.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import { promises as fsp } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { emptyState, pruneSessions, type ScanState } from "./state";
import { validateV13 } from "./validate-v13";
import {
  applyRemoteOutcome,
  applyRemoteVerify,
  clearRemoteOpLive,
  findRemoteEntryByTarget,
  hasUnresolvedRemoteFor,
  identityIdOf,
  isRemoteOpLive,
  markRemoteOpLive,
  normalizeRemoteIdentity,
  parseRemoteLedger,
  parseRemoteVerify,
} from "./remote-ledger";

const LOCK_FILE = ".agent-usage.lock";
const MANIFEST_FILE = ".agent-usage-manifest.json";
const PENDING_FILE = ".agent-usage-pending.json";
const REMOTE_FILE = ".agent-usage-remote.json";
const BACKUP_DIR = ".agent-usage-backups";
const FILES = { prefs: "prefs.json", hosts: "hosts.json", agents: "agents.json", state: "state.json" } as const;
type StoreFile = keyof typeof FILES;
const REPLACE_ORDER: readonly StoreFile[] = ["prefs", "hosts", "agents", "state"];
const LOCAL_FILES: readonly StoreFile[] = ["prefs", "hosts", "agents", "state"];
const REMOTE_FILES: readonly StoreFile[] = ["state"];

export type StorageErrorCode =
  | "path"
  | "symlink"
  | "permission"
  | "locked"
  | "fresh"
  | "version"
  | "corrupt"
  | "schema"
  | "read"
  | "write"
  | "batch"
  | "pending"
  | "recovery"
  | "fence"
  | "remote"
  | "unavailable";

const ERROR_TEXT: Record<StorageErrorCode, string> = {
  path: "Storage path is not an unambiguous directory",
  symlink: "Storage path or file is a symbolic link",
  permission: "Storage path permissions are not private",
  locked: "Storage directory is locked by another writer",
  fresh: "Existing storage history prevents opening as a fresh install",
  version: "State version is not supported",
  corrupt: "State file is corrupt or unreadable",
  schema: "State structure is invalid",
  read: "Storage read failed",
  write: "Storage write failed",
  batch: "Config and state do not form one committed batch",
  pending: "Storage has an unfinished commit that needs controlled recovery",
  recovery: "Storage recovery was rejected",
  fence: "External write isolation is not established",
  remote: "Remote write state is unknown",
  unavailable: "Storage is unavailable",
};

export class StorageError extends Error {
  readonly code: StorageErrorCode;
  constructor(code: StorageErrorCode, detail?: string) {
    super(detail ? `${ERROR_TEXT[code]} (${detail})` : ERROR_TEXT[code]);
    this.name = "StorageError";
    this.code = code;
  }
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const randomId = (): string => randomBytes(12).toString("hex");
const nowMs = (): number => Date.now();

export interface FileStamp {
  exists: boolean;
  bytes: number;
  sha256: string;
}

function stampOf(data: Buffer | null): FileStamp {
  if (data === null) return { exists: false, bytes: 0, sha256: "" };
  return { exists: true, bytes: data.length, sha256: sha256(data) };
}

function sameStamp(a: FileStamp, b: FileStamp): boolean {
  return a.exists === b.exists && a.bytes === b.bytes && a.sha256 === b.sha256;
}

export interface StoreManifest {
  v: 1;
  generation: string;
  seq: number;
  parentSeq: number | null;
  batchId: string;
  op: string | null;
  origin: "fresh" | "adopted";
  phase: "committed";
  createdAt: number;
  updatedAt: number;
  files: Partial<Record<StoreFile, FileStamp>>;
}

interface PendingFile {
  name: StoreFile;
  before: FileStamp;
  after: FileStamp;
  temp: string;
  prev: string | null;
}

interface PendingRecord {
  v: 1;
  generation: string;
  batchId: string;
  op: string | null;
  seq: number;
  parentSeq: number;
  parentBatchId: string | null;
  phase: "prepared";
  createdAt: number;
  files: PendingFile[];
  manifestAfter: StoreManifest;
}

export interface StorageInspection {
  targetId: string;
  kind: "local" | "remote";
  dirExists: boolean;
  fresh: boolean;
  hasState: boolean;
  version: number | null;
  stateBytes: number;
  stateSha256: string | null;
  verified: boolean;
  generation: string | null;
  seq: number;
  lastOp: string | null;
  origin: "fresh" | "adopted" | null;
  pending: boolean;
  pendingBatchId: string | null;
  errorCode: StorageErrorCode | null;
}

export interface WriteFence {
  readonly brand: symbol;
  check(): boolean;
}

const FENCE_BRAND = Symbol("agent-usage.write-fence");

interface GuardFile {
  v: 1;
  target: string;
  token: string;
  acquiredAt: number;
}

/**
 * Narrow capability obtained from an operator/host-owned guard file outside the
 * store directory. The guard file records the canonical target and a random token;
 * `check()` re-verifies it, so missing or stale isolation stops further commits.
 * A same-uid guard can be rewritten by the protected writer, so it is never
 * accepted as host isolation.
 */
export function acquireWriteFence(targetDir: string, guardPath: string): WriteFence {
  if (!isAbsolute(targetDir) || !isAbsolute(guardPath)) throw new StorageError("path");
  const target = canonicalTargetSync(targetDir);
  const targetStat = lstatOrNull(target);
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) throw new StorageError("fence");
  const guardEntry = lstatOrNull(guardPath);
  if (!guardEntry || guardEntry.isSymbolicLink() || !guardEntry.isFile()) throw new StorageError("fence");
  const guardReal = canonicalExistingSync(guardPath);
  if (!guardReal) throw new StorageError("fence");
  if (guardReal === target || guardReal.startsWith(target.endsWith("/") ? target : `${target}/`)) {
    throw new StorageError("fence");
  }
  const uid = currentEuid();
  if (uid === null) throw new StorageError("fence");
  const dirIsWritableByUs = (dir: fs.Stats, guardOwner: number): boolean => {
    if (dir.uid === uid) return (dir.mode & 0o200) !== 0;
    const groups = typeof process.getgroups === "function" ? process.getgroups() : [];
    const gid = typeof process.getgid === "function" ? process.getgid() : -1;
    const groupWritable = (dir.mode & 0o020) !== 0 && (dir.gid === gid || groups.includes(dir.gid));
    const stickyProtects = (dir.mode & 0o1000) !== 0 && dir.uid !== uid && guardOwner !== uid;
    if (groupWritable) return !stickyProtects;
    if ((dir.mode & 0o002) !== 0) return !stickyProtects;
    return false;
  };
  const guardDirectoryIsSafe = (owner: number): boolean => {
    let cursor = dirname(guardReal);
    while (true) {
      const stat = lstatOrNull(cursor);
      if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return false;
      if (dirIsWritableByUs(stat, owner)) return false;
      const parent = dirname(cursor);
      if (parent === cursor) return true;
      cursor = parent;
    }
  };
  const readGuard = (): { data: GuardFile; stat: fs.Stats } | null => {
    try {
      const stat = fs.lstatSync(guardReal);
      if (!stat.isFile() || stat.isSymbolicLink()) return null;
      if ((stat.mode & 0o022) !== 0) return null;
      if (stat.uid === uid) return null;
      if (!guardDirectoryIsSafe(stat.uid)) return null;
      const fd = fs.openSync(guardReal, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
      try {
        const current = fs.fstatSync(fd);
        if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino) return null;
        if (current.uid !== stat.uid || current.mode !== stat.mode) return null;
        const parsed = JSON.parse(fs.readFileSync(fd, "utf8")) as Partial<GuardFile>;
        if (
          !parsed ||
          parsed.v !== 1 ||
          typeof parsed.target !== "string" ||
          typeof parsed.token !== "string" ||
          parsed.token.length < 16
        ) {
          return null;
        }
        return {
          data: { v: 1, target: parsed.target, token: parsed.token, acquiredAt: Number(parsed.acquiredAt) || 0 },
          stat: current,
        };
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      return null;
    }
  };
  const initial = readGuard();
  if (!initial || initial.data.target !== target) throw new StorageError("fence");
  const tokenBytes = Buffer.from(initial.data.token, "utf8");
  const inode = { dev: initial.stat.dev, ino: initial.stat.ino };
  const targetInode = { dev: targetStat.dev, ino: targetStat.ino };
  let failed = false;
  const fence: WriteFence = {
    brand: FENCE_BRAND,
    check(): boolean {
      if (failed) return false;
      try {
        if (canonicalTargetSync(targetDir) !== target) {
          failed = true;
          return false;
        }
        const currentTarget = lstatOrNull(target);
        if (
          !currentTarget ||
          currentTarget.isSymbolicLink() ||
          !currentTarget.isDirectory() ||
          currentTarget.dev !== targetInode.dev ||
          currentTarget.ino !== targetInode.ino
        ) {
          failed = true;
          return false;
        }
        const current = readGuard();
        if (!current || current.data.target !== target) {
          failed = true;
          return false;
        }
        if (current.stat.dev !== inode.dev || current.stat.ino !== inode.ino) {
          failed = true;
          return false;
        }
        const token = Buffer.from(current.data.token, "utf8");
        if (token.length !== tokenBytes.length || !timingSafeEqual(token, tokenBytes)) {
          failed = true;
          return false;
        }
        return true;
      } catch {
        failed = true;
        return false;
      }
    },
  };
  return fence;
}

function assertFence(fence: WriteFence | undefined): boolean {
  if (!fence) return false;
  if (fence.brand !== FENCE_BRAND) throw new StorageError("fence");
  return fence.check();
}

function fenceValid(fence: WriteFence | undefined): boolean {
  if (!fence) return false;
  if (fence.brand !== FENCE_BRAND) throw new StorageError("fence");
  return fence.check();
}

function canonicalExistingSync(path: string): string | null {
  try {
    return fs.realpathSync(path);
  } catch {
    return null;
  }
}

function canonicalTargetSync(dir: string): string {
  const absolute = resolve(dir);
  const existing = canonicalExistingSync(absolute);
  if (existing) {
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink()) throw new StorageError("symlink");
    if (!stat.isDirectory()) throw new StorageError("path");
    return existing;
  }
  const missing: string[] = [];
  let cursor = absolute;
  while (true) {
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat) {
      if (stat.isSymbolicLink()) {
        // Resolve a symlinked ancestor (for example /tmp) but never the store path itself.
        const real = canonicalExistingSync(cursor);
        if (!real) throw new StorageError("path");
        return join(real, ...missing.reverse());
      }
      if (!stat.isDirectory()) throw new StorageError("path");
      return join(canonicalExistingSync(cursor) ?? cursor, ...missing.reverse());
    }
    const parent = dirname(cursor);
    if (parent === cursor) throw new StorageError("path");
    missing.push(cursor.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
    cursor = parent;
  }
}

function targetIdOf(dir: string, kind: "local" | "remote"): string {
  return sha256(JSON.stringify(["agent-usage-store", kind, dir]));
}

function lstatOrNull(path: string): fs.Stats | null {
  return fs.lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

function readRegularSync(path: string): Buffer | null {
  const stat = lstatOrNull(path);
  if (!stat) return null;
  if (stat.isSymbolicLink()) throw new StorageError("symlink");
  if (!stat.isFile()) throw new StorageError("corrupt");
  const fd = fs.openSync(path, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    const current = fs.fstatSync(fd);
    if (!current.isFile()) throw new StorageError("corrupt");
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function currentEuid(): number | null {
  return typeof process.geteuid === "function" ? process.geteuid() : null;
}

function assertPrivateFileStat(stat: fs.Stats, code: StorageErrorCode): void {
  if (stat.isSymbolicLink()) throw new StorageError("symlink");
  if (!stat.isFile()) throw new StorageError(code);
  if (stat.nlink !== 1) throw new StorageError(code);
  const uid = currentEuid();
  if (uid !== null && stat.uid !== uid) throw new StorageError("permission");
  if ((stat.mode & 0o077) !== 0) throw new StorageError("permission");
}

function assertPrivateFileSync(path: string, code: StorageErrorCode): void {
  const stat = lstatOrNull(path);
  if (!stat) return;
  assertPrivateFileStat(stat, code);
}

function writeNewFileSync(path: string, data: Buffer | string, mode = 0o600): fs.Stats {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(path, flags, mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
    fs.fchmodSync(fd, mode);
    return fs.fstatSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function fsyncDirSync(dir: string): void {
  try {
    const fd = fs.openSync(dir, "r");
    try {
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // Directory fsync is unavailable on some filesystems; file fsyncs still ran.
  }
}

function atomicWriteSync(path: string, data: Buffer | string): void {
  const dir = dirname(path);
  const temp = join(dir, `.${path.slice(dir.length + 1)}.${process.pid}.${randomId()}.tmp`);
  try {
    writeNewFileSync(temp, data, 0o600);
    fs.renameSync(temp, path);
    fsyncDirSync(dir);
  } catch (error) {
    try {
      fs.unlinkSync(temp);
    } catch {}
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
}

interface LockContent {
  v: 1;
  pid: number;
  token: string;
  startedAt: number;
  dirDev: number;
  dirIno: number;
}

interface StoreLock {
  token: string;
  path: string;
  dir: string;
  dirDev: number;
  dirIno: number;
  fileDev: number;
  fileIno: number;
}

function sameToken(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

function acquireLockSync(dir: string): StoreLock {
  const dirStat = assertRealPrivateDir(dir, false, false);
  const path = join(dir, LOCK_FILE);
  const token = randomId();
  const payload = JSON.stringify({
    v: 1,
    pid: process.pid,
    token,
    startedAt: nowMs(),
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
  } satisfies LockContent);
  let fileStat: fs.Stats;
  try {
    fileStat = writeNewFileSync(path, payload, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EEXIST") throw new StorageError("locked");
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
  return {
    token,
    path,
    dir,
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
    fileDev: fileStat.dev,
    fileIno: fileStat.ino,
  };
}

function verifyLockSync(lock: StoreLock): boolean {
  try {
    const dirStat = lstatOrNull(lock.dir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    if (dirStat.dev !== lock.dirDev || dirStat.ino !== lock.dirIno) return false;
    const fileStat = lstatOrNull(lock.path);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
    if (fileStat.dev !== lock.fileDev || fileStat.ino !== lock.fileIno) return false;
    if ((fileStat.mode & 0o077) !== 0 || fileStat.nlink !== 1) return false;
    const raw = readRegularSync(lock.path);
    if (!raw) return false;
    const parsed = JSON.parse(raw.toString("utf8")) as Partial<LockContent>;
    if (!parsed || parsed.v !== 1 || typeof parsed.token !== "string") return false;
    return sameToken(parsed.token, lock.token);
  } catch {
    return false;
  }
}

function releaseLockSync(lock: StoreLock | null): void {
  if (!lock) return;
  if (!verifyLockSync(lock)) return;
  try {
    fs.unlinkSync(lock.path);
    fsyncDirSync(lock.dir);
  } catch {}
}

function assertRealPrivateDir(dir: string, fixMode: boolean, requirePrivate = true): fs.Stats {
  const stat = lstatOrNull(dir);
  if (!stat) throw new StorageError("path");
  if (stat.isSymbolicLink()) throw new StorageError("symlink");
  if (!stat.isDirectory()) throw new StorageError("path");
  const uid = currentEuid();
  if (uid !== null && stat.uid !== uid) throw new StorageError("permission");
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(dir, flags);
  try {
    const current = fs.fstatSync(fd);
    if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino) throw new StorageError("path");
    if ((current.mode & 0o077) !== 0) {
      if (fixMode) fs.fchmodSync(fd, 0o700);
      else if (requirePrivate) throw new StorageError("permission");
    }
    return current;
  } finally {
    fs.closeSync(fd);
  }
}

function ensurePrivateDirSync(dir: string): void {
  if (!lstatOrNull(dir)) {
    const missing: string[] = [];
    let cursor = dir;
    while (!lstatOrNull(cursor)) {
      missing.push(cursor);
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    for (const candidate of missing.reverse()) {
      try {
        fs.mkdirSync(candidate, { mode: 0o700 });
        assertRealPrivateDir(candidate, true);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw error instanceof StorageError ? error : new StorageError("write");
      }
    }
    return;
  }
  assertRealPrivateDir(dir, true);
}

function hasFreshBlockingHistory(dir: string): boolean {
  const entries = fs.readdirSync(dir);
  for (const entry of entries) {
    if (entry === LOCK_FILE) continue;
    return true;
  }
  return false;
}

const COMMIT_TEMP_RE = /^\.(?:commit|prev)-[A-Za-z0-9_.-]{1,80}-(?:prefs|hosts|agents|state)\.tmp$/;
const ATOMIC_TEMP_RE = /^\.(?:agent-usage-manifest\.json|agent-usage-pending\.json|agent-usage-remote\.json)\.[0-9]+\.[0-9a-f]{24}\.tmp$/;

function isTempLikeName(name: string): boolean {
  return name.startsWith(".commit-") || name.startsWith(".prev-") || name.endsWith(".tmp") || ATOMIC_TEMP_RE.test(name) || COMMIT_TEMP_RE.test(name);
}

function hasTempLikeEntries(dir: string): boolean {
  try {
    return fs.readdirSync(dir).some((name) => isTempLikeName(name));
  } catch {
    return false;
  }
}

function parseStateBytes(raw: Buffer): ScanState {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("corrupt");
  }
  try {
    validateV13(parsed);
  } catch {
    if (parsed && typeof parsed === "object" && (parsed as { version?: unknown }).version !== 13) {
      throw new StorageError("version");
    }
    throw new StorageError("schema");
  }
  return parsed;
}

function readManifest(dir: string): StoreManifest | null {
  const raw = readRegularSync(join(dir, MANIFEST_FILE));
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("batch");
  }
  if (!parsed || typeof parsed !== "object") throw new StorageError("batch");
  const manifest = parsed as Partial<StoreManifest>;
  if (
    manifest.v !== 1 ||
    typeof manifest.generation !== "string" ||
    typeof manifest.seq !== "number" ||
    (manifest.parentSeq !== null && typeof manifest.parentSeq !== "number") ||
    typeof manifest.batchId !== "string" ||
    (manifest.op !== null && typeof manifest.op !== "string") ||
    (manifest.origin !== "fresh" && manifest.origin !== "adopted") ||
    manifest.phase !== "committed" ||
    !manifest.files ||
    typeof manifest.files !== "object"
  ) {
    throw new StorageError("batch");
  }
  return manifest as StoreManifest;
}

function readPending(dir: string): PendingRecord | null {
  const raw = readRegularSync(join(dir, PENDING_FILE));
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("pending");
  }
  const pending = parsed as Partial<PendingRecord>;
  if (
    !pending ||
    pending.v !== 1 ||
    typeof pending.generation !== "string" ||
    typeof pending.batchId !== "string" ||
    typeof pending.seq !== "number" ||
    typeof pending.parentSeq !== "number" ||
    pending.phase !== "prepared" ||
    !Array.isArray(pending.files) ||
    !pending.manifestAfter
  ) {
    throw new StorageError("pending");
  }
  return pending as PendingRecord;
}

function verifyPendingShape(pending: PendingRecord, kind: "local" | "remote"): void {
  const allowed = kind === "local" ? LOCAL_FILES : REMOTE_FILES;
  for (const item of pending.files) {
    if (!allowed.includes(item.name)) throw new StorageError("pending");
    if (!item.temp || item.temp.includes("/") || item.temp.includes("\\")) throw new StorageError("pending");
    if (item.prev !== null && (typeof item.prev !== "string" || item.prev.includes("/") || item.prev.includes("\\"))) {
      throw new StorageError("pending");
    }
  }
  if (!pending.manifestAfter.files || pending.manifestAfter.seq !== pending.seq) throw new StorageError("pending");
}

function pendingTempPath(dir: string, name: string): string {
  return join(dir, name);
}

function cleanupPendingFiles(dir: string, pending: PendingRecord): void {
  for (const item of pending.files) {
    for (const name of [item.temp, item.prev].filter((value): value is string => Boolean(value))) {
      try {
        fs.unlinkSync(pendingTempPath(dir, name));
      } catch {}
    }
  }
}

async function ensureBackup(dir: string, stateBytes: Buffer, batchId: string, kind: "local" | "remote"): Promise<void> {
  if (stateBytes.length === 0) return;
  const stateSha = sha256(stateBytes);
  const backupRoot = join(dir, BACKUP_DIR);
  if (!lstatOrNull(backupRoot)) fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupRoot, 0o700);
  const existing = fs.readdirSync(backupRoot);
  for (const entry of existing) {
    try {
      const manifestRaw = readRegularSync(join(backupRoot, entry, "manifest.json"));
      if (!manifestRaw) continue;
      const manifest = JSON.parse(manifestRaw.toString("utf8")) as { stateSha256?: string; stateBytes?: number };
      if (manifest.stateSha256 === stateSha && manifest.stateBytes === stateBytes.length) return;
    } catch {}
  }
  const name = `${nowMs()}-${randomId()}`;
  const target = join(backupRoot, name);
  fs.mkdirSync(target, { mode: 0o700 });
  fs.chmodSync(target, 0o700);
  try {
    const statePath = join(target, "state.json");
    writeNewFileSync(statePath, stateBytes, 0o600);
    const verifyCopy = readRegularSync(statePath);
    if (!verifyCopy || !verifyCopy.equals(stateBytes)) throw new StorageError("write");
    const verifyDir = join(target, ".verify");
    fs.mkdirSync(verifyDir, { mode: 0o700 });
    try {
      writeNewFileSync(join(verifyDir, "state.json"), verifyCopy, 0o600);
      const reopened = parseStateBytes(readRegularSync(join(verifyDir, "state.json"))!);
      const original = parseStateBytes(stateBytes);
      if (JSON.stringify(reopened) !== JSON.stringify(original)) throw new StorageError("recovery");
    } finally {
      fs.rmSync(verifyDir, { recursive: true, force: true });
    }
    const manifest = {
      v: 1,
      kind,
      batchId,
      stateVersion: 13,
      createdAt: nowMs(),
      stateBytes: verifyCopy.length,
      stateSha256: stateSha,
    };
    writeNewFileSync(join(target, "manifest.json"), JSON.stringify(manifest, null, 2), 0o600);
    fsyncDirSync(target);
    fsyncDirSync(backupRoot);
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
}

export interface StoreMeta {
  targetId: string;
  dir: string;
  kind: "local" | "remote";
  generation: string | null;
  seq: number;
  batchId: string | null;
  op: string | null;
  origin: "fresh" | "adopted" | null;
  stateBytes: number;
  stateSha256: string | null;
  fresh: boolean;
  pending: boolean;
  fenceRequired: boolean;
}

export interface StoreBatch {
  state?: ScanState;
  stateJson?: string;
  prefs?: unknown;
  hostsText?: string;
  agents?: Record<string, boolean>;
  op?: string | null;
  backup?: boolean;
  prune?: boolean;
}

export interface StoreCommit {
  generation: string;
  seq: number;
  parentSeq: number | null;
  batchId: string;
  op: string | null;
  stateBytes: number;
  stateSha256: string;
  files: Partial<Record<StoreFile, FileStamp>>;
}

export interface RemoteIdentity {
  target: string;
  port?: number | null;
  cacheDir?: string | null;
}

export interface RemoteLedgerEntry {
  identityId: string;
  hostName: string;
  target: string;
  port: number;
  remoteTargetId: string | null;
  generation: string | null;
  lastSeq: number;
  lastBytes: number;
  lastSha256: string | null;
  lastOp: string | null;
  state: "idle" | "unknown";
  pending: {
    op: string;
    baseSeq: number;
    baseGeneration: string | null;
    baseSha256: string | null;
    baseBytes: number;
    startedAt: number;
  } | null;
}

interface RemoteLedgerFile {
  v: 1;
  entries: Record<string, RemoteLedgerEntry>;
  /** Empty ledger seeded when a pre-ledger store is adopted; ledger loss is not mistaken for it. */
  preLedger?: true;
}

export interface RemoteVerifyInfo {
  targetId: string;
  remoteTargetId: string | null;
  verified: boolean;
  hasState: boolean;
  fresh: boolean;
  generation: string | null;
  seq: number;
  lastOp: string | null;
  stateBytes: number;
  stateSha256: string | null;
  pending: boolean;
  errorCode: StorageErrorCode | null;
}

export interface RemotePullOutcome {
  ok: boolean;
  op: string;
  commit?: {
    generation: string;
    seq: number;
    batchId: string;
    op: string | null;
    stateBytes: number;
    stateSha256: string;
    targetId: string;
  } | null;
  errorCode?: StorageErrorCode;
}

export type RemoteResolutionOutcome = "no-new" | "has-new" | "unknown";

export interface RemoteResolution {
  outcome: RemoteResolutionOutcome;
  entry: RemoteLedgerEntry;
}

export interface StateStore {
  readonly dir: string;
  readonly kind: "local" | "remote";
  readonly mode: "read-write" | "read-only" | "unavailable";
  readonly fresh: boolean;
  readonly state: ScanState | null;
  readonly meta: StoreMeta;
  readonly error: StorageError | null;
  writable(): boolean;
  commit(batch: StoreBatch): Promise<StoreCommit>;
  saveState(state: ScanState, op?: string): Promise<StoreCommit>;
  remoteState(identity: RemoteIdentity): Promise<RemoteLedgerEntry | null>;
  beginRemote(identity: RemoteIdentity, op: string, hostName?: string): Promise<RemoteLedgerEntry>;
  completeRemote(identity: RemoteIdentity, outcome: RemotePullOutcome): Promise<RemoteResolution>;
  settleRemote(identity: RemoteIdentity, verify: RemoteVerifyInfo): Promise<RemoteResolution>;
  drain(): Promise<{ drained: boolean; commits: number; lastSeq: number }>;
  close(): Promise<void>;
}

export interface OpenStoreOptions {
  kind?: "local" | "remote";
  fence?: WriteFence;
  readOnly?: boolean;
  /** Adopt and write an existing store without an external fence (shipped plugin writers). */
  adoptWithoutFence?: boolean;
}

export interface OpenStoreResult {
  store: StateStore;
  mode: "read-write" | "read-only" | "unavailable";
  fresh: boolean;
  state: ScanState | null;
  stateBytes: number;
  stateSha256: string | null;
  meta: StoreMeta;
  error: StorageError | null;
}

function listStoreFiles(kind: "local" | "remote"): readonly StoreFile[] {
  return kind === "local" ? LOCAL_FILES : REMOTE_FILES;
}

function readAllFiles(dir: string, kind: "local" | "remote"): Partial<Record<StoreFile, Buffer | null>> {
  const out: Partial<Record<StoreFile, Buffer | null>> = {};
  for (const name of listStoreFiles(kind)) {
    out[name] = readRegularSync(join(dir, FILES[name]));
  }
  return out;
}

function stampsOfFiles(files: Partial<Record<StoreFile, Buffer | null>>): Partial<Record<StoreFile, FileStamp>> {
  const out: Partial<Record<StoreFile, FileStamp>> = {};
  for (const [name, buffer] of Object.entries(files) as Array<[StoreFile, Buffer | null | undefined]>) {
    out[name] = stampOf(buffer ?? null);
  }
  return out;
}

function manifestMatchesFiles(manifest: StoreManifest, dir: string, kind: "local" | "remote"): { ok: boolean; files: Partial<Record<StoreFile, Buffer | null>> } {
  const files = readAllFiles(dir, kind);
  const stamps = stampsOfFiles(files);
  for (const name of listStoreFiles(kind)) {
    const expected = manifest.files[name];
    if (!expected) return { ok: false, files };
    if (!sameStamp(expected, stamps[name]!)) return { ok: false, files };
  }
  return { ok: true, files };
}

function inspectSync(dir: string, kind: "local" | "remote"): StorageInspection {
  const targetId = targetIdOf(dir, kind);
  const base: StorageInspection = {
    targetId,
    kind,
    dirExists: false,
    fresh: false,
    hasState: false,
    version: null,
    stateBytes: 0,
    stateSha256: null,
    verified: false,
    generation: null,
    seq: 0,
    lastOp: null,
    origin: null,
    pending: false,
    pendingBatchId: null,
    errorCode: null,
  };
  const stat = lstatOrNull(dir);
  if (!stat) {
    return { ...base, fresh: true };
  }
  if (stat.isSymbolicLink()) return { ...base, errorCode: "symlink" };
  if (!stat.isDirectory()) return { ...base, errorCode: "path" };
  base.dirExists = true;
  try {
    const pending = readPending(dir);
    const manifest = readManifest(dir);
    const stateRaw = readRegularSync(join(dir, FILES.state));
    if (pending) {
      base.pending = true;
      base.pendingBatchId = pending.batchId;
    }
    if (manifest) {
      base.generation = manifest.generation;
      base.seq = manifest.seq;
      base.lastOp = manifest.op;
      base.origin = manifest.origin;
    }
    if (!stateRaw) {
      if (!manifest && !pending && !hasFreshBlockingHistory(dir)) return { ...base, fresh: true };
      return { ...base, errorCode: "fresh" };
    }
    base.hasState = true;
    base.stateBytes = stateRaw.length;
    base.stateSha256 = sha256(stateRaw);
    let parsedVersion: number | null = null;
    try {
      parsedVersion = (JSON.parse(stateRaw.toString("utf8")) as { version?: unknown })?.version as number;
    } catch {
      parsedVersion = null;
    }
    base.version = typeof parsedVersion === "number" ? parsedVersion : null;
    parseStateBytes(stateRaw);
    if (manifest) {
      const expected = manifest.files.state;
      if (!expected || !sameStamp(expected, stampOf(stateRaw))) return { ...base, verified: false, errorCode: "batch" };
      const match = manifestMatchesFiles(manifest, dir, kind);
      if (!match.ok) return { ...base, verified: false, errorCode: "batch" };
      if (pending) return { ...base, verified: false, errorCode: "pending" };
      base.verified = true;
      return base;
    }
    if (pending) return { ...base, verified: false, errorCode: "pending" };
    // Verified legacy v13 without a manifest: readable, not yet adopted for writes.
    base.verified = true;
    return base;
  } catch (error) {
    const code = error instanceof StorageError ? error.code : "read";
    return { ...base, errorCode: code };
  }
}

/** Read-only verification: never creates directories, locks, or files. */
export function inspectStore(dir: string, kind: "local" | "remote" = "local"): StorageInspection {
  if (!isAbsolute(dir)) {
    return {
      targetId: "",
      kind,
      dirExists: false,
      fresh: false,
      hasState: false,
      version: null,
      stateBytes: 0,
      stateSha256: null,
      verified: false,
      generation: null,
      seq: 0,
      lastOp: null,
      origin: null,
      pending: false,
      pendingBatchId: null,
      errorCode: "path",
    };
  }
  let canonical: string;
  try {
    canonical = canonicalTargetSync(dir);
  } catch (error) {
    const code = error instanceof StorageError ? error.code : "path";
    return {
      targetId: "",
      kind,
      dirExists: false,
      fresh: false,
      hasState: false,
      version: null,
      stateBytes: 0,
      stateSha256: null,
      verified: false,
      generation: null,
      seq: 0,
      lastOp: null,
      origin: null,
      pending: false,
      pendingBatchId: null,
      errorCode: code,
    };
  }
  return inspectSync(canonical, kind);
}

function remoteIdentityId(identity: RemoteIdentity): string {
  const normalized = normalizeRemoteIdentity(identity);
  if (!normalized) throw new StorageError("path");
  return identityIdOf(normalized);
}

interface RuntimeState {
  dir: string;
  kind: "local" | "remote";
  targetId: string;
  lock: StoreLock | null;
  mode: "read-write" | "read-only" | "unavailable";
  fresh: boolean;
  generation: string | null;
  seq: number;
  batchId: string | null;
  op: string | null;
  origin: "fresh" | "adopted" | null;
  manifest: StoreManifest | null;
  files: Partial<Record<StoreFile, Buffer | null>>;
  stamps: Partial<Record<StoreFile, FileStamp>>;
  state: ScanState | null;
  error: StorageError | null;
  fence: WriteFence | null;
  fenceRequired: boolean;
  adoptWithoutFence: boolean;
  frozen: boolean;
  committed: number;
  queue: Promise<unknown>;
}

function metaOf(rt: RuntimeState): StoreMeta {
  const stateRaw = rt.files.state ?? null;
  return {
    targetId: rt.targetId,
    dir: rt.dir,
    kind: rt.kind,
    generation: rt.generation,
    seq: rt.seq,
    batchId: rt.batchId,
    op: rt.op,
    origin: rt.origin,
    stateBytes: stateRaw ? stateRaw.length : 0,
    stateSha256: stateRaw ? sha256(stateRaw) : null,
    fresh: rt.fresh,
    pending: false,
    fenceRequired: rt.fenceRequired,
  };
}

function pendingStamps(dir: string, pending: PendingRecord): { current: FileStamp[]; allAfter: boolean; allBefore: boolean } {
  let allAfter = true;
  let allBefore = true;
  const current: FileStamp[] = [];
  for (const item of pending.files) {
    const stamp = stampOf(readRegularSync(join(dir, FILES[item.name])));
    current.push(stamp);
    if (!sameStamp(stamp, item.after)) allAfter = false;
    if (!sameStamp(stamp, item.before)) allBefore = false;
  }
  return { current, allAfter, allBefore };
}

interface PendingResolution {
  action: "clear-before" | "confirm-clean" | "complete-only" | "blocked";
  pending: PendingRecord;
  manifest: StoreManifest | null;
  error?: StorageError;
}

function resolvePendingSync(dir: string, kind: "local" | "remote", manifest: StoreManifest | null): PendingResolution {
  const pending = readPending(dir);
  if (!pending) return { action: "blocked", pending: null as unknown as PendingRecord, manifest };
  verifyPendingShape(pending, kind);
  const classification = pendingStamps(dir, pending);
  const manifestIsParent =
    manifest === null
      ? pending.parentSeq === 0
      : manifest.generation === pending.generation && manifest.seq === pending.parentSeq && manifest.batchId === pending.parentBatchId;
  const manifestIsAfter =
    manifest !== null && manifest.generation === pending.generation && manifest.seq === pending.seq && manifest.batchId === pending.batchId;
  if (manifestIsAfter && classification.allAfter) return { action: "confirm-clean", pending, manifest };
  if (manifestIsAfter) return { action: "blocked", pending, manifest, error: new StorageError("batch") };
  if (manifestIsParent && classification.allBefore) return { action: "clear-before", pending, manifest };
  if (manifestIsParent && classification.allAfter) {
    return { action: "complete-only", pending, manifest, error: new StorageError("pending") };
  }
  return { action: "blocked", pending, manifest, error: new StorageError("batch") };
}

function clearPendingSync(dir: string, pending: PendingRecord): void {
  cleanupPendingFiles(dir, pending);
  try {
    fs.unlinkSync(join(dir, PENDING_FILE));
  } catch {}
  fsyncDirSync(dir);
}

function publishManifestSync(dir: string, manifest: StoreManifest): void {
  atomicWriteSync(join(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
}

function fenceAllows(rt: RuntimeState): boolean {
  return rt.fence ? assertFence(rt.fence) : rt.adoptWithoutFence;
}

function loadRuntimeState(dir: string, kind: "local" | "remote", fence: WriteFence | undefined, readOnlyRequested: boolean, adoptWithoutFence = false): RuntimeState {
  const targetId = targetIdOf(dir, kind);
  const rt: RuntimeState = {
    dir,
    kind,
    targetId,
    lock: null,
    mode: "unavailable",
    fresh: false,
    generation: null,
    seq: 0,
    batchId: null,
    op: null,
    origin: null,
    manifest: null,
    files: {},
    stamps: {},
    state: null,
    error: null,
    fence: fence ?? null,
    fenceRequired: false,
    adoptWithoutFence,
    frozen: false,
    committed: 0,
    queue: Promise.resolve(),
  };
  const stat = lstatOrNull(dir);
  let dirExists = Boolean(stat);
  if (stat) {
    if (stat.isSymbolicLink()) {
      rt.error = new StorageError("symlink");
      return rt;
    }
    if (!stat.isDirectory()) {
      rt.error = new StorageError("path");
      return rt;
    }
  }
  if (!dirExists) {
    rt.fresh = true;
    if (readOnlyRequested) {
      rt.mode = "read-only";
      rt.state = emptyState();
      return rt;
    }
    try {
      ensurePrivateDirSync(dir);
      rt.lock = acquireLockSync(dir);
    } catch (error) {
      rt.error = error instanceof StorageError ? error : new StorageError("write");
      return rt;
    }
    dirExists = true;
    // Directory could have been populated between check and lock; re-read below.
  }

  if (dirExists && !rt.lock && !readOnlyRequested) {
    const empty = fs.readdirSync(dir).length === 0;
    if (!empty) {
      try {
        ensurePrivateDirSync(dir);
        rt.lock = acquireLockSync(dir);
      } catch (error) {
        if (error instanceof StorageError && error.code === "locked") {
          rt.mode = "read-only";
        } else {
          rt.error = error instanceof StorageError ? error : new StorageError("write");
          return rt;
        }
      }
    } else {
      try {
        ensurePrivateDirSync(dir);
        rt.lock = acquireLockSync(dir);
      } catch (error) {
        rt.error = error instanceof StorageError ? error : new StorageError("write");
        return rt;
      }
    }
  }

  let manifest: StoreManifest | null = null;
  let pending: PendingRecord | null = null;
  try {
    manifest = readManifest(dir);
    pending = readPending(dir);
  } catch (error) {
    rt.error = error instanceof StorageError ? error : new StorageError("batch");
    rt.mode = "unavailable";
    return rt;
  }

  if (!manifest && !pending) {
    const stateRaw = readRegularSync(join(dir, FILES.state));
    if (!stateRaw) {
      if (hasFreshBlockingHistory(dir)) {
        rt.error = new StorageError("fresh");
        rt.mode = "unavailable";
        return rt;
      }
      rt.fresh = true;
      if (readOnlyRequested || !rt.lock) {
        rt.mode = "read-only";
        if (!rt.lock) rt.error = new StorageError("locked");
      } else {
        rt.mode = "read-write";
      }
      rt.state = emptyState();
      rt.files = readAllFiles(dir, kind);
      rt.stamps = stampsOfFiles(rt.files);
      return rt;
    }
  }

  if (pending) {
    let resolution: PendingResolution;
    try {
      resolution = resolvePendingSync(dir, kind, manifest);
    } catch (error) {
      rt.error = error instanceof StorageError ? error : new StorageError("pending");
      rt.mode = "unavailable";
      return rt;
    }
    if (resolution.action === "clear-before") {
      if (rt.lock && !rt.frozen) {
        clearPendingSync(dir, resolution.pending);
        pending = null;
      } else {
        rt.error = new StorageError("pending");
        rt.mode = "unavailable";
        return rt;
      }
    } else if (resolution.action === "confirm-clean") {
      if (rt.lock && !rt.frozen) {
        clearPendingSync(dir, resolution.pending);
        pending = null;
      } else {
        rt.error = new StorageError("pending");
        rt.mode = "read-only";
      }
    } else if (resolution.action === "complete-only") {
      rt.error = new StorageError("pending");
      rt.fenceRequired = true;
      rt.generation = pending.generation;
      rt.seq = manifest?.seq ?? pending.parentSeq;
      rt.batchId = manifest?.batchId ?? pending.parentBatchId;
      rt.manifest = manifest;
      try {
        const stateRaw = readRegularSync(join(dir, FILES.state));
        rt.state = stateRaw ? parseStateBytes(stateRaw) : null;
      } catch {
        rt.state = null;
      }
      rt.files = readAllFiles(dir, kind);
      rt.stamps = stampsOfFiles(rt.files);
      rt.mode = rt.state ? "read-only" : "unavailable";
      if (!rt.state) rt.error = new StorageError("pending");
      return rt;
    } else {
      rt.error = resolution.error ?? new StorageError("batch");
      rt.mode = "read-only";
      rt.fenceRequired = true;
      rt.generation = manifest?.generation ?? pending.generation;
      rt.seq = manifest?.seq ?? 0;
      rt.batchId = manifest?.batchId ?? null;
      rt.origin = manifest?.origin ?? null;
      rt.manifest = manifest;
      try {
        const stateRaw = readRegularSync(join(dir, FILES.state));
        if (stateRaw && manifest) {
          const stateStamp = stampOf(stateRaw);
          const expected = manifest.files.state;
          if (expected && sameStamp(expected, stateStamp)) rt.state = parseStateBytes(stateRaw);
        }
      } catch {
        rt.state = null;
      }
      if (!rt.state) rt.error = new StorageError("batch");
      return rt;
    }
  }

  if (manifest) {
    rt.fenceRequired = manifest.origin === "adopted" || rt.fenceRequired;
    const match = manifestMatchesFiles(manifest, dir, kind);
    rt.files = match.files;
    rt.stamps = stampsOfFiles(match.files);
    rt.manifest = manifest;
    rt.generation = manifest.generation;
    rt.seq = manifest.seq;
    rt.batchId = manifest.batchId;
    rt.op = manifest.op;
    rt.origin = manifest.origin;
    if (!match.ok) {
      rt.error = new StorageError("batch");
      rt.mode = "unavailable";
      // Keep a verified state snapshot only when state itself matches the manifest.
      try {
        const stateRaw = match.files.state;
        const expected = manifest.files.state;
        if (stateRaw && expected && sameStamp(stampOf(stateRaw), expected)) {
          rt.state = parseStateBytes(stateRaw);
          rt.mode = "read-only";
        }
      } catch {}
      return rt;
    }
    try {
      const stateRaw = match.files.state;
      if (!stateRaw) throw new StorageError("corrupt");
      rt.state = parseStateBytes(stateRaw);
    } catch (error) {
      rt.error = error instanceof StorageError ? error : new StorageError("corrupt");
      rt.mode = "unavailable";
      return rt;
    }
    if (readOnlyRequested) {
      rt.mode = "read-only";
      return rt;
    }
    if (!rt.lock) {
      rt.mode = "read-only";
      rt.error = rt.error ?? new StorageError("locked");
      return rt;
    }
    if (rt.fenceRequired && !fenceAllows(rt)) {
      rt.mode = "read-only";
      rt.error = new StorageError("fence");
      return rt;
    }
    rt.mode = "read-write";
    return rt;
  }

  // Legacy v13 without a manifest: verified read-only unless a fence adopts it.
  try {
    const stateRaw = readRegularSync(join(dir, FILES.state));
    if (!stateRaw) {
      rt.error = new StorageError("fresh");
      rt.mode = "unavailable";
      return rt;
    }
    rt.files = readAllFiles(dir, kind);
    rt.stamps = stampsOfFiles(rt.files);
    rt.state = parseStateBytes(rt.files.state!);
  } catch (error) {
    rt.error = error instanceof StorageError ? error : new StorageError("read");
    rt.mode = "unavailable";
    return rt;
  }
  rt.fenceRequired = true;
  if (readOnlyRequested) {
    rt.mode = "read-only";
    return rt;
  }
  if (!rt.lock) {
    rt.mode = "read-only";
    rt.error = new StorageError("locked");
    return rt;
  }
  if (!fenceAllows(rt)) {
    rt.mode = "read-only";
    rt.error = new StorageError("fence");
    return rt;
  }
  try {
    const stateBytes = rt.files.state!;
    const batchId = `adopt-${randomId()}`;
    ensurePrivateDirSync(dir);
    ensureBackupSyncSafe(dir, stateBytes, batchId, kind);
    const files = stampsOfFiles(rt.files);
    const manifest: StoreManifest = {
      v: 1,
      generation: randomId(),
      seq: 1,
      parentSeq: null,
      batchId,
      op: null,
      origin: "adopted",
      phase: "committed",
      createdAt: nowMs(),
      updatedAt: nowMs(),
      files,
    };
    publishManifestSync(dir, manifest);
    if (remoteLedgerHistory(rt) && !lstatOrNull(join(dir, REMOTE_FILE))) {
      writeRemoteLedger(dir, { v: 1, entries: {}, preLedger: true });
    }
    rt.manifest = manifest;
    rt.generation = manifest.generation;
    rt.seq = manifest.seq;
    rt.batchId = manifest.batchId;
    rt.origin = manifest.origin;
    rt.mode = "read-write";
    return rt;
  } catch (error) {
    rt.error = error instanceof StorageError ? error : new StorageError("write");
    rt.mode = "read-only";
    rt.state = null;
    return rt;
  }
}

function ensureBackupSyncSafe(dir: string, bytes: Buffer, batchId: string, kind: "local" | "remote"): void {
  // Async backup is wrapped for the synchronous adoption path.
  const stateSha = sha256(bytes);
  const backupRoot = join(dir, BACKUP_DIR);
  if (!lstatOrNull(backupRoot)) fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupRoot, 0o700);
  for (const entry of fs.readdirSync(backupRoot)) {
    try {
      const manifestRaw = readRegularSync(join(backupRoot, entry, "manifest.json"));
      if (!manifestRaw) continue;
      const manifest = JSON.parse(manifestRaw.toString("utf8")) as { stateSha256?: string; stateBytes?: number };
      if (manifest.stateSha256 === stateSha && manifest.stateBytes === bytes.length) return;
    } catch {}
  }
  const target = join(backupRoot, `${nowMs()}-${randomId()}`);
  fs.mkdirSync(target, { mode: 0o700 });
  fs.chmodSync(target, 0o700);
  try {
    const statePath = join(target, "state.json");
    writeNewFileSync(statePath, bytes, 0o600);
    const verifyCopy = readRegularSync(statePath);
    if (!verifyCopy || !verifyCopy.equals(bytes)) throw new StorageError("write");
    const verifyDir = join(target, ".verify");
    fs.mkdirSync(verifyDir, { mode: 0o700 });
    try {
      writeNewFileSync(join(verifyDir, "state.json"), verifyCopy, 0o600);
      const reopened = parseStateBytes(readRegularSync(join(verifyDir, "state.json"))!);
      const original = parseStateBytes(bytes);
      if (JSON.stringify(reopened) !== JSON.stringify(original)) throw new StorageError("recovery");
    } finally {
      fs.rmSync(verifyDir, { recursive: true, force: true });
    }
    const backupManifest = {
      v: 1,
      kind,
      batchId,
      stateVersion: 13,
      createdAt: nowMs(),
      stateBytes: verifyCopy.length,
      stateSha256: stateSha,
    };
    writeNewFileSync(join(target, "manifest.json"), JSON.stringify(backupManifest, null, 2), 0o600);
    fsyncDirSync(target);
    fsyncDirSync(backupRoot);
  } catch (error) {
    fs.rmSync(target, { recursive: true, force: true });
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
}

export async function openStateStore(dir: string, options: OpenStoreOptions = {}): Promise<OpenStoreResult> {
  const kind = options.kind ?? "local";
  if (!isAbsolute(dir)) {
    throw new StorageError("path");
  }
  const canonical = canonicalTargetSync(dir);
  const rt = loadRuntimeState(canonical, kind, options.fence, options.readOnly === true, options.adoptWithoutFence === true);
  const mode = rt.mode;
  const store = createStore(rt);
  return {
    store,
    mode,
    fresh: rt.fresh,
    state: rt.state,
    stateBytes: rt.files.state?.length ?? 0,
    stateSha256: rt.files.state ? sha256(rt.files.state) : null,
    meta: metaOf(rt),
    error: rt.error,
  };
}

export async function readStateVerified(dir: string): Promise<ScanState> {
  if (!isAbsolute(dir)) throw new StorageError("path");
  const canonical = canonicalTargetSync(dir);
  const inspection = inspectSync(canonical, "local");
  if (inspection.errorCode) throw new StorageError(inspection.errorCode);
  if (inspection.fresh) return emptyState();
  if (!inspection.verified || !inspection.hasState) throw new StorageError("unavailable");
  const raw = readRegularSync(join(canonical, FILES.state));
  if (!raw) throw new StorageError("fresh");
  return parseStateBytes(raw);
}

export async function saveStateVerified(dir: string, state: ScanState): Promise<void> {
  const opened = await openStateStore(dir, { kind: "local" });
  try {
    if (opened.mode !== "read-write" || !opened.store.writable()) {
      throw opened.error ?? new StorageError("fence");
    }
    await opened.store.saveState(state);
  } finally {
    await opened.store.close();
  }
}

function createStore(rt: RuntimeState): StateStore {
  let closed = false;
  const store: StateStore = {
    dir: rt.dir,
    kind: rt.kind,
    get mode() {
      return rt.mode;
    },
    get fresh() {
      return rt.fresh;
    },
    get state() {
      return rt.state;
    },
    get meta() {
      return metaOf(rt);
    },
    get error() {
      return rt.error;
    },
    writable() {
      return !closed && !rt.frozen && (rt.mode === "read-write" || (rt.mode === "unavailable" && rt.fresh));
    },
    async commit(batch: StoreBatch): Promise<StoreCommit> {
      if (closed) throw new StorageError("write");
      if (rt.frozen) throw rt.error ?? new StorageError("batch");
      if (rt.mode !== "read-write") throw rt.error ?? new StorageError(rt.mode === "read-only" ? "fence" : "unavailable");
      if (rt.fenceRequired && !fenceAllows(rt)) {
        rt.frozen = true;
        rt.mode = "read-only";
        rt.error = new StorageError("fence");
        throw rt.error;
      }
      if (rt.fence && !assertFence(rt.fence)) {
        rt.frozen = true;
        rt.mode = "read-only";
        rt.error = new StorageError("fence");
        throw rt.error;
      }
      const run = async (): Promise<StoreCommit> => {
        if (rt.frozen) throw rt.error ?? new StorageError("batch");
        if (rt.mode !== "read-write") throw rt.error ?? new StorageError("unavailable");
        return performCommit(rt, batch);
      };
      const next = rt.queue.then(run, run);
      rt.queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    async saveState(state: ScanState, op?: string | null): Promise<StoreCommit> {
      return await store.commit({ state, op });
    },
    async remoteState(identity: RemoteIdentity): Promise<RemoteLedgerEntry | null> {
      const id = remoteIdentityId(identity);
      const ledger = readRemoteLedger(rt);
      return ledger.entries[id] ?? null;
    },
    async beginRemote(identity: RemoteIdentity, op: string, hostName?: string): Promise<RemoteLedgerEntry> {
      if (!op || !/^[A-Za-z0-9_.-]{1,80}$/.test(op)) throw new StorageError("remote");
      if (closed || rt.mode !== "read-write" || rt.frozen) throw rt.error ?? new StorageError("unavailable");
      const normalized = normalizeRemoteIdentity(identity);
      if (!normalized) throw new StorageError("path");
      if (!rt.lock) throw new StorageError("locked");
      const id = identityIdOf(normalized);
      const rawHost = typeof hostName === "string" ? hostName.trim() : "";
      const label = rawHost && rawHost.length <= 200 && !/[\u0000-\u001f\u007f]/.test(rawHost) ? rawHost : normalized.target;
      return await enqueue(rt, () => {
        if (closed || rt.frozen || rt.mode !== "read-write") throw rt.error ?? new StorageError("unavailable");
        if (!rt.lock) throw new StorageError("locked");
        const ledger = readRemoteLedger(rt);
        const existing = ledger.entries[id];
        if (existing && (existing.state !== "idle" || existing.pending !== null)) throw new StorageError("remote");
        if (hasUnresolvedRemoteFor(ledger.entries, id, normalized)) throw new StorageError("remote");
        const entry: RemoteLedgerEntry = existing
          ? { ...existing, hostName: label }
          : {
              identityId: id,
              hostName: label,
              target: normalized.target,
              port: normalized.port,
              remoteTargetId: null,
              generation: null,
              lastSeq: 0,
              lastBytes: 0,
              lastSha256: null,
              lastOp: null,
              state: "idle",
              pending: null,
            };
        entry.state = "unknown";
        entry.pending = {
          op,
          baseSeq: entry.lastSeq,
          baseGeneration: entry.generation,
          baseSha256: entry.lastSha256,
          baseBytes: entry.lastBytes,
          startedAt: nowMs(),
        };
        writeRemoteLedger(rt.dir, { ...ledger, entries: { ...ledger.entries, [id]: entry } });
        markRemoteOpLive(rt, id, op);
        return entry;
      });
    },
    async completeRemote(identity: RemoteIdentity, outcome: RemotePullOutcome): Promise<RemoteResolution> {
      const id = remoteIdentityId(identity);
      return await enqueue(rt, () => {
        const ledger = readRemoteLedger(rt);
        const entry = ledger.entries[id];
        if (!entry) throw new StorageError("remote");
        if (!entry.pending || entry.state !== "unknown") return { outcome: "unknown", entry };
        const pendingOp = entry.pending.op;
        const live = isRemoteOpLive(rt, id, pendingOp);
        const result = applyRemoteOutcome(entry, outcome, live);
        if (result.clearLive) clearRemoteOpLive(rt, id, pendingOp);
        if (result.outcome === "unknown") return { outcome: "unknown", entry };
        if (closed || rt.frozen || rt.mode !== "read-write" || !rt.lock) return { outcome: "unknown", entry };
        writeRemoteLedger(rt.dir, { ...ledger, entries: { ...ledger.entries, [id]: result.entry } });
        return { outcome: result.outcome, entry: result.entry };
      });
    },
    async settleRemote(identity: RemoteIdentity, verify: RemoteVerifyInfo): Promise<RemoteResolution> {
      const normalized = normalizeRemoteIdentity(identity);
      if (!normalized) throw new StorageError("path");
      const id = identityIdOf(normalized);
      return await enqueue(rt, () => {
        const ledger = readRemoteLedger(rt);
        const clean = parseRemoteVerify(verify);
        const exact = ledger.entries[id] ?? null;
        const entry = exact ?? (clean ? findRemoteEntryByTarget(ledger.entries, normalized, clean.remoteTargetId) : null);
        if (!entry) throw new StorageError("remote");
        if (!clean || !entry.pending || entry.state !== "unknown") return { outcome: "unknown", entry };
        const pendingOp = entry.pending.op;
        const result = applyRemoteVerify(entry, clean);
        if (result.clearLive) clearRemoteOpLive(rt, entry.identityId, pendingOp);
        if (result.outcome === "unknown") return { outcome: "unknown", entry };
        if (closed || rt.frozen || rt.mode !== "read-write" || !rt.lock) return { outcome: "unknown", entry };
        writeRemoteLedger(rt.dir, { ...ledger, entries: { ...ledger.entries, [entry.identityId]: result.entry } });
        return { outcome: result.outcome, entry: result.entry };
      });
    },
    async drain() {
      try {
        await rt.queue;
      } catch {}
      return { drained: !rt.frozen && !closed, commits: rt.committed, lastSeq: rt.seq };
    },
    async close() {
      if (closed) return;
      try {
        await rt.queue;
      } catch {}
      closed = true;
      releaseLockSync(rt.lock);
      rt.lock = null;
    },
  };
  return store;
}

async function enqueue<T>(rt: RuntimeState, task: () => T | Promise<T>): Promise<T> {
  const run = async (): Promise<T> => task();
  const next = rt.queue.then(run, run);
  rt.queue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function remoteLedgerHistory(rt: RuntimeState): boolean {
  const hosts = rt.state?.hosts;
  return Boolean(hosts && Object.keys(hosts).length > 0);
}

function readRemoteLedger(rt: RuntimeState): RemoteLedgerFile {
  const raw = readRegularSync(join(rt.dir, REMOTE_FILE));
  if (!raw) {
    const emptyOk = (rt.fresh && rt.manifest === null) || (rt.state !== null && !remoteLedgerHistory(rt));
    if (emptyOk) return { v: 1, entries: {} };
    throw new StorageError("remote");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("remote");
  }
  const ledger = parseRemoteLedger(parsed);
  if (!ledger) throw new StorageError("remote");
  // An adopted pre-ledger store seeds an empty ledger; any other empty ledger beside host history is lost state.
  const seeded = typeof parsed === "object" && parsed !== null && (parsed as { preLedger?: unknown }).preLedger === true;
  if (Object.keys(ledger.entries).length === 0 && remoteLedgerHistory(rt) && !seeded) throw new StorageError("remote");
  return ledger;
}

function writeRemoteLedger(dir: string, ledger: RemoteLedgerFile): void {
  atomicWriteSync(join(dir, REMOTE_FILE), JSON.stringify(ledger, null, 2));
}

async function performCommit(rt: RuntimeState, batch: StoreBatch): Promise<StoreCommit> {
  if (rt.fence && !assertFence(rt.fence)) {
    rt.frozen = true;
    rt.mode = "read-only";
    rt.error = new StorageError("fence");
    throw rt.error;
  }
  const filesToWrite = listStoreFiles(rt.kind);
  const current = rt.manifest ? manifestMatchesFiles(rt.manifest, rt.dir, rt.kind) : null;
  if (rt.manifest) {
    if (!current || !current.ok) {
      rt.frozen = true;
      rt.mode = "read-only";
      rt.error = new StorageError("batch");
      throw rt.error;
    }
  } else if (!rt.fresh) {
    rt.frozen = true;
    rt.mode = "read-only";
    rt.error = new StorageError("batch");
    throw rt.error;
  }

  const beforeFiles: Partial<Record<StoreFile, Buffer | null>> = {};
  for (const name of filesToWrite) {
    beforeFiles[name] = rt.manifest ? readRegularSync(join(rt.dir, FILES[name])) : (rt.files[name] ?? null);
  }
  const beforeStamps = stampsOfFiles(beforeFiles);

  const afterFiles: Partial<Record<StoreFile, Buffer | null>> = { ...beforeFiles };
  if (batch.stateJson !== undefined) {
    if (rt.kind !== "local" && rt.kind !== "remote") throw new StorageError("batch");
    afterFiles.state = Buffer.from(batch.stateJson, "utf8");
  } else if (batch.state !== undefined) {
    if (batch.prune !== false) {
      pruneSessions(batch.state.sessions);
      for (const host of Object.values(batch.state.hosts ?? {})) if (host?.sessions) pruneSessions(host.sessions);
    }
    afterFiles.state = Buffer.from(JSON.stringify(batch.state), "utf8");
  }
  if (batch.prefs !== undefined) afterFiles.prefs = Buffer.from(JSON.stringify(batch.prefs, null, 2), "utf8");
  if (batch.hostsText !== undefined) afterFiles.hosts = Buffer.from(batch.hostsText, "utf8");
  if (batch.agents !== undefined) afterFiles.agents = Buffer.from(JSON.stringify(batch.agents, null, 2), "utf8");
  if (rt.kind === "remote") {
    delete afterFiles.prefs;
    delete afterFiles.hosts;
    delete afterFiles.agents;
  }
  if (!afterFiles.state) throw new StorageError("write");
  for (const name of filesToWrite) {
    if (afterFiles[name] === undefined) afterFiles[name] = null;
  }
  const afterStamps = stampsOfFiles(afterFiles);

  const changed = filesToWrite.filter((name) => !sameStamp(beforeStamps[name]!, afterStamps[name]!));
  const seq = rt.seq + 1;
  const batchId = `b-${nowMs().toString(36)}-${randomId()}`;
  const op = batch.op ?? null;
  const manifestBase: StoreManifest = rt.manifest ?? {
    v: 1,
    generation: randomId(),
    seq: 0,
    parentSeq: null,
    batchId: "",
    op: null,
    origin: "fresh",
    phase: "committed",
    createdAt: nowMs(),
    updatedAt: nowMs(),
    files: {},
  };
  const manifestAfter: StoreManifest = {
    ...manifestBase,
    seq,
    parentSeq: rt.manifest ? rt.manifest.seq : null,
    batchId,
    op,
    updatedAt: nowMs(),
    files: { ...(rt.manifest?.files ?? {}), ...afterStamps },
  };
  if (batch.backup && beforeFiles.state) {
    await ensureBackup(rt.dir, beforeFiles.state, batchId, rt.kind);
  }

  const pendingFiles: PendingFile[] = [];
  const temps: string[] = [];
  for (const name of changed) {
    const after = afterFiles[name]!;
    const before = beforeFiles[name] ?? null;
    const temp = `.commit-${batchId}-${name}.tmp`;
    let prev: string | null = null;
    if (before) {
      prev = `.prev-${batchId}-${name}.tmp`;
      writeNewFileSync(join(rt.dir, prev), before, 0o600);
    }
    writeNewFileSync(join(rt.dir, temp), after, 0o600);
    temps.push(temp, ...(prev ? [prev] : []));
    pendingFiles.push({
      name,
      before: beforeStamps[name]!,
      after: afterStamps[name]!,
      temp,
      prev,
    });
  }
  const pending: PendingRecord = {
    v: 1,
    generation: manifestAfter.generation,
    batchId,
    op,
    seq,
    parentSeq: rt.manifest ? rt.manifest.seq : 0,
    parentBatchId: rt.manifest?.batchId ?? null,
    phase: "prepared",
    createdAt: nowMs(),
    files: pendingFiles,
    manifestAfter,
  };

  let pendingWritten = false;
  try {
    atomicWriteSync(join(rt.dir, PENDING_FILE), JSON.stringify(pending));
    pendingWritten = true;
    for (const name of REPLACE_ORDER) {
      const item = pendingFiles.find((entry) => entry.name === name);
      if (!item) continue;
      fs.renameSync(join(rt.dir, item.temp), join(rt.dir, FILES[name]));
      fs.chmodSync(join(rt.dir, FILES[name]), 0o600);
      fsyncDirSync(rt.dir);
    }
    // Read back the entire bound batch before publishing the manifest.
    const verifyFiles = readAllFiles(rt.dir, rt.kind);
    const verifyStamps = stampsOfFiles(verifyFiles);
    for (const name of filesToWrite) {
      if (!sameStamp(verifyStamps[name]!, afterStamps[name]!)) throw new StorageError("write");
    }
    publishManifestSync(rt.dir, manifestAfter);
    cleanupPendingFiles(rt.dir, pending);
    try {
      fs.unlinkSync(join(rt.dir, PENDING_FILE));
    } catch {}
    fsyncDirSync(rt.dir);
    rt.manifest = manifestAfter;
    rt.generation = manifestAfter.generation;
    rt.seq = manifestAfter.seq;
    rt.batchId = manifestAfter.batchId;
    rt.op = manifestAfter.op;
    rt.origin = manifestAfter.origin;
    rt.files = verifyFiles;
    rt.stamps = verifyStamps;
    rt.state = batch.state ?? (batch.stateJson !== undefined ? parseStateBytes(afterFiles.state!) : rt.state);
    rt.fresh = false;
    rt.committed += 1;
    return {
      generation: manifestAfter.generation,
      seq: manifestAfter.seq,
      parentSeq: manifestAfter.parentSeq,
      batchId: manifestAfter.batchId,
      op: manifestAfter.op,
      stateBytes: afterFiles.state!.length,
      stateSha256: afterStamps.state!.sha256,
      files: afterStamps,
    };
  } catch (error) {
    if (!pendingWritten) {
      for (const temp of temps) {
        try {
          fs.unlinkSync(join(rt.dir, temp));
        } catch {}
      }
    }
    rt.frozen = true;
    rt.mode = "read-only";
    rt.error = error instanceof StorageError ? error : new StorageError("write");
    throw rt.error;
  }
}

export async function recoverStore(
  dir: string,
  options: { action: "complete" | "rollback"; fence?: WriteFence; kind?: "local" | "remote" },
): Promise<OpenStoreResult> {
  if (!isAbsolute(dir)) throw new StorageError("path");
  const kind = options.kind ?? "local";
  const canonical = canonicalTargetSync(dir);
  const stat = lstatOrNull(canonical);
  if (!stat || !stat.isDirectory()) throw new StorageError("path");
  if (!assertFence(options.fence ?? undefined)) throw new StorageError("fence");
  ensurePrivateDirSync(canonical);
  const lock = acquireLockSync(canonical);
  try {
    const manifest = readManifest(canonical);
    const pending = readPending(canonical);
    if (pending) {
      verifyPendingShape(pending, kind);
      const manifestIsAfter =
        manifest !== null && manifest.generation === pending.generation && manifest.seq === pending.seq && manifest.batchId === pending.batchId;
      const beforeAction = new Map<StoreFile, Buffer | null>();
      if (options.action === "complete") {
        if (manifestIsAfter) throw new StorageError("recovery");
        for (const item of pending.files) {
          const current = readRegularSync(join(canonical, FILES[item.name]));
          if (current && sameStamp(stampOf(current), item.after)) {
            beforeAction.set(item.name, null);
            continue;
          }
          const temp = readRegularSync(pendingTempPath(canonical, item.temp));
          if (!temp || !sameStamp(stampOf(temp), item.after)) throw new StorageError("recovery");
          beforeAction.set(item.name, temp);
        }
        for (const [name, data] of beforeAction) {
          if (!data) continue;
          atomicWriteSync(join(canonical, FILES[name]), data);
        }
        const verify = readAllFiles(canonical, kind);
        const stamps = stampsOfFiles(verify);
        for (const item of pending.files) {
          if (!sameStamp(stamps[item.name]!, item.after)) throw new StorageError("recovery");
        }
        publishManifestSync(canonical, pending.manifestAfter);
        cleanupPendingFiles(canonical, pending);
        fs.unlinkSync(join(canonical, PENDING_FILE));
        fsyncDirSync(canonical);
      } else {
        if (manifestIsAfter) throw new StorageError("recovery");
        for (const item of pending.files) {
          const current = readRegularSync(join(canonical, FILES[item.name]));
          if (current && sameStamp(stampOf(current), item.before)) continue;
          if (!item.before.exists) {
            if (current) fs.unlinkSync(join(canonical, FILES[item.name]));
            continue;
          }
          const prev = item.prev ? readRegularSync(pendingTempPath(canonical, item.prev)) : null;
          if (!prev || !sameStamp(stampOf(prev), item.before)) throw new StorageError("recovery");
          atomicWriteSync(join(canonical, FILES[item.name]), prev);
        }
        cleanupPendingFiles(canonical, pending);
        fs.unlinkSync(join(canonical, PENDING_FILE));
        fsyncDirSync(canonical);
      }
    }
  } finally {
    releaseLockSync(lock);
  }
  return await openStateStore(canonical, { kind, fence: options.fence });
}

export function remoteTargetIdOf(dir: string): string {
  return targetIdOf(dir, "remote");
}

export function verifyInfoFromInspection(inspection: StorageInspection): RemoteVerifyInfo {
  return {
    targetId: inspection.targetId,
    remoteTargetId: inspection.targetId,
    verified: inspection.verified,
    hasState: inspection.hasState,
    fresh: inspection.fresh,
    generation: inspection.generation,
    seq: inspection.seq,
    lastOp: inspection.lastOp,
    stateBytes: inspection.stateBytes,
    stateSha256: inspection.stateSha256,
    pending: inspection.pending,
    errorCode: inspection.errorCode,
  };
}

export async function readRemoteStateVerified(dir: string): Promise<{ state: ScanState; meta: StoreMeta }> {
  const opened = await openStateStore(dir, { kind: "remote", readOnly: true });
  try {
    if (opened.mode === "unavailable" || !opened.state) throw opened.error ?? new StorageError("unavailable");
    return { state: opened.state, meta: opened.meta };
  } finally {
    await opened.store.close();
  }
}

export function remoteIdentityForHost(host: { target: string; port?: number | null; cacheDir?: string | null }): RemoteIdentity {
  return { target: host.target, port: host.port ?? null, cacheDir: host.cacheDir ?? null };
}
