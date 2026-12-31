import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { normalizeModelId } from "../shared/pricing";
import { AGENT_IDS, AGENT_LABELS, DEFAULT_ARCHIVE_RETENTION_DAYS, customModelPriceSchema, dashboardConfigSchema } from "../shared/usage";
import type { CustomModelPriceConfig, UsageAgentReport, UsageAgentSetItem, UsageAgentToggle, UsageGranularity, UsageHostForm, UsageHostListItem, UsageOrigin, UsagePart, UsagePrefs, UsageQueryInput, UsageQueryOutput, UsageRangeKey, UsageReport, UsageViewData, UsageViewResult } from "../shared/usage";
import { buildAgentReport, buildReport, buildUsageQuery, type HostView, type ScanInfo } from "./report";
import { setServerLocale, st } from "./i18n";
import { UsageQueryCache, queryFreshnessDeadline, type QueryScopeKey } from "./query/cache";
import { applyHostForms, readHostsFile, serializeHostsFile } from "./remote/hosts-file";
import { pullHost, testHost, verifyHostCache, type HostConfig } from "./remote/ssh";
import { AGY } from "./scan/agy";
import { scanAll } from "./scan/scanner";
import { emptyState, pluginDataDir, pruneArchivedHistory, pruneSessions, sanitizeBuckets as sanitizeStateBuckets, sanitizeSessions as sanitizeStateSessions, type CallRecord, type RemoteHostState, type ScanState } from "./scan/state";
import { openStateStore, remoteIdentityForHost, StorageError, type RemoteVerifyInfo, type StateStore, type StoreBatch, type WriteFence } from "./scan/storage";
import { num } from "./scan/util";

export interface UsageService {
  report(range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageReport>;
  agentReport(agent: string, range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageAgentReport>;
  query(input: UsageQueryInput): Promise<UsageQueryOutput>;
  agentsGet(): Promise<{ agents: UsageAgentToggle[] }>;
  agentsSet(agents: UsageAgentSetItem[]): Promise<{ saved: boolean; error: string | null }>;
  prefsGet(locale?: "zh" | "en"): Promise<UsagePrefs>;
  prefsSet(prefs: UsagePrefs): Promise<{ saved: boolean; error: string | null }>;
  refresh(): Promise<{ started: boolean }>;
  hostsList(): Promise<{ hosts: UsageHostListItem[] }>;
  hostsSet(forms: UsageHostForm[]): Promise<{ saved: boolean; error: string | null }>;
  hostTest(form: UsageHostForm): Promise<{ ok: boolean; detail: string }>;
  markDirty(): void;
  stop(): Promise<void>;
}

interface Projection {
  generatedAt?: unknown;
  node?: unknown;
  buckets?: unknown;
  sessions?: unknown;
  recent?: unknown;
  commit?: unknown;
}

interface ProjectionCommit {
  generation: string;
  seq: number;
  batchId: string;
  op: string | null;
  stateBytes: number;
  stateSha256: string;
  targetId: string;
}

function parseProjectionCommit(raw: unknown): ProjectionCommit | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.generation !== "string" ||
    !record.generation ||
    typeof record.seq !== "number" ||
    !Number.isInteger(record.seq) ||
    record.seq < 0 ||
    typeof record.batchId !== "string" ||
    !record.batchId ||
    (record.op !== null && typeof record.op !== "string") ||
    typeof record.stateBytes !== "number" ||
    typeof record.stateSha256 !== "string" ||
    typeof record.targetId !== "string" ||
    !record.targetId
  ) {
    return null;
  }
  return {
    generation: record.generation,
    seq: record.seq,
    batchId: record.batchId,
    op: record.op as string | null,
    stateBytes: record.stateBytes,
    stateSha256: record.stateSha256,
    targetId: record.targetId,
  };
}

function isValidProjection(projection: Projection | null): projection is Projection {
  if (!projection) return false;
  if (!projection.buckets || typeof projection.buckets !== "object" || Array.isArray(projection.buckets)) return false;
  if (!projection.sessions || typeof projection.sessions !== "object" || Array.isArray(projection.sessions)) return false;
  if (!projection.recent || typeof projection.recent !== "object" || Array.isArray(projection.recent)) return false;
  return parseProjectionCommit(projection.commit) !== null;
}

function parseRemoteVerify(raw: Record<string, unknown>): RemoteVerifyInfo | null {
  if (typeof raw.targetId !== "string") return null;
  if (typeof raw.verified !== "boolean" || typeof raw.hasState !== "boolean" || typeof raw.fresh !== "boolean") return null;
  if (raw.generation !== null && typeof raw.generation !== "string") return null;
  if (typeof raw.seq !== "number" || !Number.isFinite(raw.seq)) return null;
  if (raw.lastOp !== null && typeof raw.lastOp !== "string") return null;
  if (typeof raw.stateBytes !== "number") return null;
  if (raw.stateSha256 !== null && typeof raw.stateSha256 !== "string") return null;
  if (typeof raw.pending !== "boolean") return null;
  if (raw.error !== null && typeof raw.error !== "string") return null;
  return {
    targetId: raw.targetId,
    remoteTargetId: raw.targetId,
    verified: raw.verified,
    hasState: raw.hasState,
    fresh: raw.fresh,
    generation: raw.generation,
    seq: raw.seq,
    lastOp: raw.lastOp,
    stateBytes: raw.stateBytes,
    stateSha256: raw.stateSha256,
    pending: raw.pending,
    errorCode: raw.error as RemoteVerifyInfo["errorCode"],
  };
}

