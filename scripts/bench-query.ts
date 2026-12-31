import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";
import { QueryClient, QueryObserver, environmentManager, focusManager } from "@tanstack/react-query";
import type { QueryObserverOptions } from "@tanstack/react-query";
import { DEFAULT_PAGES, partsForCards, visiblePageCards } from "../client/dashboard-model";
import type { DashboardScope } from "../client/dashboard-model";
import { usageTodayOptions, usageViewOptions } from "../client/query";
import { buildUsageQuery } from "../server/report";
import type { HostView } from "../server/report";
import { claudeRoots } from "../server/scan/claude";
import { codebuddyRoots } from "../server/scan/codebuddy";
import { codexRoots } from "../server/scan/codex";
import { opencodeDbPath } from "../server/scan/opencode";
import { piRoots } from "../server/scan/pi";
import { scanAll } from "../server/scan/scanner";
import { emptyState, pluginDataDir, saveState, type ScanState } from "../server/scan/state";
import { localHourKey } from "../server/scan/util";
import type { UsageGranularity, UsagePart, UsageQueryInput, UsageQueryOutput, UsageRangeKey } from "../shared/usage";

process.env.TZ = "Asia/Shanghai";
const FIXED_NOW_ISO = "2026-12-29T12:00:00+08:00";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const ROUNDS = 20;
const WARMUP = 3;
const HARNESSES = ["claude", "codex", "opencode", "pi", "codebuddy", "agy"] as const;
const PROJECTS = ["example-project-a", "example-project-b", "example-project-c", "example-project-d", "example-project-e", "example-project-f"];
const ENV_KEYS = ["HOME", "PASEO_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CODEBUDDY_CONFIG_DIR", "XDG_DATA_HOME", "PI_CODING_AGENT_DIR", "PI_CODING_AGENT_SESSION_DIR"] as const;
const HOST_ID = "synthetic-host";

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

type ViewInput = Extract<UsageQueryInput, { kind: "view" }>;
type ViewAgent = NonNullable<ViewInput["agent"]>;
type ViewExtra = { granularity?: UsageGranularity; agent?: ViewAgent };
interface RequestLog {
  kind: "usage" | "agent";
  queryKind: UsageQueryInput["kind"];
  buildMs: number;
  jsonMs: number;
  bytes: number;
}

