import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";
import { fileURLToPath } from "node:url";
import { QueryClient, QueryObserver, environmentManager, focusManager, keepPreviousData } from "@tanstack/react-query";
import type { QueryObserverOptions } from "@tanstack/react-query";
import { buildAgentReport, buildReport } from "../server/report";
import { claudeRoots } from "../server/scan/claude";
import { codebuddyRoots } from "../server/scan/codebuddy";
import { codexRoots } from "../server/scan/codex";
import { opencodeDbPath } from "../server/scan/opencode";
import { piRoots } from "../server/scan/pi";
import { scanAll } from "../server/scan/scanner";
import { emptyState, pluginDataDir, saveState, type ScanState } from "../server/scan/state";
import { localHourKey } from "../server/scan/util";
import type { UsageAgentReport, UsageGranularity, UsageRangeKey, UsageReport } from "../shared/usage";

process.env.TZ = "Asia/Shanghai";
const FIXED_NOW_ISO = "2026-12-29T12:00:00+08:00";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const ROUNDS = 20;
const WARMUP = 3;
const HARNESSES = ["claude", "codex", "opencode", "pi", "codebuddy", "agy"] as const;
const PROJECTS = ["example-project-a", "example-project-b", "example-project-c", "example-project-d", "example-project-e", "example-project-f"];
const ENV_KEYS = ["HOME", "PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEBUDDY_CONFIG_DIR", "XDG_DATA_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"] as const;

const round4 = (value: number): number => Number(value.toFixed(4));

function stats(values: readonly number[]): { p50: number; p95: number; min: number; max: number } {
  const sorted = [...values].sort((left, right) => left - right);
  const pick = (fraction: number): number => {
    const index = (sorted.length - 1) * fraction;
    const low = Math.floor(index);
    const high = Math.ceil(index);
    const interpolated = low === high ? sorted[low]! : sorted[low]! + (sorted[high]! - sorted[low]!) * (index - low);
    return round4(interpolated);
  };
  return { p50: pick(0.5), p95: pick(0.95), min: round4(sorted[0]!), max: round4(sorted[sorted.length - 1]!) };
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

const flushMicrotasks = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
};
const measure = async (work: () => Promise<void>): Promise<number> => {
  const started = performance.now();
  await work();
  return performance.now() - started;
};