const HOST_MIN_INTERVAL_MS = 10 * 60 * 1000;
const HOSTS_FILE = "hosts.json";
const AGENTS_FILE = "agents.json";
const PREFS_FILE = "prefs.json";
const AGENT_ORDER = AGENT_IDS;

/** Agents included in statistics and scanning. */
function defaultAgentsConfig(): Record<string, boolean> {
  const config: Record<string, boolean> = {};
  for (const id of AGENT_ORDER) config[id] = true;
  return config;
}

function defaultPrefs(): UsagePrefs {
  return { language: "auto", refreshMinutes: 30, coCreateDismissed: false };
}

const RANGE_VALUES = new Set(["24h", "today", "7d", "30d", "12w", "12m", "custom"]);
const GRANULARITY_VALUES = new Set(["hour", "day", "week", "month"]);

function sanitizeCustomPrices(raw: unknown): CustomModelPriceConfig[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const byKey = new Map<string, CustomModelPriceConfig>();
  for (const item of raw) {
    if (byKey.size >= 100) break;
    const parsed = customModelPriceSchema.safeParse(item);
    if (!parsed.success) continue;
    const entry = parsed.data;
    const key = normalizeModelId(entry.model);
    if (!key) continue;
    const clean: CustomModelPriceConfig = { model: entry.model.trim() };
    const mapTo = entry.mapTo?.trim();
    if (mapTo) clean.mapTo = mapTo;
    if (entry.input !== undefined) clean.input = entry.input;
    if (entry.output !== undefined) clean.output = entry.output;
    if (entry.cacheRead !== undefined) clean.cacheRead = entry.cacheRead;
    if (entry.cacheWrite !== undefined) clean.cacheWrite = entry.cacheWrite;
    if (!clean.mapTo && clean.input === undefined && clean.output === undefined && clean.cacheRead === undefined && clean.cacheWrite === undefined) {
      continue;
    }
    byKey.set(key, clean);
  }
  const list = [...byKey.values()];
  return list.length > 0 ? list : undefined;
}

function sanitizePrefs(raw: unknown): UsagePrefs {
  const next = defaultPrefs();
  if (raw && typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    if (record.language === "auto" || record.language === "zh" || record.language === "en") next.language = record.language;
    if (typeof record.refreshMinutes === "number" && Number.isFinite(record.refreshMinutes)) {
      const minutes = Math.round(record.refreshMinutes);
      if (minutes >= 0 && minutes <= 1440) next.refreshMinutes = minutes;
    }
    if (record.coCreateDismissed === true) next.coCreateDismissed = true;
    if (typeof record.localAlias === "string") {
      const alias = record.localAlias.trim().slice(0, 40);
      if (alias) next.localAlias = alias;
    }
    if (typeof record.defaultRange === "string" && RANGE_VALUES.has(record.defaultRange)) {
      next.defaultRange = record.defaultRange as UsageRangeKey;
    }
    if (typeof record.defaultGranularity === "string" && GRANULARITY_VALUES.has(record.defaultGranularity)) {
      next.defaultGranularity = record.defaultGranularity as UsageGranularity;
    }
    if (typeof record.monthlyBudgetUsd === "number" && Number.isFinite(record.monthlyBudgetUsd)) {
      next.monthlyBudgetUsd = Math.max(0, Math.min(1_000_000_000, record.monthlyBudgetUsd));
    }
    if (typeof record.archiveRetentionDays === "number" && Number.isFinite(record.archiveRetentionDays)) {
      const days = Math.round(record.archiveRetentionDays);
      if (days >= 0 && days <= 3650) next.archiveRetentionDays = days;
    }
    const customPrices = sanitizeCustomPrices(record.customModelPrices);
    if (customPrices) next.customModelPrices = customPrices;
    if (record.dashboard) {
      const parsed = dashboardConfigSchema.safeParse(record.dashboard);
      if (parsed.success) next.dashboard = parsed.data;
    }
  }
  return next;
}

function sanitizeRecent(raw: unknown): Record<string, CallRecord[]> {
  const recent: Record<string, CallRecord[]> = {};
  if (!raw || typeof raw !== "object") return recent;
  for (const [harness, list] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(list)) continue;
    const records: CallRecord[] = [];
    for (const item of list.slice(-400)) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      records.push({
        t: num(record.t),
        m: typeof record.m === "string" ? record.m : "",
        p: typeof record.p === "string" ? record.p : "",
        s: typeof record.s === "string" ? record.s : "",
        i: num(record.i),
        o: num(record.o),
        cr: num(record.cr),
        cw: num(record.cw),
        rz: num(record.rz),
        cost: num(record.cost),
        credits: num(record.credits),
        id: typeof record.id === "string" ? record.id : undefined,
      });
    }
    recent[harness] = records;
  }
  return recent;
}

function parseProjection(text: string): Projection | null {
  try {
    const parsed = JSON.parse(text) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Projection) : null;
  } catch {
    return null;
  }
}

export interface UsageServiceOptions {
  fence?: WriteFence;
  dir?: string;
}

