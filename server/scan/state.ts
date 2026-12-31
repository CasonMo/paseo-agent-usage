import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { DEFAULT_ARCHIVE_RETENTION_DAYS, pruneArchivedHistoryAt } from "./archive-memory";
import { readStateVerified, saveStateVerified } from "./storage";
import { recordRecentCall } from "./recent-calls";
import {
  addBucketByKey,
  applyModelTuple,
  mergeBuckets,
  mergeSessionEntry,
  sanitizeBuckets,
  sanitizeSessions,
  seedLegacySessionBilled,
} from "./usage-aggregates";

export { addBucketByKey, mergeBuckets, mergeSessionEntry, sanitizeBuckets, sanitizeSessions };
export { archiveFileContribution, revokeArchivedFile, revokeFileContribution } from "./archive-memory";

export const STATE_VERSION = 13;
export { DEFAULT_ARCHIVE_RETENTION_DAYS };

/** Compact per-model token tuple `[input, output, cacheRead, cacheWrite]`. */
export type TokenTuple = [number, number, number, number];

/** Usage aggregate for one hour bucket. Bucket keys start with an hour key `YYYY-MM-DDTHH`. */
export interface UsageBucket {
  r: number;
  i: number;
  o: number;
  cr: number;
  cw: number;
  rz: number;
  cost: number;
  credits: number;
  /** Tokens `[i, o, cr, cw]` from calls with `cost > 0`, so unbilled calls in the same bucket still estimate. */
  bt?: TokenTuple;
}

/** The last usage recorded for one Claude message id, so streaming snapshots replace instead of add. */
export interface RecentContribution {
  id: string;
  d: string;
  m: string;
  p: string;
  i: number;
  o: number;
  cr: number;
  cw: number;
  rz: number;
}

/** One normalized model call, kept for the per-agent request log (bounded ring buffer). */
export interface CallRecord {
  t: number;
  m: string;
  p: string;
  s: string;
  i: number;
  o: number;
  cr: number;
  cw: number;
  rz: number;
  cost: number;
  credits: number;
  id?: string;
  /** Originating local log path for surgical `state.recent` cleanup on shrink/reappear. */
  f?: string;
}

export interface CodexForkState {
  forked: boolean;
  point: number | null;
  baselineDone: boolean;
  firstTs: number | null;
}

/** Compact per-model token tuple `[input, output, cacheRead, cacheWrite]` stored on sessions. */
export type SessionModelTokens = TokenTuple;

/** Per-session aggregate, keyed `harness \u0001 sessionId` in `ScanState.sessions`.
 *  `s`/`e` are the first/last counted call timestamps; fields mirror UsageBucket.
 *  `title` is a short human label (first user message or summary), first win. */
export interface SessionEntry {
  s: number;
  e: number;
  r: number;
  i: number;
  o: number;
  cr: number;
  cw: number;
  rz: number;
  cost: number;
  credits: number;
  p: string;
  title?: string;
  /** Optional per-model token breakdown for dynamic report-time cost estimation. */
  models?: Record<string, SessionModelTokens>;
  /** Per-model tokens `[i, o, cr, cw]` from calls with `cost > 0`, so unbilled turns still estimate. */
  bt?: Record<string, SessionModelTokens>;
}

/** Per-file snapshot retained in `ArchiveState.files` so temporarily missing files revoke cleanly on reappear. */
export interface ArchivedFileState {
  buckets?: Record<string, UsageBucket>;
  sessions?: Record<string, SessionEntry>;
  ledgerFrom0?: boolean;
}

/** Archived usage from source files that have been deleted/purged from disk. */
export interface ArchiveState {
  buckets: Record<string, UsageBucket>;
  sessions: Record<string, SessionEntry>;
  files?: Record<string, ArchivedFileState>;
}

/** Per-conversation projection for Antigravity CLI so deleted DBs remain archived. */
export interface AgyConversationArchive {
  buckets: Record<string, UsageBucket>;
  session?: SessionEntry;
  /** Dedup keys of calls counted in this conversation so archived DBs keep `replayed` seeded. */
  keys?: string[];
  /** True only once the source `.db` file has vanished from disk. */
  archived?: true;
}

/** Keeps the sessions index bounded (≈1MB): counted requests drop dead entries,
 *  and once the cap is hit the oldest sessions are evicted first. */
const SESSION_KEEP_LIMIT = 8000;

export function pruneSessions(sessions: Record<string, SessionEntry>): void {
  for (const key of Object.keys(sessions)) {
    const entry = sessions[key];
    if (!entry || entry.r <= 0) delete sessions[key];
  }
  const keys = Object.keys(sessions);
  if (keys.length <= SESSION_KEEP_LIMIT) return;
  keys.sort((a, b) => (sessions[b]?.e ?? 0) - (sessions[a]?.e ?? 0));
  for (const key of keys.slice(SESSION_KEEP_LIMIT)) delete sessions[key];
}