function buildReportState(): ScanState {
  const state = emptyState();
  const random = mulberry32(0x51a7e123);
  const models: Record<string, [string, string]> = {
    claude: ["claude-test-a", "claude-test-b"], codex: ["gpt-test-a", "gpt-test-b"], opencode: ["opencode-test-a", "opencode-test-b"],
    pi: ["pi-test-a", "pi-test-b"], codebuddy: ["codebuddy-test-a", "codebuddy-test-b"], agy: ["agy-test-a", "agy-test-b"],
  };
  const endHour = Math.floor(FIXED_NOW_MS / 3_600_000) * 3_600_000;
  const currentHourKey = localHourKey(FIXED_NOW_MS);
  for (let cursor = endHour - 59 * 24 * 3_600_000; cursor <= endHour; cursor += 3_600_000) {
    const hourKey = localHourKey(cursor);
    assert.ok(hourKey <= currentHourKey, "bucket key must not be in the future");
    for (const harness of HARNESSES) {
      const model = models[harness]![Math.floor(random() * 2)]!;
      const project = PROJECTS[Math.floor(random() * PROJECTS.length)]!;
      const calls = 1 + Math.floor(random() * 4);
      state.buckets[[hourKey, harness, model, project].join("\u0001")] = {
        r: calls, i: calls * (800 + Math.floor(random() * 5000)), o: calls * (120 + Math.floor(random() * 900)),
        cr: calls * (200 + Math.floor(random() * 4000)), cw: calls * Math.floor(random() * 400), rz: calls * Math.floor(random() * 120),
        cost: round4(random() * 0.4), credits: 0,
      };
    }
  }
  for (let index = 0; index < 900; index += 1) {
    const harness = HARNESSES[index % HARNESSES.length]!;
    const model = models[harness]![index % 2]!;
    const start = FIXED_NOW_MS - (index % 59 + 1) * 86_400_000 - (index % 23) * 3_600_000;
    const end = start + (5 + (index % 40)) * 60_000;
    assert.ok(end <= FIXED_NOW_MS, "session must not end in the future");
    const [input, output, cacheRead, cacheWrite] = [1000 + (index % 97) * 40, 200 + (index % 31) * 12, 3000 + (index % 71) * 90, 100 + (index % 17) * 8];
    state.sessions[`${harness}\u0001synthetic-session-${index}`] = {
      s: start, e: end, r: 2 + (index % 7), i: input, o: output, cr: cacheRead, cw: cacheWrite, rz: index % 50, cost: 0, credits: 0,
      p: PROJECTS[index % PROJECTS.length]!, title: `Synthetic session ${index + 1}`,
      models: { [model]: [input, output, cacheRead, cacheWrite] },
    };
  }
  const spacing = (30 * 86_400_000) / 400;
  for (const harness of HARNESSES) {
    state.recent[harness] = Array.from({ length: 400 }, (unused, index) => ({
      t: FIXED_NOW_MS - (400 - index) * spacing, m: models[harness]![index % 2]!, p: PROJECTS[index % PROJECTS.length]!, s: `synthetic-session-${index}`,
      i: 500 + (index % 41) * 10, o: 100 + (index % 19) * 5, cr: 800 + (index % 23) * 20, cw: 50 + (index % 11) * 4, rz: index % 30, cost: 0, credits: 0,
    }));
  }
  for (const list of Object.values(state.recent)) for (const record of list) assert.ok(record.t <= FIXED_NOW_MS, "recent record must not be in the future");
  state.meta.lastScanAt = FIXED_NOW_MS;
  return state;
}

const claudeUserLine = (sessionId: string): string => JSON.stringify({ type: "user", sessionId, message: { role: "user", content: "Synthetic prompt" } });
const claudeAssistantLine = (sessionId: string, messageId: string, timestampMs: number): string =>
  JSON.stringify({
    type: "assistant",
    sessionId,
    timestamp: new Date(timestampMs).toISOString(),
    cwd: "example-project-a",
    message: { id: messageId, model: "claude-test-a", usage: { input_tokens: 200, output_tokens: 50, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 } },
  });

