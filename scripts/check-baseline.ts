import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { activeDays, cacheHitRate, calendarDates, fromAgentReport, fromReport, streak } from "../client/dashboard-data";
import { formatCount, formatDurationMs, formatTokens, formatUsd } from "../client/format";
import { buildAgentReport, buildReport } from "../server/report";
import { addBucket, applySession, emptyState, recordCall, type CallRecord, type ScanState } from "../server/scan/state";
import { agentReportOutput, usageReportOutput } from "../shared/usage";

process.env.TZ = "Asia/Shanghai";

const RealDate = Date;
const FIXED_NOW = new RealDate(2026, 1, 15, 10, 30, 0, 0).getTime();
const FixedDate = new Proxy(RealDate, {
  construct(target, args) {
    return Reflect.construct(target, args.length === 0 ? [FIXED_NOW] : args);
  },
  get(target, prop) {
    if (prop === "now") return () => FIXED_NOW;
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
globalThis.Date = FixedDate;

const at = (month: number, day: number, hour: number, minute = 0): number =>
  new RealDate(2026, month - 1, day, hour, minute, 0, 0).getTime();
const ENV_KEYS = [
  "HOME",
  "PASEO_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CODEBUDDY_CONFIG_DIR",
  "XDG_DATA_HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
];

function isolateEnv(root: string): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    process.env[key] = join(root, key.toLowerCase());
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function fixture() {
  const state = emptyState();
  state.meta = { lastScanAt: FIXED_NOW, scanError: null };
  const call = (timestamp: number, input: number, output: number, cost: number): CallRecord => ({
    t: timestamp,
    m: "gpt-5-5",
    p: "acme-project",
    s: "sess-codex-1",
    i: input,
    o: output,
    cr: 0,
    cw: 0,
    rz: 0,
    cost,
    credits: 0,
  });

  addBucket(state.buckets, "2026-02-14T23", "codex", "gpt-5-5", "acme-project", {
    r: 2,
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 10_000,
  });
  addBucket(state.buckets, "2026-02-15T00", "claude", "claude-sonnet-4-6", "beta-project", {
    r: 1,
    i: 100_000,
    o: 50_000,
    cr: 200_000,
    cost: 1.2,
  });
  addBucket(state.buckets, "2026-02-15T08", "opencode", "unknown-model-x", "gamma-project", {
    r: 1,
    i: 500_000,
    o: 100_000,
  });
  addBucket(state.buckets, "2026-02-08T12", "codex", "gpt-5-5", "acme-project", { r: 3, i: 100_000, o: 10_000 });
  addBucket(state.buckets, "2026-02-15T07", "pi", "gpt-5-5", "gamma-project", { r: 9, i: 9_000_000 });
  addBucket(state.buckets, "2025-12-31T23", "codex", "gpt-5-5", "acme-project", { r: 1, i: 1_000_000 });

  applySession(state.sessions, "codex", "sess-codex-1", {
    t: at(2, 14, 23, 10),
    r: 1,
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 10_000,
    p: "acme-project",
    model: "gpt-5-5",
    title: "Cross-midnight session",
  });
  applySession(state.sessions, "codex", "sess-codex-1", { t: at(2, 15, 0, 20), r: 1 });
  applySession(state.sessions, "opencode", "sess-unpriced", { t: at(2, 15, 8, 30), r: 1, i: 500_000, o: 100_000, p: "gamma-project" });
  applySession(state.sessions, "opencode", "sess-unpriced", { t: at(2, 15, 9, 10), r: 0 });

  recordCall(state, "codex", call(at(2, 15, 10), 50_000, 10_000, 0.25));
  recordCall(state, "codex", call(at(2, 15, 9, 30), 100_000, 20_000, 0));
  recordCall(state, "codex", { ...call(at(1, 20, 12), 1_000_000, 0, 0), s: "sess-old" });

  const hostBuckets: ScanState["hosts"][string]["buckets"] = {};
  addBucket(hostBuckets, "2026-02-14T23", "codex", "gpt-5-5", "remote-project", { r: 1, i: 200_000 });
  addBucket(hostBuckets, "2026-02-15T10", "claude", "claude-sonnet-4-6", "remote-project", {
    r: 1,
    i: 100_000,
    o: 20_000,
  });
  const hostSessions: ScanState["hosts"][string]["sessions"] = {};
  applySession(hostSessions, "claude", "sess-remote-1", {
    t: at(2, 15, 10, 10),
    r: 1,
    i: 100_000,
    o: 20_000,
    p: "remote-project",
    model: "claude-sonnet-4-6",
    title: "Remote session",
  });
  applySession(hostSessions, "claude", "sess-remote-1", { t: at(2, 15, 10, 20), r: 0 });
  state.hosts["lab-1"] = {
    target: "lab-1",
    buckets: hostBuckets,
    recent: { codex: [{ ...call(at(2, 15, 10, 5), 200_000, 0, 0), p: "remote-project", s: "sess-remote-codex" }] },
    sessions: hostSessions,
    lastPullAt: at(2, 15, 10, 29),
    lastAttemptAt: at(2, 15, 10, 29),
    lastError: null,
    node: "lab-node",
    generatedAt: at(2, 15, 10, 29),
  };
  return state;
}

const HOSTS = [
  { name: "lab-1", target: "lab-1", status: "ok" as const, lastPullAt: at(2, 15, 10, 29), lastError: null },
  { name: "idle-host", target: "idle-host", status: "never" as const, lastPullAt: null, lastError: null },
];
const ENABLED = new Set(["claude", "codex", "opencode", "agy"]);
const SCAN = { scanning: false, done: 0, total: 0 };

function calendarNonZero(calendar: { start: string; tokens: number[]; requests: number[]; sessions: number[] }) {
  const dates = calendarDates(calendar);
  return dates
    .map((date, index) => ({
      date,
      tokens: calendar.tokens[index] ?? 0,
      requests: calendar.requests[index] ?? 0,
      sessions: calendar.sessions[index] ?? 0,
    }))
    .filter((row) => row.tokens > 0 || row.requests > 0 || row.sessions > 0);
}

function main(): void {
  const restoreEnv = isolateEnv(join(tmpdir(), "agent-usage-baseline-env"));
  try {
    assert.deepEqual([formatTokens(999), formatTokens(1_000), formatTokens(1_500_000)], ["999", "1.0k", "1.50M"]);
    assert.deepEqual([formatUsd(0), formatUsd(0.12), formatUsd(10), formatUsd(1_000)], ["$0", "$0.12", "$10.0", "$1.0k"]);
    assert.deepEqual(
      [formatDurationMs(29_999), formatDurationMs(3_600_000), formatDurationMs(48 * 3_600_000)],
      ["<1m", "1h 0m", "2d 0h"],
    );
    assert.deepEqual([formatCount(10_000), formatCount(1_000_000)], ["10k", "1.0M"]);
    assert.equal(cacheHitRate({ input: 1_900_000, cacheRead: 4_200_000, cacheWrite: 500_000 }), 4_200_000 / 6_600_000);
    assert.equal(cacheHitRate({ input: 0, cacheRead: 0, cacheWrite: 0 }), null);
    const calendar = { start: "2024-02-27", tokens: [1, 2, 0, 0, 3], requests: [0, 0, 0, 1, 0], sessions: [0, 0, 0, 0, 0] };
    assert.equal(activeDays(calendar), 4);
    assert.deepEqual(streak(calendar), { current: 2, longest: 2 });
    assert.deepEqual(calendarDates(calendar), ["2024-02-27", "2024-02-28", "2024-02-29", "2024-03-01", "2024-03-02"]);

    const state = fixture();
    const report = buildReport(state, "7d", SCAN, HOSTS, undefined, ENABLED, null, "day");
    const agent = buildAgentReport(state, "codex", "7d", undefined, ENABLED, null, "day");

    assert.deepEqual(
      {
        generatedAt: report.generatedAt,
        firstDay: report.firstDay,
        totals: report.totals,
        previousTotals: report.previousTotals,
        agents: report.agents.map((row) => [row.id, row.requests, row.totalTokens, row.costUsd, row.unpricedTokens]),
        series: report.series.map((point) => [point.key, point.totalTokens, point.requests, point.costUsd, point.cacheSavingsUsd]),
        models: report.models.map((row) => [row.agent, row.model, row.totalTokens, row.reportedCostUsd, row.estimatedCostUsd, row.costSource]),
        projects: report.projects.map((row) => [row.project, row.requests, row.totalTokens]),
        origins: report.origins.map((row) => [row.id, row.requests, row.totalTokens]),
        sessions: [report.sessionStats.count, report.sessionStats.totalTokens, report.sessionStats.totalCostUsd, report.sessionStats.unpricedCount],
        requests: [report.requestStats.sampled, report.requestStats.medianTokens, report.requestStats.p90Tokens],
        calendar: calendarNonZero(report.calendar),
        monthToDate: report.monthToDate,
        weekday: report.weekday,
      },
      {
        generatedAt: FIXED_NOW,
        firstDay: "2025-12-31",
        totals: {
          requests: 6, input: 1_900_000, output: 370_000, cacheRead: 4_200_000, cacheWrite: 500_000,
          reasoning: 10_000, reportedCostUsd: 1.2, estimatedCostUsd: 17.1, costUsd: 18.3,
          cacheSavingsUsd: 18.54, unpricedTokens: 600_000, unpricedModels: ["unknown-model-x"], credits: 0,
        },
        previousTotals: {
          requests: 3, input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reasoning: 0,
          reportedCostUsd: 0, estimatedCostUsd: 0.8, costUsd: 0.8, cacheSavingsUsd: 0,
          unpricedTokens: 0, unpricedModels: [], credits: 0,
        },
        agents: [
          ["claude", 2, 470_000, 1.8, 0],
          ["codex", 3, 5_900_000, 16.5, 0],
          ["opencode", 1, 600_000, 0, 600_000],
        ],
        series: [
          ["2026-02-09", 0, 0, 0, 0],
          ["2026-02-10", 0, 0, 0, 0],
          ["2026-02-11", 0, 0, 0, 0],
          ["2026-02-12", 0, 0, 0, 0],
          ["2026-02-13", 0, 0, 0, 0],
          ["2026-02-14", 5_900_000, 3, 16.5, 18],
          ["2026-02-15", 1_070_000, 3, 1.8, 0.54],
        ],
        models: [
          ["codex", "gpt-5-5", 5_900_000, 0, 16.5, "estimated"],
          ["opencode", "unknown-model-x", 600_000, 0, 0, "unpriced"],
          ["claude", "claude-sonnet-4-6", 470_000, 1.2, 0.6, "mixed"],
        ],
        projects: [
          ["acme-project", 2, 5_700_000],
          ["gamma-project", 1, 600_000],
          ["beta-project", 1, 350_000],
          ["remote-project", 2, 320_000],
        ],
        origins: [
          ["local", 4, 6_650_000],
          ["lab-1", 2, 320_000],
          ["idle-host", 0, 0],
        ],
        sessions: [3, 6_420_000, 16.1, 1],
        requests: [3, 120_000, 200_000],
        calendar: [
          { date: "2025-12-31", tokens: 1_000_000, requests: 1, sessions: 0 },
          { date: "2026-02-08", tokens: 110_000, requests: 3, sessions: 0 },
          { date: "2026-02-14", tokens: 5_900_000, requests: 3, sessions: 1 },
          { date: "2026-02-15", tokens: 1_070_000, requests: 3, sessions: 2 },
        ],
        monthToDate: {
          costUsd: 19.1, reportedCostUsd: 1.2, estimatedCostUsd: 17.9,
          cacheSavingsUsd: 18.54, tokens: 7_080_000, requests: 9,
        },
        weekday: { tokens: [0, 0, 0, 0, 0, 5_900_000, 1_070_000], requests: [0, 0, 0, 0, 0, 3, 3] },
      },
    );

    assert.deepEqual(
      {
        agent: agent.agent,
        label: agent.label,
        totals: agent.totals,
        previousTotals: agent.previousTotals,
        series: agent.series.map((point) => [point.key, point.totalTokens, point.requests, point.costUsd]),
        models: agent.models.map((row) => [row.model, row.totalTokens, row.costUsd, row.costSource]),
        projects: agent.projects.map((row) => [row.project, row.requests, row.totalTokens]),
        requests: agent.requests.map((row) => [row.ts, row.model, row.origin, row.costUsd, row.costSource]),
        sessions: agent.sessions.map((session) => [session.id, session.durationMs, session.totalTokens, session.costUsd, session.costSource]),
        sessionCount: agent.sessionCount,
        requestStats: [agent.requestStats.sampled, agent.requestStats.medianTokens, agent.requestStats.p90Tokens],
        monthToDate: agent.monthToDate,
        weekday: agent.weekday,
      },
      {
        agent: "codex",
        label: "Codex",
        totals: {
          requests: 3, input: 1_200_000, output: 200_000, cacheRead: 4_000_000, cacheWrite: 500_000,
          reasoning: 10_000, reportedCostUsd: 0, estimatedCostUsd: 16.5, costUsd: 16.5,
          cacheSavingsUsd: 18, unpricedTokens: 0, unpricedModels: [], credits: 0,
        },
        previousTotals: {
          requests: 3, input: 100_000, output: 10_000, cacheRead: 0, cacheWrite: 0, reasoning: 0,
          reportedCostUsd: 0, estimatedCostUsd: 0.8, costUsd: 0.8, cacheSavingsUsd: 0,
          unpricedTokens: 0, unpricedModels: [], credits: 0,
        },
        series: [
          ["2026-02-09", 0, 0, 0],
          ["2026-02-10", 0, 0, 0],
          ["2026-02-11", 0, 0, 0],
          ["2026-02-12", 0, 0, 0],
          ["2026-02-13", 0, 0, 0],
          ["2026-02-14", 5_900_000, 3, 16.5],
          ["2026-02-15", 0, 0, 0],
        ],
        models: [["gpt-5-5", 5_900_000, 16.5, "estimated"]],
        projects: [
          ["acme-project", 2, 5_700_000],
          ["remote-project", 1, 200_000],
        ],
        requests: [
          [at(2, 15, 10, 5), "gpt-5-5", "lab-1", 1, "estimated"],
          [at(2, 15, 10), "gpt-5-5", "local", 0.25, "reported"],
          [at(2, 15, 9, 30), "gpt-5-5", "local", 1.1, "estimated"],
        ],
        sessions: [["sess-codex-1", 4_200_000, 5_700_000, 15.5, "estimated"]],
        sessionCount: 1,
        requestStats: [3, 120_000, 200_000],
        monthToDate: {
          costUsd: 17.3, reportedCostUsd: 0, estimatedCostUsd: 17.3,
          cacheSavingsUsd: 18, tokens: 6_010_000, requests: 6,
        },
        weekday: { tokens: [0, 0, 0, 0, 0, 5_900_000, 0], requests: [0, 0, 0, 0, 0, 3, 0] },
      },
    );

    assert.deepEqual(
      report.sessionStats.top.map((item) => [item.id, item.costSource]),
      [
        ["sess-codex-1", "estimated"],
        ["sess-unpriced", "unpriced"],
        ["sess-remote-1", "estimated"],
      ],
    );
    assert.deepEqual([report.sessionStats.medianDurationMs, report.sessionStats.p90DurationMs], [2_400_000, 4_200_000]);
    assert.deepEqual(report.pairs.agentModels.rows, ["codex", "opencode", "claude"]);
    assert.deepEqual(report.pairs.agentModels.cols, ["gpt-5-5", "unknown-model-x", "claude-sonnet-4-6"]);

    const today = buildReport(state, "today", SCAN, HOSTS, undefined, ENABLED, null, "day");
    assert.deepEqual([today.series.length, today.totals.requests, today.totals.costUsd, today.previousTotals.costUsd], [1, 3, 1.8, 16.5]);
    const hours = buildReport(state, "24h", SCAN, HOSTS, undefined, ENABLED, null, "hour");
    assert.deepEqual([hours.series.length, hours.series[0]?.key, hours.series.at(-1)?.key], [24, "2026-02-14T11", "2026-02-15T10"]);
    const week = buildReport(state, "7d", SCAN, HOSTS, undefined, ENABLED, null, "week");
    assert.deepEqual([week.series[0]?.key, week.series[0]?.label, week.series[0]?.full], ["2026-02-09", "2/9", "2/9\u20132/15"]);
    const month = buildReport(state, "7d", SCAN, HOSTS, undefined, ENABLED, null, "month");
    assert.deepEqual([month.series.length, month.series[0]?.key, month.series[0]?.label], [1, "2026-02", "2026/2"]);
    const custom = buildReport(state, "custom", SCAN, HOSTS, undefined, ENABLED, { from: "2026-02-15", to: "2026-02-14" }, "day");
    assert.deepEqual(custom.series.map((point) => point.key), ["2026-02-14", "2026-02-15"]);
    const fallback = buildReport(state, "custom", SCAN, HOSTS, undefined, ENABLED, { from: "", to: "" }, "day");
    assert.deepEqual([fallback.series.length, fallback.series[0]?.key], [30, "2026-01-17"]);
    const weeks = buildReport(state, "12w", SCAN, HOSTS, undefined, ENABLED, null, "week");
    assert.deepEqual([weeks.series.length, weeks.series[0]?.key], [12, "2025-11-24"]);

    const hostOnly = buildReport(state, "7d", SCAN, HOSTS, "lab-1", ENABLED, null, "day");
    assert.deepEqual([hostOnly.totals.requests, hostOnly.totals.costUsd, hostOnly.previousTotals.requests], [2, 1.6, 0]);
    assert.deepEqual(hostOnly.origins.map((row) => [row.id, row.requests]), [["local", 4], ["lab-1", 2], ["idle-host", 0]]);
    assert.deepEqual([hostOnly.sessionStats.count, hostOnly.requestStats.sampled], [1, 1]);

    const priced = buildReport(
      state,
      "7d",
      SCAN,
      HOSTS,
      undefined,
      ENABLED,
      null,
      "day",
      [{ model: "unknown-model-x", input: 2, output: 10 }],
    );
    assert.deepEqual([priced.totals.estimatedCostUsd, priced.totals.costUsd, priced.totals.unpricedTokens], [19.1, 20.3, 0]);
    assert.equal(priced.models.find((row) => row.model === "unknown-model-x")?.costSource, "estimated");

    assert.equal(usageReportOutput.safeParse(report).success, true);
    assert.equal(usageReportOutput.safeParse(hostOnly).success, true);
    assert.equal(usageReportOutput.safeParse(priced).success, true);
    assert.equal(agentReportOutput.safeParse(agent).success, true);
    assert.equal(fromReport(report).sessionCount, 3);
    const agentData = fromAgentReport(agent);
    assert.deepEqual([agentData.scope, agentData.label, agentData.agents[0]?.totalTokens, agentData.requests.length], [
      "agent",
      "Codex",
      5_900_000,
      3,
    ]);
    console.log("baseline checks passed");
  } finally {
    restoreEnv();
  }
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