export interface SessionDelta {
  /** Counted call timestamp; establishes the session start/end. Revokes omit it. */
  t?: number;
  /** Request count delta: +1 per counted call, negative revokes mirror bucket deltas. */
  r: number;
  i?: number;
  o?: number;
  cr?: number;
  cw?: number;
  rz?: number;
  cost?: number;
  credits?: number;
  p?: string;
  /** Model ID for this call; tracked compactly for report-time cost estimation. */
  model?: string;
  /** Human label; only the first non-empty value wins so later calls keep it. */
  title?: string;
}

/** Applies one normalized call to a session's aggregate. Unknown sessions only
 *  materialize for positive deltas, so revoke passes cannot resurrect entries. */
export function applySession(sessions: Record<string, SessionEntry>, harness: string, sid: string, delta: SessionDelta): void {
  if (!sid) return;
  const key = `${harness}\u0001${sid}`;
  let entry = sessions[key];
  const isNew = !entry;
  if (!entry) {
    if (delta.r <= 0) return;
    entry = { s: delta.t ?? 0, e: delta.t ?? 0, r: 0, i: 0, o: 0, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0, p: delta.p ?? "" };
    sessions[key] = entry;
  } else if (delta.r > 0 && entry.cost > 0 && entry.bt === undefined) {
    seedLegacySessionBilled(entry);
  }
  const di = delta.i ?? 0;
  const do_ = delta.o ?? 0;
  const dcr = delta.cr ?? 0;
  const dcw = delta.cw ?? 0;
  const dcost = delta.cost ?? 0;
  entry.r += delta.r;
  entry.i += di;
  entry.o += do_;
  entry.cr += dcr;
  entry.cw += dcw;
  entry.rz += delta.rz ?? 0;
  entry.cost += dcost;
  entry.credits += delta.credits ?? 0;
  entry.models = applyModelTuple(entry.models, delta.model, di, do_, dcr, dcw);
  if (!isNew && entry.bt !== undefined) {
    if (dcost > 0) entry.bt = applyModelTuple(entry.bt, delta.model, di, do_, dcr, dcw);
  } else if (dcost > 0) {
    entry.bt = applyModelTuple(entry.bt, delta.model, di, do_, dcr, dcw);
  }
  if (entry.cost <= 0 && entry.bt) delete entry.bt;
  if (delta.p) entry.p = delta.p;
  if (delta.title && !entry.title) entry.title = delta.title;
  if (typeof delta.t === "number" && Number.isFinite(delta.t)) {
    if (entry.s === 0 || delta.t < entry.s) entry.s = delta.t;
    if (delta.t > entry.e) entry.e = delta.t;
  }
}

export interface FileState {
  offset: number;
  size: number;
  mtimeMs: number;
  project?: string;
  model?: string;
  session?: string;
  /** First user message captured for the session label (claude/codex/pi). */
  sessionTitle?: string;
  /** Codex fork bookkeeping: a forked rollout's baseline/replay part is not usage. */
  codexFork?: CodexForkState;
  /** Last seen Codex cumulative totals: [input, cached, cacheWrite, output, reasoning, total]. */
  totals?: number[];
  recent?: RecentContribution[];
  /** Per-file bucket contribution for surgical shrink recovery and purge-proof archiving. */
  buckets?: Record<string, UsageBucket>;
  /** Per-file session contribution for surgical shrink recovery and purge-proof archiving. */
  sessions?: Record<string, SessionEntry>;
  /** True only when this file's bucket/session ledger has been recorded completely from offset 0. */
  ledgerFrom0?: boolean;
}

export interface RemoteHostState {
  target: string;
  buckets: Record<string, UsageBucket>;
  recent: Record<string, CallRecord[]>;
  sessions: Record<string, SessionEntry>;
  lastPullAt: number | null;
  lastAttemptAt: number | null;
  lastError: string | null;
  node: string | null;
  generatedAt: number | null;
}

/** OpenCode scan cursor. `watermark`/`lastId` track the v2 `session_message`
 *  table (or the v1 `message` table when no v2 projection exists).
 *  `legacyWatermark`/`legacyLastId` track the frozen v1 table in a database
 *  that has both generations. `seen` is a bounded ledger of counted message
 *  ids, used while a cursor is held for an in-flight row and for the v1/v2
 *  overlap during a migration. */
export interface OpenCodeState {
  watermark: number;
  lastId: string;
  legacyWatermark?: number;
  legacyLastId?: string;
  seen?: string[];
}

export interface ScanState {
  version: typeof STATE_VERSION;
  buckets: Record<string, UsageBucket>;
  /** Per-session aggregates for locally scanned logs, keyed `harness \u0001 sessionId`. */
  sessions: Record<string, SessionEntry>;
  files: Record<string, FileState>;
  recent: Record<string, CallRecord[]>;
  opencode: OpenCodeState;
  /**
   * Pi cross-file dedup ledger: "entryId@timestamp" keys of every counted
   * message. Pi fork / sub-run files copy messages from their parent, so the
   * same key can appear in several files; only the first occurrence counts.
   */
  pi: { seen: string[] };
  /** Projections pulled from remote machines over SSH, keyed by host name. */
  hosts: Record<string, RemoteHostState>;
  /** Durable archive of vanished log files (survives source deletion and active-file shrinks). */
  archive?: ArchiveState;
  /** Per-conversation Antigravity projections so deleted DBs stay archived. */
  agy?: Record<string, AgyConversationArchive>;
  meta: { lastScanAt: number | null; scanError: string | null };
}