interface ClaudeTotals {
  requests: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

function claudeTotals(state: ScanState): ClaudeTotals {
  const totals: ClaudeTotals = { requests: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const [key, bucket] of Object.entries(state.buckets)) {
    if (key.split("\u0001")[1] !== "claude") continue;
    totals.requests += bucket.r;
    totals.input += bucket.i;
    totals.output += bucket.o;
    totals.cacheRead += bucket.cr;
    totals.cacheWrite += bucket.cw;
  }
  return totals;
}

const expectedTotals = (fileCount: number, callsPerFile: number): ClaudeTotals => {
  const calls = fileCount * callsPerFile;
  return { requests: calls, input: calls * 200, output: calls * 50, cacheRead: calls * 100, cacheWrite: calls * 20 };
};
const addTotals = (base: ClaudeTotals, delta: ClaudeTotals): ClaudeTotals => ({
  requests: base.requests + delta.requests, input: base.input + delta.input, output: base.output + delta.output,
  cacheRead: base.cacheRead + delta.cacheRead, cacheWrite: base.cacheWrite + delta.cacheWrite,
});

interface RequestLog { kind: "usage" | "agent"; buildMs: number; jsonMs: number; bytes: number }
interface SwitchSample { wholeMs: number; requests: RequestLog[] }

const countKinds = (requests: readonly RequestLog[]): { usage: number; agent: number } => ({
  usage: requests.filter((request) => request.kind === "usage").length,
  agent: requests.filter((request) => request.kind === "agent").length,
});

async function main(): Promise<void> {
  assert.equal(new Date().getTimezoneOffset(), -480, "timezone must be Asia/Shanghai");
  mock.timers.enable({ apis: ["Date"], now: FIXED_NOW_MS });
  const tempRoot = await mkdtemp(join(tmpdir(), "agent-usage-bench-"));
  const savedEnv = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) savedEnv.set(key, process.env[key]);
  try {
    const envPaths: Record<string, string> = {
      HOME: join(tempRoot, "home"), PASEO_HOME: join(tempRoot, "paseo-home"), CLAUDE_CONFIG_DIR: join(tempRoot, "claude-config"),
      CODEX_HOME: join(tempRoot, "codex-home"), CODEBUDDY_CONFIG_DIR: join(tempRoot, "codebuddy-config"), XDG_DATA_HOME: join(tempRoot, "xdg-data"),
      PI_CODING_AGENT_DIR: join(tempRoot, "pi-agent"), PI_CODING_AGENT_SESSION_DIR: join(tempRoot, "pi-session-dir"),
    };
    for (const key of ENV_KEYS) { process.env[key] = envPaths[key]; await mkdir(envPaths[key]!, { recursive: true }); }
    const rootAudit = [
      ...ENV_KEYS.map((key) => ({ label: key, path: envPaths[key]! })),
      { label: "pluginDataDir", path: pluginDataDir() },
      ...[claudeRoots, piRoots, codexRoots, codebuddyRoots].flatMap((roots, index) => roots().map((path, childIndex) => ({ label: `root${index}.${childIndex}`, path }))),
      { label: "opencodeDb", path: opencodeDbPath() },
      { label: "agyRoot", path: join(homedir(), ".gemini", "antigravity-cli") },
    ];
    const tempPrefix = tempRoot.endsWith(sep) ? tempRoot : tempRoot + sep;
    for (const entry of rootAudit) assert.ok(entry.path === tempRoot || entry.path.startsWith(tempPrefix), `${entry.label} escaped temp root`);

    const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
    const dataSource = (await readFile(join(repoRoot, "client", "data.ts"), "utf8")).replace(/\s+/g, " ");
    const screenSource = (await readFile(join(repoRoot, "client", "screen.tsx"), "utf8")).replace(/\s+/g, " ");
    assert.ok(dataSource.includes('queryKey: ["agent-usage", range, origin ?? "aggregate", custom ? `${custom.from}~${custom.to}` : "", granularity]'));
    assert.ok(dataSource.includes('queryKey: ["agent-usage-agent", agent, range, origin ?? "aggregate", custom ? `${custom.from}~${custom.to}` : "", granularity]'));
    assert.ok(dataSource.includes("staleTime: 10_000") && dataSource.includes("refetchInterval: 30_000"));
    assert.ok(screenSource.includes("void query.refetch();") && screenSource.includes("void agentQuery.refetch();"));

    const reportState = buildReportState();
    const enabledHarnesses = new Set<string>(HARNESSES);
    const scanInfo = { scanning: false, done: 0, total: 0 };
    const aggregateReport = (range: UsageRangeKey, granularity: UsageGranularity) => buildReport(reportState, range, scanInfo, [], undefined, enabledHarnesses, null, granularity);
    const reportVariants = [
      { id: "aggregate-today-day", fn: "buildReport", run: () => aggregateReport("today", "day") },
      { id: "aggregate-7d-day", fn: "buildReport", run: () => aggregateReport("7d", "day") },
      { id: "aggregate-30d-day", fn: "buildReport", run: () => aggregateReport("30d", "day") },
      { id: "aggregate-30d-week", fn: "buildReport", run: () => aggregateReport("30d", "week") },
      { id: "agent-claude-7d-day", fn: "buildAgentReport", run: () => buildAgentReport(reportState, "claude", "7d", undefined, enabledHarnesses, null, "day") },
    ];
    const reportBenchmarks = reportVariants.map((variant) => {
      for (let warm = 0; warm < WARMUP; warm += 1) JSON.stringify(variant.run());
      const buildTimes: number[] = [];
      const jsonTimes: number[] = [];
      const wholeTimes: number[] = [];
      let bytes = 0;
      let requests = 0;
      for (let round = 0; round < ROUNDS; round += 1) {
        const started = performance.now();
        const report = variant.run();
        const afterBuild = performance.now();
        const json = JSON.stringify(report);
        const afterJson = performance.now();
        if (round === 0) bytes = Buffer.byteLength(json, "utf8");
        assert.equal(Buffer.byteLength(json, "utf8"), bytes);
        requests = report.totals.requests;
        buildTimes.push(afterBuild - started);
        jsonTimes.push(afterJson - afterBuild);
        wholeTimes.push(afterJson - started);
      }
      assert.ok(requests > 0);
      return { id: variant.id, fn: variant.fn, rounds: ROUNDS, requests, jsonUtf8Bytes: bytes, buildMs: stats(buildTimes), jsonMs: stats(jsonTimes), wholeMs: stats(wholeTimes) };
    });

    const callbacks = { shouldStop: () => false, onProgress: () => {}, onCheckpoint: () => {} };
    const enabledClaude = new Set(["claude"]);
    const claudeDir = join(envPaths.CLAUDE_CONFIG_DIR!, "projects", "example-project-a");
    const fileCount = 16;
    const callsPerFile = 120;
    const appendedPerFile = 4;
    const baseStart = FIXED_NOW_MS - 20 * 86_400_000;
    const baseContents = new Map<string, string>();
    const appendContents = new Map<string, string>();
    const filePaths: string[] = [];
    for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
      const filePath = join(claudeDir, `session-${fileIndex}.jsonl`);
      const sessionId = `claude-session-${fileIndex}`;
      const fileStart = baseStart + fileIndex * 3_600_000;
      const baseLines = [claudeUserLine(sessionId)];
      for (let rowIndex = 0; rowIndex < callsPerFile; rowIndex += 1) baseLines.push(claudeAssistantLine(sessionId, `${sessionId}-msg-${rowIndex}`, fileStart + rowIndex * 60_000));
      const appendLines = Array.from({ length: appendedPerFile }, (unused, rowIndex) => claudeAssistantLine(sessionId, `${sessionId}-msg-${callsPerFile + rowIndex}`, fileStart + (callsPerFile + rowIndex) * 60_000));
      baseContents.set(filePath, baseLines.join("\n") + "\n");
      appendContents.set(filePath, appendLines.join("\n") + "\n");
      filePaths.push(filePath);
      await mkdir(dirname(filePath), { recursive: true });
      await writeFile(filePath, baseContents.get(filePath)!);
    }
    const initialTotals = expectedTotals(fileCount, callsPerFile);
    const appendedTotals = expectedTotals(fileCount, appendedPerFile);
    const totalTotals = addTotals(initialTotals, appendedTotals);
    const initialBytes = [...baseContents.values()].reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
    const appendedBytes = [...appendContents.values()].reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
    const stateDir = pluginDataDir();
    const assertOffsets = (state: ScanState, contents: Map<string, string>, phase: string): void => {
      assert.equal(Object.keys(state.files).length, fileCount, `${phase}: file count`);
      for (const [filePath, text] of contents) assert.equal(state.files[filePath]?.offset, Buffer.byteLength(text, "utf8"), `${phase}: offset`);
    };
    const saveSnapshot = async (state: ScanState): Promise<{ saveStateMs: number; stateJsonBytes: number }> => {
      const saveStateMs = await measure(async () => saveState(stateDir, state));
      return { saveStateMs: round4(saveStateMs), stateJsonBytes: (await stat(join(stateDir, "state.json"))).size };
    };
    const fullRuns: number[] = [];
    let baseState: ScanState = emptyState();
    for (let round = 0; round < WARMUP + ROUNDS; round += 1) {
      const state = emptyState();
      const elapsed = await measure(async () => scanAll(state, callbacks, enabledClaude));
      assert.deepEqual(claudeTotals(state), initialTotals, "full totals");
      assertOffsets(state, baseContents, "full");
      if (round >= WARMUP) fullRuns.push(elapsed);
      baseState = state;
    }
    const fullSave = await saveSnapshot(baseState);
    const noChangeRuns: number[] = [];
    for (let round = 0; round < WARMUP + ROUNDS; round += 1) {
      const elapsed = await measure(async () => scanAll(baseState, callbacks, enabledClaude));
      assert.deepEqual(claudeTotals(baseState), initialTotals, "no-change totals");
      assertOffsets(baseState, baseContents, "no-change");
      if (round >= WARMUP) noChangeRuns.push(elapsed);
    }
    const noChangeSave = await saveSnapshot(baseState);
    const combinedContents = new Map<string, string>();
    for (const filePath of filePaths) combinedContents.set(filePath, baseContents.get(filePath)! + appendContents.get(filePath)!);
    const appendRuns: number[] = [];
    let deltaState: ScanState = baseState;
    for (let round = 0; round < WARMUP + ROUNDS; round += 1) {
      await Promise.all(
        filePaths.map(async (filePath) => {
          await writeFile(filePath, baseContents.get(filePath)!);
          await appendFile(filePath, appendContents.get(filePath)!);
        }),
      );
      const state: ScanState = structuredClone(baseState);
      const elapsed = await measure(async () => scanAll(state, callbacks, enabledClaude));
      assert.deepEqual(claudeTotals(state), totalTotals, "append cumulative totals");
      assertOffsets(state, combinedContents, "append");
      if (round >= WARMUP) appendRuns.push(elapsed);
      deltaState = state;
    }
    const deltaSave = await saveSnapshot(deltaState);
    const scanBaseline = {
      isolation: { allRootsIsolated: true, rootLabels: rootAudit.map((entry) => entry.label) },
      timing: { scanAllOnly: true, saveStateIncludedInScanMs: false },
      initial: { files: fileCount, lines: fileCount * (1 + callsPerFile), bytes: initialBytes, calls: initialTotals.requests, inputTokens: initialTotals.input },
      append: { lines: fileCount * appendedPerFile, bytes: appendedBytes, calls: appendedTotals.requests, inputTokens: appendedTotals.input },
      total: { files: fileCount, lines: fileCount * (1 + callsPerFile + appendedPerFile), bytes: initialBytes + appendedBytes, calls: totalTotals.requests, inputTokens: totalTotals.input },
      phases: {
        full: { runs: ROUNDS, scanAllMs: stats(fullRuns), saveStateMs: fullSave.saveStateMs, stateJsonBytes: fullSave.stateJsonBytes, requests: initialTotals.requests, inputTokens: initialTotals.input },
        noChange: { runs: ROUNDS, scanAllMs: stats(noChangeRuns), saveStateMs: noChangeSave.saveStateMs, stateJsonBytes: noChangeSave.stateJsonBytes, requestsAdded: 0, inputTokensAdded: 0 },
        appendDelta: { runs: ROUNDS, scanAllMs: stats(appendRuns), saveStateMs: deltaSave.saveStateMs, stateJsonBytes: deltaSave.stateJsonBytes,
          requestsAdded: appendedTotals.requests, inputTokensAdded: appendedTotals.input, cumulativeRequests: totalTotals.requests, cumulativeInputTokens: totalTotals.input },
      },
    };