export function createUsageService(options: UsageServiceOptions = {}): UsageService {
  const dir = options.dir ?? pluginDataDir();
  let state: ScanState = emptyState();
  let store: StateStore | null = null;
  let storageMode: "read-write" | "read-only" | "unavailable" = "unavailable";
  let storageError: Error | null = null;
  let lastCommittedJson = JSON.stringify(emptyState());
  let mutationChain: Promise<void> = Promise.resolve();
  let scanning = false;
  let dirty = false;
  let stopped = false;
  let done = 0;
  let total = 0;
  const tasks = new Set<Promise<unknown>>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let refreshTimer: ReturnType<typeof setInterval> | null = null;
  let prefs: UsagePrefs = defaultPrefs();
  let prefsAt = 0;
  let prefsRead: Promise<UsagePrefs> | null = null;
  let prefsWrite: Promise<void> = Promise.resolve();
  let hostConfigs: HostConfig[] = [];
  let hostConfigsAt = 0;
  let hostConfigGeneration = 0;
  let hostDisplaySignature = "[]";
  let agentsConfig: Record<string, boolean> = defaultAgentsConfig();
  let agentsConfigAt = 0;
  const pullingHosts = new Set<string>();
  const queryCache = new UsageQueryCache();

  function invalidateQueryCache(): void {
    queryCache.invalidate();
  }

  function setHostConfigs(next: HostConfig[]): void {
    const previous = JSON.stringify(hostConfigs);
    hostConfigs = next;
    hostConfigsAt = Date.now();
    if (JSON.stringify(next) !== previous) hostConfigGeneration += 1;
    const signature = JSON.stringify(next.filter((host) => host.enabled).map((host) => host.name));
    if (signature !== hostDisplaySignature) {
      hostDisplaySignature = signature;
      invalidateQueryCache();
    }
  }

  function track<T>(task: Promise<T>): Promise<T> {
    tasks.add(task);
    void task.then(
      () => undefined,
      () => undefined,
    ).finally(() => tasks.delete(task));
    return task;
  }

  const loaded = (async () => {
    try {
      const opened = await openStateStore(dir, { kind: "local", fence: options.fence, adoptWithoutFence: true });
      store = opened.store;
      storageMode = opened.mode;
      storageError = opened.error ? (opened.error as Error) : null;
      if (opened.state) {
        state = opened.state;
        if (opened.mode === "read-only") {
          state = {
            ...state,
            meta: {
              ...state.meta,
              scanError: state.meta.scanError ?? st("只读模式：未取得写入隔离", "Read-only: write isolation is not established"),
            },
          };
        }
      } else {
        state = emptyState();
        if (opened.error) state.meta.scanError = opened.error.message;
      }
    } catch (error) {
      storageMode = "unavailable";
      storageError = error instanceof Error ? error : new Error("Storage unavailable");
      state = emptyState();
      state.meta.scanError = storageError.message;
    }
    lastCommittedJson = JSON.stringify(state);
    if (storageMode === "unavailable") {
      console.error("[agent-usage] storage unavailable:", storageError instanceof StorageError ? storageError.code : "read");
    }
  })();

  function writable(): boolean {
    return !stopped && Boolean(store) && storageMode === "read-write" && Boolean(store?.writable());
  }

  function ensureAvailable(): void {
    if (storageMode === "unavailable") throw storageError ?? new StorageError("unavailable");
  }

  function errorText(): string {
    const message = storageError instanceof Error ? storageError.message : st("存储写入失败", "Storage write failed");
    return st("保存失败：", "Save failed: ") + message;
  }

  function withMutation<T>(task: () => Promise<T>): Promise<T> {
    const result = mutationChain.then(task, task);
    mutationChain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  function restoreState(json: string): void {
    const restored = JSON.parse(json) as ScanState;
    for (const key of Object.keys(state)) delete (state as unknown as Record<string, unknown>)[key];
    Object.assign(state, restored);
  }

  async function commitBatch(batch: StoreBatch): Promise<boolean> {
    await loaded;
    if (!writable() || !store) return false;
    try {
      await store.commit({ ...batch, op: batch.op ?? null });
      if (batch.stateJson !== undefined) lastCommittedJson = batch.stateJson;
      return true;
    } catch (error) {
      storageError = error instanceof Error ? error : new Error("Storage write failed");
      if (store.mode !== "read-write") storageMode = store.mode;
      restoreState(lastCommittedJson);
      console.error("[agent-usage] storage commit failed:", error instanceof StorageError ? error.code : "write");
      return false;
    }
  }

  async function refreshAgentsConfig(force: boolean): Promise<Record<string, boolean>> {
    if (!force && Date.now() - agentsConfigAt < 60_000) return agentsConfig;
    agentsConfigAt = Date.now();
    try {
      const parsed = JSON.parse(await readFile(join(dir, AGENTS_FILE), "utf8")) as Record<string, unknown>;
      const next = defaultAgentsConfig();
      for (const id of AGENT_ORDER) {
        if (typeof parsed?.[id] === "boolean") next[id] = parsed[id] as boolean;
      }
      agentsConfig = next;
    } catch {
      agentsConfig = defaultAgentsConfig();
    }
    return agentsConfig;
  }

  function enabledHarnesses(): ReadonlySet<string> {
    return new Set(AGENT_ORDER.filter((id) => agentsConfig[id] !== false));
  }

  async function refreshPrefs(force: boolean): Promise<UsagePrefs> {
    if (!force && Date.now() - prefsAt < 60_000) return prefs;
    if (prefsRead) return prefsRead;
    prefsRead = (async () => {
      try {
        const parsed = JSON.parse(await readFile(join(dir, PREFS_FILE), "utf8")) as unknown;
        prefs = sanitizePrefs(parsed);
      } catch {
        prefs = defaultPrefs();
      }
      prefsAt = Date.now();
      applyPrefs();
      return prefs;
    })().finally(() => {
      prefsRead = null;
    });
    return prefsRead;
  }

  function applyPrefs(): void {
    if (prefs.language === "zh" || prefs.language === "en") setServerLocale(prefs.language);
    scheduleRefreshTimer();
  }

  function enqueuePrefsWrite<T>(task: () => Promise<T>): Promise<T> {
    const result = prefsWrite.then(task, task);
    prefsWrite = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function prefsGet(locale?: "zh" | "en"): Promise<UsagePrefs> {
    await loaded;
    await refreshPrefs(false);
    if (prefs.language === "auto" && locale) setServerLocale(locale);
    return { ...prefs };
  }

  function prefsSet(next: UsagePrefs): Promise<{ saved: boolean; error: string | null }> {
    return enqueuePrefsWrite(async () => {
      await loaded;
      if (!writable()) return { saved: false, error: errorText() };
      await refreshPrefs(false);
      const result = await withMutation(async () => {
        const sanitized = sanitizePrefs(next);
        // Dismissal is permanent for this installation: an older client or a stale
        // settings snapshot must not bring the banner back.
        if (prefs.coCreateDismissed) sanitized.coCreateDismissed = true;
        const previousRetention = prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
        const nextRetention = sanitized.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
        const shorten = nextRetention > 0 && (previousRetention === 0 || nextRetention < previousRetention);
        const saved = await commitBatch({
          prefs: sanitized,
          stateJson: lastCommittedJson,
          ...(shorten ? { backup: true } : {}),
        });
        if (!saved) return { saved: false, error: errorText(), shorten: false, nextRetention: 0 };
        prefs = sanitized;
        prefsAt = Date.now();
        applyPrefs();
        invalidateQueryCache();
        return { saved: true, error: null, shorten, nextRetention };
      });
      if (result.saved && result.shorten && result.nextRetention) {
        if (scanning) {
          dirty = true;
        } else {
          await withMutation(async () => {
            const latest = prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
            pruneArchivedHistory(state, latest || result.nextRetention!);
            pruneSessions(state.sessions);
            for (const host of Object.values(state.hosts ?? {})) if (host?.sessions) pruneSessions(host.sessions);
            await commitBatch({ stateJson: JSON.stringify(state), backup: true });
          });
        }
      }
      return { saved: result.saved, error: result.error };
    });
  }

  /** Pull cadence for hosts follows the user's refresh setting (bounded by the 10-min default). */
  function hostDueIntervalMs(): number {
    if (prefs.refreshMinutes <= 0) return HOST_MIN_INTERVAL_MS;
    return Math.max(60_000, Math.min(HOST_MIN_INTERVAL_MS, prefs.refreshMinutes * 60_000 - 5_000));
  }

  /** (Re)creates the periodic refresh timer; 0 minutes disables scheduled refresh. */
  function scheduleRefreshTimer(): void {
    if (refreshTimer) {
      clearInterval(refreshTimer);
      refreshTimer = null;
    }
    if (stopped || prefs.refreshMinutes <= 0) return;
    const intervalMs = Math.max(60_000, prefs.refreshMinutes * 60_000);
    refreshTimer = setInterval(() => {
      if (stopped) return;
      dirty = true; // bypass the freshness gate so the tick always rescans
      void track(startScan(false));
      if (writable()) void track(pullHosts(false));
    }, intervalMs);
    refreshTimer.unref?.();
  }

  async function refreshHostConfigs(force: boolean): Promise<HostConfig[]> {
    if (!force && Date.now() - hostConfigsAt < 60_000) return hostConfigs;
    setHostConfigs(await readHostsFile(dir));
    return hostConfigs;
  }

  function hostViews(): HostView[] {
    return hostConfigs
      .filter((host) => host.enabled)
      .map((host) => {
        const entry = state.hosts[host.name];
        const status: HostView["status"] = pullingHosts.has(host.name) ? "pulling" : !entry ? "never" : entry.lastError ? "error" : "ok";
        return {
          name: host.name,
          target: host.target,
          status,
          lastPullAt: entry?.lastPullAt ?? null,
          lastError: entry?.lastError ? st("远端拉取未成功", "Remote pull did not succeed") : null,
        };
      });
  }

  async function pullHosts(force: boolean): Promise<void> {
    await loaded;
    if (!writable()) return;
    await refreshPrefs(false);
    if (stopped || !writable()) return;
    const retentionDays = prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
    const configs = (await refreshHostConfigs(true)).filter((host) => host.enabled);
    if (configs.length === 0) return;
    const now = Date.now();
    const due = configs.filter((host) => {
      if (pullingHosts.has(host.name)) return false;
      const entry = state.hosts[host.name];
      const lastAttempt = entry?.lastAttemptAt ?? entry?.lastPullAt;
      return force || !lastAttempt || now - lastAttempt > hostDueIntervalMs();
    });
    if (due.length === 0) return;
    for (const host of due) pullingHosts.add(host.name);
    try {
      for (const host of due) {
        if (stopped || !writable() || !store) return;
        const op = `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        const identity = remoteIdentityForHost(host);
        let unsettled = false;
        try {
          const ledger = await store.remoteState(identity);
          unsettled = Boolean(ledger && (ledger.state === "unknown" || ledger.pending));
        } catch {
          unsettled = true;
        }
        if (unsettled) {
          const verified = await verifyHostCache(host, dir);
          const info = verified.ok && verified.verify ? parseRemoteVerify(verified.verify) : null;
          if (info) {
            const settled = await withMutation(async () => {
              if (!store || !writable()) return null;
              try {
                return await store.settleRemote(identity, info);
              } catch {
                return null;
              }
            });
            if (settled && settled.outcome !== "unknown") {
              console.log(`[agent-usage] host ${host.name} remote write state verified (${settled.outcome}); pull deferred`);
            }
          }
          void verified;
          continue;
        }
        try {
          await store.beginRemote(identity, op, host.name);
        } catch (error) {
          console.warn(`[agent-usage] host ${host.name} pull blocked:`, error instanceof StorageError ? error.code : "remote");
          await withMutation(() =>
            commitHostError(host, st("远端写入状态未知，等待只读核验", "Remote write state is unknown; read-only verification required")),
          );
          continue;
        }
        const startedGeneration = hostConfigGeneration;
        const startedIdentity = JSON.stringify(identity);
        console.log(`[agent-usage] pulling host ${host.name} (${host.target})`);
        const result = await pullHost(host, dir, retentionDays, { op });
        await withMutation(async () => {
          if (!store || !writable()) return;
          const currentHost = hostConfigs.find((item) => item.name === host.name);
          const configStillMatches =
            hostConfigGeneration === startedGeneration &&
            currentHost !== undefined &&
            JSON.stringify(remoteIdentityForHost(currentHost)) === startedIdentity;
          const projection = result.ok ? parseProjection(result.stdout) : null;
          const commit = projection ? parseProjectionCommit(projection.commit) : null;
          if (!configStillMatches) {
            try {
              await store.completeRemote(identity, { ok: false, op, commit: null });
            } catch {}
            console.warn(`[agent-usage] host ${host.name} late response rejected after config change`);
            return;
          }
          let resolution: "no-new" | "has-new" | "unknown" = "unknown";
          if (result.ok && isValidProjection(projection) && commit) {
            try {
              resolution = (await store.completeRemote(identity, { ok: true, op, commit })).outcome;
            } catch {
              resolution = "unknown";
            }
          } else {
            try {
              await store.completeRemote(identity, { ok: false, op, commit: null });
            } catch {}
          }
          if (resolution !== "unknown" && result.ok && isValidProjection(projection)) {
            const next: RemoteHostState = {
              target: host.target,
              buckets: sanitizeStateBuckets(projection.buckets),
              recent: sanitizeRecent(projection.recent),
              sessions: sanitizeStateSessions(projection.sessions),
              lastPullAt: Date.now(),
              lastAttemptAt: Date.now(),
              lastError: null,
              node: typeof projection.node === "string" ? projection.node : null,
              generatedAt: typeof projection.generatedAt === "number" ? projection.generatedAt : null,
            };
            if (!(await commitHostEntry(host.name, next))) {
              console.warn(`[agent-usage] host ${host.name} projection was not persisted`);
            } else {
              console.log(`[agent-usage] host ${host.name} pulled: ${Object.keys(next.buckets).length} buckets, ${Object.keys(next.recent).length} agents`);
            }
          } else {
            const message = result.ok
              ? st("远端提交凭证不匹配，已保留旧投影", "Remote commit receipt did not match; keeping previous projection")
              : st("拉取失败，已保留旧投影", "Pull failed; keeping previous projection");
            await commitHostError(host, message);
            console.warn(`[agent-usage] host ${host.name} pull not accepted`);
          }
          invalidateQueryCache();
        });
      }
    } finally {
      for (const host of due) pullingHosts.delete(host.name);
    }
  }

  async function commitHostEntry(name: string, entry: RemoteHostState): Promise<boolean> {
    const candidate: ScanState = { ...state, hosts: { ...state.hosts, [name]: entry } };
    const json = JSON.stringify(candidate);
    const ok = await commitBatch({ stateJson: json });
    if (ok) state.hosts[name] = entry;
    return ok;
  }

  async function commitHostError(host: HostConfig, message: string): Promise<void> {
    const existing = state.hosts[host.name];
    const base: RemoteHostState = existing ?? {
      target: host.target,
      buckets: {},
      recent: {},
      sessions: {},
      lastPullAt: null,
      lastAttemptAt: null,
      lastError: null,
      node: null,
      generatedAt: null,
    };
    await commitHostEntry(host.name, { ...base, target: host.target, lastAttemptAt: Date.now(), lastError: message });
  }

  async function startScan(force: boolean): Promise<boolean> {
    await loaded;
    if (stopped || scanning || !writable()) return false;
    await refreshAgentsConfig(true);
    await refreshPrefs(false);
    if (stopped || scanning || !writable()) return false;
    const age = state.meta.lastScanAt ? Date.now() - state.meta.lastScanAt : Number.POSITIVE_INFINITY;
    // A version 13 cache may be fresh and still predate the agy scanner.
    const needsAgyScan = agentsConfig[AGY] !== false && state.recent[AGY] === undefined;
    if (!force && !dirty && !needsAgyScan && age < 5 * 60_000) return false;
    scanning = true;
    dirty = false;
    done = 0;
    total = 0;
    invalidateQueryCache();
    console.log(`[agent-usage] scan started${force ? " (manual)" : ""} [${[...enabledHarnesses()].join(",")}]`);
    void track((async () => {
      const startedAt = Date.now();
      let finished = false;
      try {
        await scanAll(
          state,
          {
            shouldStop: () => stopped,
            onProgress: (doneCount, totalCount) => {
              done = doneCount;
              total = totalCount;
            },
            onCheckpoint: async () => {
              if (stopped || !writable()) return;
              await withMutation(async () => {
                if (stopped || !writable()) return;
                const ok = await commitBatch({ stateJson: JSON.stringify(state) });
                if (!ok) throw storageError ?? new StorageError("write");
              });
            },
          },
          enabledHarnesses(),
          { archiveRetentionDays: prefs.archiveRetentionDays ?? DEFAULT_ARCHIVE_RETENTION_DAYS },
        );
        const completed = !stopped;
        if (!completed || stopped) {
          restoreState(lastCommittedJson);
          console.warn("[agent-usage] scan cancelled without saving");
          return;
        }
        await withMutation(async () => {
          pruneSessions(state.sessions);
          for (const host of Object.values(state.hosts ?? {})) if (host?.sessions) pruneSessions(host.sessions);
          state.meta.lastScanAt = Date.now();
          state.meta.scanError = null;
          const ok = await commitBatch({ stateJson: JSON.stringify(state) });
          if (!ok) throw storageError ?? new StorageError("write");
        });
        finished = true;
        console.log(`[agent-usage] scan finished in ${Math.round((Date.now() - startedAt) / 1000)}s (${Object.keys(state.buckets).length} buckets)`);
      } catch (error) {
        restoreState(lastCommittedJson);
        console.error("[agent-usage] scan failed:", error instanceof StorageError ? error.code : "scan error");
      } finally {
        scanning = false;
        invalidateQueryCache();
        if (finished && !stopped && writable()) void track(pullHosts(false));
      }
    })());
    return true;
  }

  function schedule(delayMs: number): void {
    if (timer || stopped || !writable()) return;
    timer = setTimeout(() => {
      timer = null;
      void track(startScan(false));
    }, delayMs);
    timer.unref?.();
  }

  async function report(range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageReport> {
    await loaded;
    ensureAvailable();
    await refreshHostConfigs(false);
    await refreshAgentsConfig(false);
    await refreshPrefs(false);
    if (writable()) {
      if (!state.meta.lastScanAt && !scanning) schedule(0);
      else if (dirty && !scanning) schedule(2_000);
    }
    return buildReport(
      state,
      range,
      { scanning, done, total },
      hostViews(),
      origin,
      enabledHarnesses(),
      custom,
      granularity ?? "day",
      prefs.customModelPrices,
    );
  }

  async function agentReport(agent: string, range: UsageRangeKey, origin?: string, custom?: { from?: string; to?: string }, granularity?: UsageGranularity): Promise<UsageAgentReport> {
    await loaded;
    ensureAvailable();
    await refreshAgentsConfig(false);
    await refreshPrefs(false);
    if (writable() && dirty && !scanning) schedule(2_000);
    return buildAgentReport(
      state,
      agent,
      range,
      origin,
      enabledHarnesses(),
      custom,
      granularity ?? "day",
      prefs.customModelPrices,
    );
  }

  type ViewQueryInput = Extract<UsageQueryInput, { kind: "view" }>;

  interface CachedToolbar {
    firstDay: string | null;
    agent?: string;
    label?: string;
    availableAgents: UsageViewResult["availableAgents"];
    origins: UsageOrigin[];
    todayDay: boolean;
    todayTokens?: number;
  }

  function normalizeViewInput(input: ViewQueryInput): ViewQueryInput {
    if (input.range === "custom" && input.from !== undefined && input.to !== undefined && input.from > input.to) {
      return { ...input, from: input.to, to: input.from };
    }
    return input;
  }

  function scopeBaseKey(input: Pick<QueryScopeKey, "range" | "origin" | "agent" | "from" | "to">, enabled: ReadonlySet<string>): string {
    return queryCache.baseKey({
      ...input,
      enabled: AGENT_IDS.filter((id) => enabled.has(id)).join(","),
      prices: JSON.stringify(prefs.customModelPrices ?? []),
    });
  }

  function toolbarOf(result: UsageViewResult): CachedToolbar {
    return {
      firstDay: result.firstDay,
      ...(result.agent !== undefined ? { agent: result.agent } : {}),
      ...(result.label !== undefined ? { label: result.label } : {}),
      availableAgents: result.availableAgents,
      origins: result.origins,
      todayDay: result.todayTokens !== undefined,
      ...(result.todayTokens !== undefined ? { todayTokens: result.todayTokens } : {}),
    };
  }

  function liveOrigins(origins: readonly UsageOrigin[], hosts: readonly HostView[]): UsageOrigin[] {
    const hostById = new Map(hosts.map((host) => [host.name, host]));
    return origins.map((origin) => {
      if (origin.id === "local") return { ...origin, status: "ok" as const, lastPullAt: null, lastError: null };
      const host = hostById.get(origin.id);
      if (!host) return origin;
      return { ...origin, status: host.status, lastPullAt: host.lastPullAt, lastError: host.lastError };
    });
  }

  function assembleToolbarView(toolbar: CachedToolbar, data: UsageViewData, hosts: readonly HostView[], todayDay: boolean): UsageViewResult {
    return {
      kind: "view",
      generatedAt: queryCache.now(),
      scanning,
      scanDone: Math.round(done),
      scanTotal: Math.round(total),
      scanError: state.meta.scanError,
      firstDay: toolbar.firstDay,
      ...(toolbar.agent !== undefined ? { agent: toolbar.agent } : {}),
      ...(toolbar.label !== undefined ? { label: toolbar.label } : {}),
      availableAgents: toolbar.availableAgents,
      origins: liveOrigins(toolbar.origins, hosts),
      ...(todayDay && toolbar.todayDay && toolbar.todayTokens !== undefined ? { todayTokens: toolbar.todayTokens } : {}),
      data,
    };
  }

  function buildViewWithCache(input: ViewQueryInput, requestedParts: readonly UsagePart[], deadline: number): UsageViewResult {
    const viewInput = normalizeViewInput(input);
    const parts = [...new Set(requestedParts)].sort();
    const scan: ScanInfo = { scanning, done, total };
    const hosts = hostViews();
    const enabled = enabledHarnesses();
    const prices = prefs.customModelPrices;
    const call = (nextParts: UsagePart[]): UsageViewResult => {
      const output = buildUsageQuery(state, { ...viewInput, parts: nextParts }, scan, hosts, enabled, prices);
      if (output.kind !== "view") throw new Error("usage query returned an unexpected kind");
      return output;
    };
    if (scanning) return call(parts);
    const base = scopeBaseKey(viewInput, enabled);
    const granularity = viewInput.granularity ?? "day";
    const cached = new Map<UsagePart, unknown>();
    const missing: UsagePart[] = [];
    for (const part of parts) {
      const hit = queryCache.read(base, part, granularity);
      if (hit) cached.set(part, hit.value);
      else missing.push(part);
    }
    const todayDay = viewInput.range === "today" && viewInput.origin === undefined && viewInput.agent === undefined && granularity === "day";
    const toolbar = queryCache.readToolbar(base) as CachedToolbar | undefined;
    const toolbarReady = toolbar !== undefined && (!todayDay || (toolbar.todayDay && toolbar.todayTokens !== undefined));
    if (missing.length === 0 && toolbarReady) {
      const data: Record<string, unknown> = {};
      for (const part of parts) data[part] = cached.get(part);
      return assembleToolbarView(toolbar, data as UsageViewData, hosts, todayDay);
    }
    const fresh = call(missing);
    queryCache.writeToolbar(base, toolbarOf(fresh), deadline);
    const data: Record<string, unknown> = {};
    for (const part of parts) {
      if (cached.has(part)) {
        data[part] = cached.get(part);
        continue;
      }
      if (!(part in fresh.data)) throw new Error(`usage query omitted requested part: ${part}`);
      const value = (fresh.data as Record<string, unknown>)[part];
      data[part] = value;
      queryCache.write(base, part, granularity, value, deadline);
    }
    return { ...fresh, data: data as UsageViewData };
  }

  function queryToday(deadline: number): UsageQueryOutput {
    const scan: ScanInfo = { scanning, done, total };
    const hosts = hostViews();
    const enabled = enabledHarnesses();
    const prices = prefs.customModelPrices;
    const base = scopeBaseKey({ range: "today" }, enabled);
    const hit = scanning ? undefined : queryCache.readSlot(base, "today");
    if (typeof hit === "number") return { kind: "today", totalTokens: hit, scanning };
    const output = buildUsageQuery(state, { kind: "today" }, scan, hosts, enabled, prices);
    if (output.kind !== "today") throw new Error("usage query returned an unexpected kind");
    if (!scanning) queryCache.writeSlot(base, "today", output.totalTokens, deadline);
    return { ...output, scanning };
  }

  function queryUnpriced(deadline: number): UsageQueryOutput {
    const scan: ScanInfo = { scanning, done, total };
    const hosts = hostViews();
    const enabled = enabledHarnesses();
    const prices = prefs.customModelPrices;
    const base = scopeBaseKey({ range: "30d" }, enabled);
    const hit = scanning ? undefined : queryCache.readSlot(base, "unpriced");
    if (Array.isArray(hit)) return { kind: "unpriced", unpricedModels: hit as string[] };
    const output = buildUsageQuery(state, { kind: "unpriced" }, scan, hosts, enabled, prices);
    if (output.kind !== "unpriced") throw new Error("usage query returned an unexpected kind");
    if (!scanning) queryCache.writeSlot(base, "unpriced", output.unpricedModels, deadline);
    return output;
  }

  async function query(input: UsageQueryInput): Promise<UsageQueryOutput> {
    await loaded;
    ensureAvailable();
    await refreshHostConfigs(false);
    await refreshAgentsConfig(false);
    await refreshPrefs(false);
    if (writable()) {
      if (!state.meta.lastScanAt && !scanning) schedule(0);
      else if (dirty && !scanning) schedule(2_000);
    }
    const startedAt = Date.now();
    const deadline = queryFreshnessDeadline(startedAt);
    const remaining = deadline - startedAt;
    const freshForMs = remaining < 10_000 ? Math.max(0, Math.min(10_000, Math.floor(remaining))) : undefined;
    const output =
      input.kind === "today"
        ? queryToday(deadline)
        : input.kind === "unpriced"
          ? queryUnpriced(deadline)
          : buildViewWithCache(input, input.parts, deadline);
    if (freshForMs === undefined) return output;
    return { ...output, freshForMs };
  }

  async function hostsList(): Promise<{ hosts: UsageHostListItem[] }> {
    await loaded;
    const hosts = await readHostsFile(dir);
    setHostConfigs(hosts);
    return {
      hosts: hosts.map((host) => ({
        name: host.name,
        target: host.target,
        enabled: host.enabled,
        port: host.port ?? null,
        identityFile: host.identityFile ?? "",
        passwordCommand: host.passwordCommand ?? "",
        nodePath: host.nodePath ?? "",
        cacheDir: host.cacheDir ?? "",
        timeoutMs: host.timeoutMs ?? null,
        hasPassword: Boolean(host.password),
      })),
    };
  }

  async function hostsSet(forms: UsageHostForm[]): Promise<{ saved: boolean; error: string | null }> {
    await loaded;
    if (!writable()) return { saved: false, error: errorText() };
    return await withMutation(async () => {
      const existing = await readHostsFile(dir);
      const { hosts, error } = applyHostForms(existing, forms);
      if (error) return { saved: false, error };
      const committed = JSON.parse(lastCommittedJson) as ScanState;
      const candidateHosts = JSON.parse(JSON.stringify(committed.hosts)) as Record<string, RemoteHostState>;
      const renames = new Map<string, string>();
      for (const form of forms) {
        const from = form.originalName?.trim();
        const to = form.name.trim();
        if (from && to && from !== to) renames.set(to, from);
      }
      if (renames.size > 0) {
        const moved = [...renames].flatMap(([to, from]) => {
          const entry = candidateHosts[from];
          return entry ? [[to, entry] as const] : [];
        });
        for (const from of renames.values()) delete candidateHosts[from];
        for (const [to, entry] of moved) candidateHosts[to] = entry;
      }
      const names = new Set(hosts.filter((host) => host.enabled).map((host) => host.name));
      for (const name of Object.keys(candidateHosts)) {
        if (!names.has(name)) delete candidateHosts[name];
      }
      for (const host of hosts) {
        if (!host.enabled) continue;
        const previousName = renames.get(host.name) ?? host.name;
        const before = existing.find((item) => item.name === previousName);
        const changed =
          !before ||
          before.target !== host.target ||
          before.enabled !== host.enabled ||
          before.port !== host.port ||
          before.identityFile !== host.identityFile ||
          before.password !== host.password ||
          before.passwordCommand !== host.passwordCommand ||
          before.nodePath !== host.nodePath ||
          before.cacheDir !== host.cacheDir ||
          before.timeoutMs !== host.timeoutMs;
        if (changed) {
          const entry = candidateHosts[host.name];
          if (entry) entry.lastAttemptAt = null;
          else
            candidateHosts[host.name] = {
              target: host.target,
              buckets: {},
              recent: {},
              sessions: {},
              lastPullAt: null,
              lastAttemptAt: null,
              lastError: null,
              node: null,
              generatedAt: null,
            };
        }
      }
      committed.hosts = candidateHosts;
      const saved = await commitBatch({ hostsText: serializeHostsFile(hosts), stateJson: JSON.stringify(committed) });
      if (!saved) return { saved: false, error: errorText() };
      state.hosts = candidateHosts;
      setHostConfigs(hosts);
      invalidateQueryCache();
      if (!stopped && writable()) void track(pullHosts(false));
      return { saved: true, error: null };
    });
  }

  async function hostTest(form: UsageHostForm): Promise<{ ok: boolean; detail: string }> {
    await loaded;
    const existing = await readHostsFile(dir);
    const previousName = form.originalName?.trim() || form.name.trim();
    const previous = existing.find((host) => host.name === previousName);
    const { hosts, error } = applyHostForms(previous ? [previous] : [], [form]);
    if (error) return { ok: false, detail: error };
    const host = hosts[0];
    if (!host) return { ok: false, detail: st("配置不完整", "Incomplete configuration") };
    return await testHost(host, dir);
  }

  async function agentsGet(): Promise<{ agents: UsageAgentToggle[] }> {
    await loaded;
    const config = await refreshAgentsConfig(true);
    return {
      agents: AGENT_ORDER.map((id) => ({ id, label: AGENT_LABELS[id] ?? id, enabled: config[id] !== false })),
    };
  }

  async function agentsSet(agents: UsageAgentSetItem[]): Promise<{ saved: boolean; error: string | null }> {
    await loaded;
    if (!writable()) return { saved: false, error: errorText() };
    const next = defaultAgentsConfig();
    for (const item of agents) {
      if (AGENT_ORDER.includes(item.id)) next[item.id] = item.enabled !== false;
    }
    return await withMutation(async () => {
      const saved = await commitBatch({ agents: next, stateJson: lastCommittedJson });
      if (!saved) return { saved: false, error: errorText() };
      agentsConfig = next;
      agentsConfigAt = Date.now();
      invalidateQueryCache();
      dirty = true;
      if (!scanning) schedule(500);
      return { saved: true, error: null };
    });
  }

  async function refresh(): Promise<{ started: boolean }> {
    await loaded;
    ensureAvailable();
    if (!writable()) return { started: false };
    invalidateQueryCache();
    const started = await startScan(true);
    if (!stopped && writable()) void track(pullHosts(true));
    return { started };
  }

  function markDirty(): void {
    if (!writable()) return;
    dirty = true;
    if (!scanning) schedule(4_000);
  }

  async function stop(): Promise<void> {
    stopped = true;
    if (timer) clearTimeout(timer);
    timer = null;
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = null;
    invalidateQueryCache();
    await loaded;
    while (tasks.size > 0) {
      await Promise.allSettled([...tasks]);
    }
    if (store) {
      await store.drain();
      await store.close();
      store = null;
    }
  }

  void loaded.then(() => {
    if (storageMode === "unavailable") return;
    void refreshPrefs(true);
    if (writable()) {
      schedule(1_000);
      void track(pullHosts(false));
    }
  });

  return { report, agentReport, query, agentsGet, agentsSet, refresh, hostsList, hostsSet, hostTest, prefsGet, prefsSet, markDirty, stop };
}