export { MAX_RECENT_PER_AGENT } from "./recent-calls";

export function emptyState(): ScanState {
  return {
    version: STATE_VERSION,
    buckets: {},
    sessions: {},
    files: {},
    recent: {},
    opencode: { watermark: 0, lastId: "" },
    pi: { seen: [] },
    hosts: {},
    meta: { lastScanAt: null, scanError: null },
  };
}

export function resolvePaseoHome(env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  const raw = env.PASEO_HOME?.trim();
  const fallback = join(home, ".paseo");
  if (!raw) return fallback;
  if (raw === "~") return home;
  if (raw.startsWith("~/")) return resolve(home, raw.slice(2));
  if (isAbsolute(raw)) return resolve(raw);
  return fallback;
}

export function pluginDataDir(): string {
  return join(resolvePaseoHome(), "plugin-data", "agent-usage-plugin");
}

/** Bucket keys are `hourKey \u0001 harness \u0001 model \u0001 project`, where hourKey is `YYYY-MM-DDTHH`. */
export function bucketKey(hourKey: string, harness: string, model: string, project: string): string {
  return [hourKey, harness, model, project].join("\u0001");
}

export function addBucket(
  buckets: Record<string, UsageBucket>,
  hourKey: string,
  harness: string,
  model: string,
  project: string,
  delta: Partial<UsageBucket> & { r: number },
): void {
  addBucketByKey(buckets, bucketKey(hourKey, harness, model, project), delta);
}

/** Applies a bucket delta to both the global state and the owning file's contribution ledger. */
export function recordFileBucket(
  state: ScanState,
  fileBuckets: Record<string, UsageBucket>,
  hourKey: string,
  harness: string,
  model: string,
  project: string,
  delta: Partial<UsageBucket> & { r: number },
): void {
  addBucket(state.buckets, hourKey, harness, model, project, delta);
  addBucket(fileBuckets, hourKey, harness, model, project, delta);
}

/** Applies a session delta to both the global state and the owning file's contribution ledger. */
export function recordFileSession(
  state: ScanState,
  fileSessions: Record<string, SessionEntry>,
  harness: string,
  sid: string,
  delta: SessionDelta,
): void {
  applySession(state.sessions, harness, sid, delta);
  applySession(fileSessions, harness, sid, delta);
}

/**
 * Prunes archived (vanished-source) history older than `retentionDays`.
 * `retentionDays <= 0` means unlimited retention (no pruning).
 * Live files currently on disk are never pruned here.
 */
export function pruneArchivedHistory(
  state: ScanState,
  retentionDays: number = DEFAULT_ARCHIVE_RETENTION_DAYS,
  now = Date.now(),
): void {
  pruneArchivedHistoryAt(state, retentionDays, now);
}

/**
 * Appends a call to the per-agent ring buffer. When `replaceId` matches a recent
 * record (Claude streaming snapshots), the existing entry is replaced in place.
 */
export function recordCall(state: ScanState, harness: string, record: CallRecord, replaceId?: string): void {
  recordRecentCall(state.recent, harness, record, replaceId);
}

function sanitizeArchiveFiles(raw: unknown): Record<string, ArchivedFileState> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const files: Record<string, ArchivedFileState> = {};
  for (const [filePath, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!filePath || !value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const buckets = record.buckets ? sanitizeBuckets(record.buckets) : undefined;
    const sessions = record.sessions ? sanitizeSessions(record.sessions) : undefined;
    const hasBuckets = Boolean(buckets && Object.keys(buckets).length > 0);
    const hasSessions = Boolean(sessions && Object.keys(sessions).length > 0);
    if (!hasBuckets && !hasSessions) continue;
    const entry: ArchivedFileState = {};
    if (hasBuckets) entry.buckets = buckets;
    if (hasSessions) entry.sessions = sessions;
    if (record.ledgerFrom0 === true) entry.ledgerFrom0 = true;
    files[filePath] = entry;
  }
  return Object.keys(files).length > 0 ? files : undefined;
}

function sanitizeAgyArchive(raw: unknown): Record<string, AgyConversationArchive> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, AgyConversationArchive> = {};
  for (const [sid, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!sid || !value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const buckets = sanitizeBuckets(record.buckets);
    const sessionMap = record.session ? sanitizeSessions({ s: record.session }) : {};
    const session = sessionMap.s;
    const keys = Array.isArray(record.keys) ? record.keys.filter((item): item is string => typeof item === "string") : undefined;
    if (Object.keys(buckets).length > 0 || session) {
      const entry: AgyConversationArchive = session ? { buckets, session } : { buckets };
      if (keys && keys.length > 0) entry.keys = keys;
      if (record.archived === true) entry.archived = true;
      out[sid] = entry;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function loadState(dir: string): Promise<ScanState> {
  return await readStateVerified(dir);
}

export async function saveState(dir: string, state: ScanState): Promise<void> {
  await saveStateVerified(dir, state);
}