    environmentManager.setIsServer(() => false);
    focusManager.setFocused(true);
    const recordRequest = <Report>(requests: RequestLog[], kind: RequestLog["kind"], build: () => Report): Report => {
      const started = performance.now();
      const report = build();
      const afterBuild = performance.now();
      const json = JSON.stringify(report);
      const afterJson = performance.now();
      requests.push({ kind, buildMs: afterBuild - started, jsonMs: afterJson - afterBuild, bytes: Buffer.byteLength(json, "utf8") });
      return report;
    };
    type UsageOptions = QueryObserverOptions<UsageReport, Error, UsageReport, UsageReport, readonly unknown[]>;
    type AgentOptions = QueryObserverOptions<UsageAgentReport, Error, UsageAgentReport, UsageAgentReport, readonly unknown[]>;
    const makeUsageOptions = (requests: RequestLog[], range: UsageRangeKey, granularity: UsageGranularity = "day"): UsageOptions => ({
      queryKey: ["agent-usage", range, "aggregate", "", granularity],
      queryFn: async () => recordRequest(requests, "usage", () => aggregateReport(range, granularity)),
      placeholderData: keepPreviousData,
      staleTime: 10_000,
      refetchInterval: (query) => (query.state.data?.scanning ? 2_500 : 30_000),
    });
    const makeAgentOptions = (requests: RequestLog[], range: UsageRangeKey, enabled: boolean, granularity: UsageGranularity = "day"): AgentOptions => ({
      queryKey: ["agent-usage-agent", "claude", range, "aggregate", "", granularity],
      queryFn: async () => recordRequest(requests, "agent", () => buildAgentReport(reportState, "claude", range, undefined, enabledHarnesses, null, granularity)),
      enabled,
      placeholderData: keepPreviousData,
      staleTime: 10_000,
      refetchInterval: 30_000,
    });
    const startReplay = (): void => {
      mock.timers.reset();
      mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: FIXED_NOW_MS });
    };
    const observe = <Response, Data, QueryKey extends readonly unknown[]>(
      client: QueryClient,
      options: QueryObserverOptions<Response, Error, Data, Response, QueryKey>,
    ) => {
      const observer = new QueryObserver(client, options);
      const unsubscribe = observer.subscribe(() => {});
      return { observer, unsubscribe };
    };
    const poll = async (ticks: number): Promise<void> => {
      for (let tickIndex = 0; tickIndex < ticks; tickIndex += 1) {
        mock.timers.tick(30_000);
        await flushMicrotasks();
      }
    };
    const singleScenarios: Array<{ id: string; play: (client: QueryClient, requests: RequestLog[]) => Promise<Record<string, unknown>> }> = [
      { id: "sidebar-today-cold", play: async (client, requests) => {
        const mounted = observe(client, makeUsageOptions(requests, "today")); await flushMicrotasks(); assert.equal(requests.length, 1); mounted.unsubscribe(); return {};
      } },
      { id: "sidebar-today-persistent-90s", play: async (client, requests) => {
        const mounted = observe(client, makeUsageOptions(requests, "today")); await flushMicrotasks(); await poll(3); assert.equal(requests.length, 4); mounted.unsubscribe();
        return { virtualElapsedMs: 90_000 };
      } },
      { id: "sidebar-screen-today-shared-90s", play: async (client, requests) => {
        const sidebar = observe(client, makeUsageOptions(requests, "today")); const screen = observe(client, makeUsageOptions(requests, "today"));
        await flushMicrotasks(); assert.equal(requests.length, 1); await poll(3); assert.equal(requests.length, 4); sidebar.unsubscribe(); screen.unsubscribe();
        return { virtualElapsedMs: 90_000, sameKeyInFlightDedupe: true };
      } },
      { id: "sidebar-today-overview-7d-agent-7d-30s", play: async (client, requests) => {
        const sidebar = observe(client, makeUsageOptions(requests, "today")); const overview = observe(client, makeUsageOptions(requests, "7d"));
        const agent = observe(client, makeAgentOptions(requests, "7d", true)); await flushMicrotasks(); assert.equal(requests.length, 3);
        await poll(1); assert.equal(requests.length, 6); sidebar.unsubscribe(); overview.unsubscribe(); agent.unsubscribe();
        return { virtualElapsedMs: 30_000 };
      } },
      { id: "agent-7d-cold", play: async (client, requests) => {
        const mounted = observe(client, makeAgentOptions(requests, "7d", true)); await flushMicrotasks(); assert.equal(requests.length, 1); mounted.unsubscribe(); return {};
      } },
      { id: "overview-to-agent-7d", play: async (client, requests) => {
        const usage = observe(client, makeUsageOptions(requests, "7d")); const agent = observe(client, makeAgentOptions(requests, "7d", false));
        await flushMicrotasks(); assert.equal(requests.length, 1); agent.observer.setOptions(makeAgentOptions(requests, "7d", true));
        await flushMicrotasks(); assert.equal(requests.length, 2); usage.unsubscribe(); agent.unsubscribe(); return {};
      } },
      { id: "manual-refresh-overview", play: async (client, requests) => {
        const usage = observe(client, makeUsageOptions(requests, "7d")); const agent = observe(client, makeAgentOptions(requests, "7d", false));
        await flushMicrotasks(); assert.equal(requests.length, 1); const refreshReceipt = { started: true }; await Promise.resolve();
        await Promise.all([usage.observer.refetch(), agent.observer.refetch()]); await flushMicrotasks(); assert.equal(requests.length, 3);
        usage.unsubscribe(); agent.unsubscribe(); return { refreshReceiptCalls: 1, refreshReceipt, reportRefetchCalls: 2 };
      } },
    ];
    const querySingleRun: Array<Record<string, unknown>> = [];
    for (const scenario of singleScenarios) {
      startReplay();
      const client = new QueryClient();
      const requests: RequestLog[] = [];
      let extra: Record<string, unknown> = {};
      const elapsedMs = await measure(async () => {
        extra = await scenario.play(client, requests);
      });
      querySingleRun.push({ id: scenario.id, singleRun: true, requests: requests.length, byKind: countKinds(requests), elapsedMs: round4(elapsedMs), ...extra });
      mock.timers.reset();
    }

    const switchSamples: Record<"range" | "granularity" | "hotReturn" | "hotReturn7d", SwitchSample[]> = {
      range: [],
      granularity: [],
      hotReturn: [],
      hotReturn7d: [],
    };
    const runSwitchRound = async (collect: boolean): Promise<void> => {
      startReplay();
      const client = new QueryClient();
      const requests: RequestLog[] = [];
      const usage = observe(client, makeUsageOptions(requests, "7d"));
      const agent = observe(client, makeAgentOptions(requests, "7d", false));
      await flushMicrotasks();
      assert.equal(requests.length, 1);
      mock.timers.tick(1_000);
      agent.observer.setOptions(makeAgentOptions(requests, "7d", true));
      await flushMicrotasks();
      assert.equal(requests.length, 2);
      const runStep = async (usageRange: UsageRangeKey, usageGranularity: UsageGranularity, agentRange: UsageRangeKey, agentGranularity: UsageGranularity, expectedRequests: number) => {
        mock.timers.tick(1_000);
        const startIndex = requests.length;
        const wholeMs = await measure(async () => {
          usage.observer.setOptions(makeUsageOptions(requests, usageRange, usageGranularity));
          agent.observer.setOptions(makeAgentOptions(requests, agentRange, true, agentGranularity));
          await flushMicrotasks();
        });
        const added = requests.slice(startIndex);
        assert.equal(added.length, expectedRequests);
        return { wholeMs, requests: added };
      };
      const rangeSample = await runStep("30d", "day", "30d", "day", 2);
      const granularitySample = await runStep("30d", "week", "30d", "week", 2);
      const hotSample = await runStep("30d", "day", "30d", "day", 0);
      const hot7dSample = await runStep("7d", "day", "7d", "day", 0);
      assert.ok(usage.observer.getCurrentResult().data !== undefined && agent.observer.getCurrentResult().data !== undefined);
      usage.unsubscribe();
      agent.unsubscribe();
      mock.timers.reset();
      if (collect) {
        switchSamples.range.push(rangeSample);
        switchSamples.granularity.push(granularitySample);
        switchSamples.hotReturn.push(hotSample);
        switchSamples.hotReturn7d.push(hot7dSample);
      }
    };
    for (let warm = 0; warm < WARMUP; warm += 1) await runSwitchRound(false);
    for (let round = 0; round < ROUNDS; round += 1) await runSwitchRound(true);
    const summarizeKind = (samples: readonly SwitchSample[], kind: "usage" | "agent") => {
      const perRun = samples.map((sample) => sample.requests.filter((request) => request.kind === kind));
      const all = perRun.flat();
      if (all.length === 0) return null;
      const bytes = all[0]!.bytes;
      for (const request of all) assert.equal(request.bytes, bytes);
      return {
        buildMs: stats(perRun.map((list) => list.reduce((sum, request) => sum + request.buildMs, 0))),
        jsonMs: stats(perRun.map((list) => list.reduce((sum, request) => sum + request.jsonMs, 0))), jsonUtf8Bytes: bytes,
      };
    };
    const summarizeSwitch = (id: string, samples: readonly SwitchSample[]) => {
      const flat = samples.flatMap((sample) => sample.requests);
      return {
        id, rounds: ROUNDS, requestsPerRun: flat.length / samples.length,
        byKind: { usage: flat.filter((request) => request.kind === "usage").length / samples.length, agent: flat.filter((request) => request.kind === "agent").length / samples.length },
        wholeMs: stats(samples.map((sample) => sample.wholeMs)), usage: summarizeKind(samples, "usage"), agent: summarizeKind(samples, "agent"),
      };
    };
    const querySwitchBench = [
      summarizeSwitch("range-7d-day-to-30d-day", switchSamples.range),
      summarizeSwitch("granularity-30d-day-to-30d-week", switchSamples.granularity),
      summarizeSwitch("hot-return-30d-week-to-30d-day-within-10s", switchSamples.hotReturn),
      summarizeSwitch("hot-return-30d-day-to-7d-day-within-10s", switchSamples.hotReturn7d),
    ];
    const result = {
      meta: {
        fixedNow: FIXED_NOW_ISO, timezone: "Asia/Shanghai", timezoneOffsetMinutes: new Date().getTimezoneOffset(),
        rounds: ROUNDS, warmupRounds: WARMUP, node: process.version,
        queryReplay: "real @tanstack/react-query QueryClient/QueryObserver; options replicated from client/data.ts and client/screen.tsx; no React renderer; zero-latency in-process queryFn",
        timers: "node:test mock.timers for Date/setTimeout/setInterval in query replay; real performance.now for timing",
      },
      reportState: {
        buckets: Object.keys(reportState.buckets).length, sessions: Object.keys(reportState.sessions).length,
        recentRecords: Object.values(reportState.recent).reduce((sum, list) => sum + list.length, 0),
        stateJsonBytes: Buffer.byteLength(JSON.stringify(reportState), "utf8"),
      },
      reportBenchmarks, querySingleRun, querySwitchBench, scanBaseline,
      limitations: [
        "No React renderer or real UI frame timing; hooks are represented by QueryClient/QueryObserver with source-checked options.",
        "No real RPC/network/SSH latency; singleRun entries are one-shot count replays and are not 20-round distributions.",
        "Manual refresh receipt is a simulated {started:true}; scanAll itself makes no client RPC.",
        "Hot cache returns perform 0 requests: report build/JSON timings are null/N/A; wholeMs is the independently measured observer replay operation.",
        "querySwitchBench wholeMs is measured per operation, not composed from sub-percentiles; usage/agent stats are reported separately.",
        "Scan baseline uses a single Claude JSONL corpus with only claude enabled; all scan roots are isolated, and saveState is outside scanAllMs.",
      ],
    };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    mock.timers.reset();
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