const viewInput = (range: UsageRangeKey, parts: UsagePart[], extra: ViewExtra = {}): ViewInput => ({
  kind: "view",
  range,
  granularity: extra.granularity ?? "day",
  parts,
  ...(extra.agent ? { agent: extra.agent } : {}),
});
const pageParts = (pageIndex: number, scope: DashboardScope): UsagePart[] =>
  partsForCards(visiblePageCards(DEFAULT_PAGES[pageIndex]!, scope), scope);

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
    for (const key of ENV_KEYS) {
      process.env[key] = envPaths[key];
      await mkdir(envPaths[key]!, { recursive: true });
    }
    const rootAudit = [
      ...ENV_KEYS.map((key) => ({ label: key, path: envPaths[key]! })),
      { label: "pluginDataDir", path: pluginDataDir() },
      ...[claudeRoots, piRoots, codexRoots, codebuddyRoots].flatMap((roots, index) => roots().map((path, childIndex) => ({ label: `root${index}.${childIndex}`, path }))),
      { label: "opencodeDb", path: opencodeDbPath() },
      { label: "agyRoot", path: join(homedir(), ".gemini", "antigravity-cli") },
    ];
    const tempPrefix = tempRoot.endsWith(sep) ? tempRoot : tempRoot + sep;
    for (const entry of rootAudit) assert.ok(entry.path === tempRoot || entry.path.startsWith(tempPrefix), `${entry.label} escaped temp root`);

    const reportState = buildReportState();
    const enabledHarnesses = new Set<string>(HARNESSES);
    const scanInfo = { scanning: false, done: 0, total: 0 };
    const hosts: HostView[] = [];
    const build = (input: UsageQueryInput): UsageQueryOutput => buildUsageQuery(reportState, input, scanInfo, hosts, enabledHarnesses, undefined);

    const partsForCardsBench = (["aggregate", "agent"] as DashboardScope[]).map((scope) => {
      const pages = DEFAULT_PAGES.map((page) => {
        const cards = visiblePageCards(page, scope);
        for (let warm = 0; warm < WARMUP; warm += 1) partsForCards(cards, scope);
        const times: number[] = [];
        let parts: UsagePart[] = [];
        for (let round = 0; round < ROUNDS; round += 1) {
          const started = performance.now();
          parts = partsForCards(cards, scope);
          times.push(performance.now() - started);
        }
        return { pageId: page.id, cardCount: cards.length, parts, timing: stats(times) };
      });
      return { scope, evidence: "static-pure", pages };
    });

    const overviewAggregateParts = pageParts(0, "aggregate");
    const overviewAgentParts = pageParts(0, "agent");
    const reportVariants: Array<{ id: string; input: UsageQueryInput; parts?: UsagePart[] }> = [
      { id: "sidebar-today", input: { kind: "today" } },
      { id: "overview-7d-day", input: viewInput("7d", overviewAggregateParts), parts: overviewAggregateParts },
      { id: "overview-30d-day", input: viewInput("30d", overviewAggregateParts), parts: overviewAggregateParts },
      { id: "overview-30d-week", input: viewInput("30d", overviewAggregateParts, { granularity: "week" }), parts: overviewAggregateParts },
      { id: "claude-7d-day", input: viewInput("7d", overviewAgentParts, { agent: "claude" }), parts: overviewAgentParts },
    ];
    const reportBenchmarks = reportVariants.map((variant) => {
      for (let warm = 0; warm < WARMUP; warm += 1) JSON.stringify(build(variant.input));
      const buildTimes: number[] = [];
      const jsonTimes: number[] = [];
      const wholeTimes: number[] = [];
      let bytes = 0;
      let modelCalls: number | null = null;
      for (let round = 0; round < ROUNDS; round += 1) {
        const started = performance.now();
        const output = build(variant.input);
        const afterBuild = performance.now();
        const json = JSON.stringify(output);
        const afterJson = performance.now();
        if (round === 0) bytes = Buffer.byteLength(json, "utf8");
        assert.equal(Buffer.byteLength(json, "utf8"), bytes);
        modelCalls = output.kind === "view" ? (output.data.totals?.requests ?? null) : null;
        buildTimes.push(afterBuild - started);
        jsonTimes.push(afterJson - afterBuild);
        wholeTimes.push(afterJson - started);
      }
      return {
        id: variant.id, evidence: "static-direct", rounds: ROUNDS, parts: variant.parts ?? null,
        modelCalls, jsonUtf8Bytes: bytes, buildMs: stats(buildTimes), jsonMs: stats(jsonTimes), wholeMs: stats(wholeTimes),
      };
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
      timing: { scanAllOnly: true, saveStateIncludedInScanMs: false, sampleUnchangedFromBaseline: true },
      phases: {
        full: { runs: ROUNDS, scanAllMs: stats(fullRuns), saveStateMs: fullSave.saveStateMs, stateJsonBytes: fullSave.stateJsonBytes, requests: initialTotals.requests },
        noChange: { runs: ROUNDS, scanAllMs: stats(noChangeRuns), saveStateMs: noChangeSave.saveStateMs, stateJsonBytes: noChangeSave.stateJsonBytes, requestsAdded: 0 },
        appendDelta: { runs: ROUNDS, scanAllMs: stats(appendRuns), saveStateMs: deltaSave.saveStateMs, stateJsonBytes: deltaSave.stateJsonBytes, requestsAdded: appendedTotals.requests },
      },
    };

    environmentManager.setIsServer(() => false);
    focusManager.setFocused(true);
    const recordingCall = (requests: RequestLog[]) =>
      async (input: UsageQueryInput): Promise<UsageQueryOutput> => {
        const started = performance.now();
        const output = build(input);
        const afterBuild = performance.now();
        const json = JSON.stringify(output);
        const afterJson = performance.now();
        requests.push({
          kind: input.kind === "view" && input.agent ? "agent" : "usage",
          queryKind: input.kind,
          buildMs: afterBuild - started,
          jsonMs: afterJson - afterBuild,
          bytes: Buffer.byteLength(json, "utf8"),
        });
        return output;
      };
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
    const countKinds = (requests: readonly RequestLog[]): { usage: number; agent: number } => ({
      usage: requests.filter((request) => request.kind === "usage").length,
      agent: requests.filter((request) => request.kind === "agent").length,
    });
    const totalBytes = (requests: readonly RequestLog[]): number => requests.reduce((sum, request) => sum + request.bytes, 0);
    const todayViewAggregate = viewInput("today", overviewAggregateParts);
    const overviewAggregate7d = viewInput("7d", overviewAggregateParts);
    const overviewAgent7d = viewInput("7d", overviewAgentParts, { agent: "claude" });

    const singleScenarios: Array<{ id: string; play: (client: QueryClient, requests: RequestLog[]) => Promise<Record<string, unknown>> }> = [
      { id: "sidebar-today-cold", play: async (client, requests) => {
        const call = recordingCall(requests);
        const mounted = observe(client, usageTodayOptions(client, HOST_ID, call));
        await flushMicrotasks();
        assert.equal(requests.length, 1);
        mounted.unsubscribe();
        return {};
      } },
      { id: "sidebar-today-persistent-90s", play: async (client, requests) => {
        const call = recordingCall(requests);
        const mounted = observe(client, usageTodayOptions(client, HOST_ID, call));
        await flushMicrotasks();
        assert.equal(requests.length, 1);
        await poll(3);
        assert.equal(requests.length, 4);
        mounted.unsubscribe();
        return { virtualElapsedMs: 90_000 };
      } },
      { id: "sidebar-today-shared-90s", play: async (client, requests) => {
        const call = recordingCall(requests);
        const first = observe(client, usageTodayOptions(client, HOST_ID, call));
        const second = observe(client, usageTodayOptions(client, HOST_ID, call));
        await flushMicrotasks();
        assert.equal(requests.length, 1);
        await poll(3);
        assert.equal(requests.length, 4);
        first.unsubscribe();
        second.unsubscribe();
        return { virtualElapsedMs: 90_000, sameKeyInFlightDedupe: true };
      } },
      { id: "sidebar-today-agent-7d-30s", play: async (client, requests) => {
        const call = recordingCall(requests);
        const sidebar = observe(client, usageTodayOptions(client, HOST_ID, call));
        const agent = observe(client, usageViewOptions(client, HOST_ID, call, overviewAgent7d, true));
        await flushMicrotasks();
        assert.equal(requests.length, 2);
        await poll(1);
        assert.equal(requests.length, 4);
        sidebar.unsubscribe();
        agent.unsubscribe();
        return { virtualElapsedMs: 30_000, perPollRoundAtMost: 2 };
      } },
      { id: "manual-refresh-overview", play: async (client, requests) => {
        const call = recordingCall(requests);
        const usage = observe(client, usageViewOptions(client, HOST_ID, call, overviewAggregate7d, true));
        await flushMicrotasks();
        assert.equal(requests.length, 1);
        await usage.observer.refetch();
        await flushMicrotasks();
        assert.equal(requests.length, 2);
        usage.unsubscribe();
        return { refreshReceiptCalls: 1, reportRefetchCalls: 1 };
      } },
      { id: "manual-refresh-with-sidebar", play: async (client, requests) => {
        const call = recordingCall(requests);
        const sidebar = observe(client, usageTodayOptions(client, HOST_ID, call));
        const usage = observe(client, usageViewOptions(client, HOST_ID, call, overviewAggregate7d, true));
        await flushMicrotasks();
        assert.equal(requests.length, 2);
        await usage.observer.refetch();
        await flushMicrotasks();
        assert.equal(requests.length, 3);
        sidebar.unsubscribe();
        usage.unsubscribe();
        return { refreshReceiptCalls: 1, reportRefetchCalls: 1, sidebarExplicitRefetchCalls: 0 };
      } },
      { id: "mount-order-today-then-view-sync", play: async (client, requests) => {
        const call = recordingCall(requests);
        const sidebar = observe(client, usageTodayOptions(client, HOST_ID, call));
        const page = observe(client, usageViewOptions(client, HOST_ID, call, todayViewAggregate, true));
        await flushMicrotasks();
        assert.equal(requests.length, 1);
        assert.notEqual(sidebar.observer.getCurrentResult().data?.totalTokens, undefined, "sidebar today tokens seeded from view");
        await poll(3);
        assert.equal(requests.length, 4);
        sidebar.unsubscribe();
        page.unsubscribe();
        return { sameTickBeforeFlush: true, virtualElapsedMs: 90_000 };
      } },
      { id: "mount-order-view-then-today-sync", play: async (client, requests) => {
        const call = recordingCall(requests);
        const page = observe(client, usageViewOptions(client, HOST_ID, call, todayViewAggregate, true));
        const sidebar = observe(client, usageTodayOptions(client, HOST_ID, call));
        await flushMicrotasks();
        assert.equal(requests.length, 1);
        assert.notEqual(sidebar.observer.getCurrentResult().data?.totalTokens, undefined, "sidebar today tokens seeded from view");
        await poll(3);
        assert.equal(requests.length, 4);
        sidebar.unsubscribe();
        page.unsubscribe();
        return { sameTickBeforeFlush: true, virtualElapsedMs: 90_000 };
      } },
      { id: "today-flushed-then-page-view", play: async (client, requests) => {
        const call = recordingCall(requests);
        const sidebar = observe(client, usageTodayOptions(client, HOST_ID, call));
        await flushMicrotasks();
        assert.equal(requests.length, 1);
        const page = observe(client, usageViewOptions(client, HOST_ID, call, todayViewAggregate, true));
        await flushMicrotasks();
        assert.equal(requests.length, 2);
        assert.notEqual(page.observer.getCurrentResult().data?.data.totals, undefined, "page view fetched independently");
        sidebar.unsubscribe();
        page.unsubscribe();
        return { pageReusedTodayData: false };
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
      querySingleRun.push({
        id: scenario.id, evidence: "replay", singleRun: true, requests: requests.length, byKind: countKinds(requests),
        responseBytes: totalBytes(requests), elapsedMs: round4(elapsedMs), ...extra,
      });
      mock.timers.reset();
    }

    const switchSteps: Array<{ id: string; input: ViewInput; expectedRequests: number }> = [
      { id: "initial-overview-7d-day", input: overviewAggregate7d, expectedRequests: 1 },
      { id: "switch-agent-7d-day", input: overviewAgent7d, expectedRequests: 1 },
      { id: "switch-agent-30d-day", input: viewInput("30d", overviewAgentParts, { agent: "claude" }), expectedRequests: 1 },
      { id: "switch-agent-30d-week", input: viewInput("30d", overviewAgentParts, { agent: "claude", granularity: "week" }), expectedRequests: 1 },
      { id: "hot-return-30d-day", input: viewInput("30d", overviewAgentParts, { agent: "claude" }), expectedRequests: 0 },
      { id: "hot-return-7d-day", input: overviewAgent7d, expectedRequests: 0 },
    ];
    const switchSamples: Array<{ wholeMs: number; requests: RequestLog[] }>[] = switchSteps.map(() => []);
    const runSwitchRound = async (collect: boolean): Promise<void> => {
      startReplay();
      const client = new QueryClient();
      const requests: RequestLog[] = [];
      const call = recordingCall(requests);
      const first = switchSteps[0]!;
      const startedInitial = performance.now();
      const mounted = observe(client, usageViewOptions(client, HOST_ID, call, first.input, true));
      await flushMicrotasks();
      let elapsed = performance.now() - startedInitial;
      assert.equal(requests.length, first.expectedRequests);
      if (collect) switchSamples[0]!.push({ wholeMs: elapsed, requests: requests.slice() });
      for (let stepIndex = 1; stepIndex < switchSteps.length; stepIndex += 1) {
        const step = switchSteps[stepIndex]!;
        mock.timers.tick(1_000);
        const startIndex = requests.length;
        elapsed = await measure(async () => {
          mounted.observer.setOptions(usageViewOptions(client, HOST_ID, call, step.input, true));
          await flushMicrotasks();
        });
        const added = requests.slice(startIndex);
        assert.equal(added.length, step.expectedRequests, step.id);
        if (collect) switchSamples[stepIndex]!.push({ wholeMs: elapsed, requests: added });
      }
      assert.ok(mounted.observer.getCurrentResult().data !== undefined);
      mounted.unsubscribe();
      mock.timers.reset();
    };
    for (let warm = 0; warm < WARMUP; warm += 1) await runSwitchRound(false);
    for (let round = 0; round < ROUNDS; round += 1) await runSwitchRound(true);
    const querySwitchBench = switchSteps.map((step, stepIndex) => {
      const samples = switchSamples[stepIndex]!;
      const counts = samples.map((sample) => sample.requests.length);
      for (const count of counts) assert.equal(count, step.expectedRequests, step.id);
      const bytes = samples.map((sample) => totalBytes(sample.requests));
      for (const value of bytes) assert.equal(value, bytes[0], step.id);
      return {
        id: step.id, evidence: "replay", rounds: ROUNDS, requestsPerRun: step.expectedRequests,
        responseBytesPerRun: bytes[0]!, wholeMs: stats(samples.map((sample) => sample.wholeMs)),
      };
    });

    const runFirstTour = async (scope: DashboardScope) => {
      startReplay();
      const client = new QueryClient();
      const requests: RequestLog[] = [];
      const call = recordingCall(requests);
      const agentExtra: ViewExtra = scope === "agent" ? { agent: "claude" } : {};
      const pages: Array<Record<string, unknown>> = [];
      const firstParts = pageParts(0, scope);
      const startedFirst = performance.now();
      const mounted = observe(client, usageViewOptions(client, HOST_ID, call, viewInput("7d", firstParts, agentExtra), true));
      await flushMicrotasks();
      let pageElapsed = performance.now() - startedFirst;
      pages.push({
        pageId: DEFAULT_PAGES[0]!.id, parts: firstParts, requests: requests.length, responseBytes: totalBytes(requests),
        wholeMs: round4(pageElapsed), evidence: "replay",
      });
      for (let pageIndex = 1; pageIndex < DEFAULT_PAGES.length; pageIndex += 1) {
        const parts = pageParts(pageIndex, scope);
        const startIndex = requests.length;
        pageElapsed = await measure(async () => {
          mounted.observer.setOptions(usageViewOptions(client, HOST_ID, call, viewInput("7d", parts, agentExtra), true));
          await flushMicrotasks();
        });
        const added = requests.slice(startIndex);
        pages.push({
          pageId: DEFAULT_PAGES[pageIndex]!.id, parts, requests: added.length, responseBytes: totalBytes(added),
          wholeMs: round4(pageElapsed), evidence: "replay",
        });
      }
      mounted.unsubscribe();
      mock.timers.reset();
      const distinctPartSets = new Set(DEFAULT_PAGES.map((page, pageIndex) => pageParts(pageIndex, scope).join(","))).size;
      assert.equal(requests.length, distinctPartSets, "first tour requests equal distinct part sets");
      return {
        scope, evidence: "replay", requests: requests.length, responseBytes: totalBytes(requests),
        distinctPartSets, pages,
      };
    };
    const firstTour = [await runFirstTour("aggregate"), await runFirstTour("agent")];

    const result = {
      meta: {
        fixedNow: FIXED_NOW_ISO, timezone: "Asia/Shanghai", timezoneOffsetMinutes: new Date().getTimezoneOffset(),
        rounds: ROUNDS, warmupRounds: WARMUP, node: process.version,
        sample: "identical fixed synthetic sample/timing to scripts/bench-baseline.ts",
        candidate: {
          report: "server/report.ts buildUsageQuery direct cold path + JSON.stringify (no cache)",
          parts: "client/dashboard-model.ts partsForCards(visiblePageCards(DEFAULT_PAGES[i], scope), scope)",
          query: "client/query.ts usageTodayOptions/usageViewOptions with real QueryClient/QueryObserver; in-process zero-latency call -> buildUsageQuery + JSON.stringify",
        },
        evidenceKinds: {
          "static-direct": "direct builder call and/or JSON byte size without Query cache",
          "static-pure": "pure client helper timing without Query cache",
          replay: "real @tanstack/react-query QueryClient/QueryObserver with production options; node:test mock timers for Date/setTimeout/setInterval; real performance.now for timing; no React renderer",
          "real-host": "NOT MEASURED: no daemon/RPC transport/network/React render/real user data in this isolated bench",
        },
        isolation: { allRootsIsolated: true, rootLabels: rootAudit.map((entry) => entry.label) },
      },
      reportState: {
        buckets: Object.keys(reportState.buckets).length,
        sessions: Object.keys(reportState.sessions).length,
        recentRecords: Object.values(reportState.recent).reduce((sum, list) => sum + list.length, 0),
        stateJsonBytes: Buffer.byteLength(JSON.stringify(reportState), "utf8"),
      },
      reportBenchmarks,
      partsForCardsBench,
      querySingleRun,
      querySwitchBench,
      firstTour,
      scanBaseline,
      limitations: [
        "No React renderer, daemon, RPC transport, network, SSH, or real user data; replay is QueryObserver with production options and an in-process queryFn.",
        "responseBytes are uncompressed JSON.stringify UTF-8 sizes, not wire frames or real-host transfer counts.",
        "querySingleRun entries are one-shot count replays, not 20-round distributions; manual refresh counts a simulated {started:true} receipt plus the one current-view refetch.",
        "reportBenchmarks and querySwitchBench use the overview page's real partsForCards sets for aggregate and agent scopes; no hardcoded full part list.",
        "firstTour uses one observer switching the six default pages' real card part sets in order; assertions require requests to equal the number of distinct part sets.",
        "hot returns have 0 requests, so build/json distributions are null; wholeMs is the independently measured observer option update.",
        "scanBaseline reuses the unchanged synthetic 16-file Claude sample only to confirm scanning/write-disk behavior is untouched; scanAllMs excludes saveState.",
      ],
    };
    console.log(JSON.stringify(result, null, 2));
  } finally {
    mock.timers.reset();
    for (const key of ENV_KEYS) {
      const value = savedEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
