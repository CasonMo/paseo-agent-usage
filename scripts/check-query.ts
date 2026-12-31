import assert from "node:assert/strict";
import { activeDays as clientActiveDays, calendarDates, seriesCoverage } from "../client/dashboard-data";
import {
  CARD_CATALOG,
  addCard,
  defaultDashboard,
  partsForCards,
  toggleCardHidden,
  type CardId,
  type DashboardScope,
} from "../client/dashboard-model";
import { buildAgentReport, buildReport, buildUsageQuery, type HostView } from "../server/report";
import { addBucket, applySession, emptyState, recordCall, type CallRecord, type ScanState } from "../server/scan/state";
import {
  usageQueryRpc,
  usagePartSchema,
  type DashboardCard,
  type DashboardPage,
  type UsagePart,
  type UsageQueryInput,
  type UsageQueryOutput,
  type UsageViewData,
  type UsageViewResult,
} from "../shared/usage";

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

const ALL_PARTS = usagePartSchema.options;
const AGGREGATE_ONLY_PARTS: UsagePart[] = ["agents", "previousAgents", "agentModels", "projectAgents", "agentHours"];
const AGENT_ONLY_PARTS: UsagePart[] = ["sessions", "sessionCount", "requests"];
const ALL_AGGREGATE_PARTS = ALL_PARTS.filter((part) => !AGENT_ONLY_PARTS.includes(part));
const ALL_AGENT_PARTS = ALL_PARTS.filter((part) => !AGGREGATE_ONLY_PARTS.includes(part));

const EXPECTED_CARD_PARTS: Record<CardId, readonly [aggregate: UsagePart[], agent: UsagePart[]]> = {
  pulse: [
    ["totals", "previousTotals", "series", "activeDays", "firstDay"],
    ["totals", "previousTotals", "series", "activeDays", "firstDay"],
  ],
  trend: [["series"], ["series"]],
  periodCompare: [
    ["totals", "previousTotals"],
    ["totals", "previousTotals"],
  ],
  anomaly: [["series"], ["series"]],
  agentShare: [["agents"], []],
  hostCompare: [[], []],
  tokenComposition: [["totals"], ["totals"]],
  modelRank: [["models"], ["models"]],
  projectRank: [["projects"], ["projects"]],
  agentModel: [["agents", "agentModels"], []],
  projectAgent: [["projectAgents"], []],
  treemap: [["agents", "agentModels", "projectAgents"], []],
  cacheHit: [
    ["totals", "series"],
    ["totals", "series"],
  ],
  cacheFlow: [
    ["totals", "series"],
    ["totals", "series"],
  ],
  avgRequest: [
    ["totals", "series"],
    ["totals", "series"],
  ],
  ioStructure: [
    ["totals", "series"],
    ["totals", "series"],
  ],
  efficiencyQuadrant: [["models"], ["models"]],
  cost: [
    ["totals", "agents", "series"],
    ["totals", "series"],
  ],
  cumulative: [
    ["series", "agents"],
    ["totals", "series"],
  ],
  calendar: [["calendar"], ["calendar"]],
  punchcard: [["hourOfWeek"], ["hourOfWeek"]],
  hourly: [
    ["hourOfDay", "sessionStarts"],
    ["hourOfDay", "sessionStarts"],
  ],
  weekday: [["weekday"], ["weekday"]],
  activity: [["calendar"], ["calendar"]],
  timeAgent: [["agentHours"], []],
  sessionScatter: [["sessionStats"], ["sessionStats"]],
  sessionDistribution: [["sessionStats"], ["sessionStats"]],
  topSessions: [["sessionStats"], ["sessionStats"]],
  swimlane: [["sessionStats"], ["sessionStats"]],
  requestSize: [["requestStats"], ["requestStats"]],
  recentPace: [["requestStats"], ["requestStats"]],
  sessionTable: [["sessionStats"], ["sessions", "sessionCount"]],
  requestLog: [["requestStats"], ["requests"]],
  agentRadar: [["agents"], []],
  budget: [["monthToDate", "agents"], []],
  coverage: [["activeDays", "firstDay"], []],
};

function expectedParts(parts: readonly UsagePart[]): UsagePart[] {
  const set = new Set(parts);
  return ALL_PARTS.filter((part) => set.has(part));
}

function pageExpectedParts(page: DashboardPage, scope: DashboardScope): UsagePart[] {
  const parts: UsagePart[] = [];
  for (const instance of page.cards) {
    if (instance.hidden) continue;
    assert.ok(instance.card in EXPECTED_CARD_PARTS, `unknown card ${instance.card}`);
    parts.push(...EXPECTED_CARD_PARTS[instance.card as CardId][scope === "aggregate" ? 0 : 1]);
  }
  return expectedParts(parts);
}

function fixture(): ScanState {
  const state = emptyState();
  state.meta = { lastScanAt: FIXED_NOW, scanError: "synthetic partial scan" };
  const call = (timestamp: number, input: number, output: number, cost: number, model = "gpt-5-5", project = "acme-project"): CallRecord => ({
    t: timestamp,
    m: model,
    p: project,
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
  applySession(state.sessions, "agy", "sess-agy-only", {
    t: at(2, 12, 9, 0),
    r: 1,
    i: 1_000,
    p: "delta-project",
    model: "gemini-3",
    title: "Session-only active day",
  });

  recordCall(state, "codex", call(at(2, 15, 10), 50_000, 10_000, 0.25));
  recordCall(state, "codex", call(at(2, 15, 9, 30), 100_000, 20_000, 0));
  recordCall(state, "codex", { ...call(at(1, 20, 12), 1_000_000, 0, 0), s: "sess-old" });
  recordCall(state, "claude", call(at(2, 15, 10, 15), 30_000, 5_000, 0.1, "claude-sonnet-4-6", "beta-project"));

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

const HOSTS: HostView[] = [
  { name: "lab-1", target: "lab-1", status: "ok", lastPullAt: at(2, 15, 10, 29), lastError: null },
  { name: "idle-host", target: "idle-host", status: "never", lastPullAt: null, lastError: null },
  { name: "offline-host", target: "offline-host", status: "error", lastPullAt: null, lastError: "synthetic failure" },
];
const ENABLED = new Set(["claude", "codex", "opencode", "agy"]);
const SCAN = { scanning: true, done: 4, total: 9 };
const PRICES = [{ model: "unknown-model-x", input: 2, output: 10 }];

type ViewInput = Extract<UsageQueryInput, { kind: "view" }>;

function query(
  state: ScanState,
  input: UsageQueryInput,
  hosts: HostView[] = HOSTS,
  enabled: ReadonlySet<string> | undefined = ENABLED,
  prices = PRICES,
): UsageQueryOutput {
  return buildUsageQuery(state, input, SCAN, hosts, enabled, prices);
}

function viewOf(
  state: ScanState,
  input: ViewInput,
  hosts: HostView[] = HOSTS,
  enabled: ReadonlySet<string> | undefined = ENABLED,
  prices = PRICES,
): UsageViewResult {
  const output = buildUsageQuery(state, input, SCAN, hosts, enabled, prices);
  if (output.kind !== "view") throw new Error(`expected view, got ${output.kind}`);
  return output;
}

function part<K extends UsagePart>(view: UsageViewResult, key: K): NonNullable<UsageViewData[K]> {
  const value = view.data[key];
  assert.notEqual(value, undefined, `missing data part ${key}`);
  return value as NonNullable<UsageViewData[K]>;
}

function assertExactParts(view: UsageViewResult, parts: readonly UsagePart[]): void {
  assert.deepEqual(Object.keys(view.data).slice().sort(), [...parts].slice().sort());
}

function assertOutputSchema(output: UsageQueryOutput): void {
  const parsed = usageQueryRpc.output.safeParse(output);
  assert.equal(
    parsed.success,
    true,
    parsed.success ? "" : parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "),
  );
}

function guardedState(
  state: ScanState,
  forbidden: readonly ("sessions" | "recent")[],
  allowedSessionKeys?: ReadonlySet<string>,
): { state: ScanState; hits: Set<string> } {
  const hits = new Set<string>();
  const blocked = new Set<string>(forbidden);
  const entryProxies = new Map<object, object>();
  const wrapEntries = (sessions: ScanState["sessions"]): ScanState["sessions"] => {
    if (!allowedSessionKeys) return sessions;
    return new Proxy(sessions, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (typeof prop === "string" && value && typeof value === "object") {
          let proxy = entryProxies.get(value);
          if (!proxy) {
            proxy = new Proxy(value, {
              get(entryTarget, entryProp, entryReceiver) {
                if (typeof entryProp === "string" && !allowedSessionKeys.has(entryProp)) {
                  throw new Error(`unexpected session field read: ${entryProp}`);
                }
                return Reflect.get(entryTarget, entryProp, entryReceiver);
              },
            });
            entryProxies.set(value, proxy);
          }
          return proxy;
        }
        return value;
      },
    });
  };
  const hostProxies = new Map<string, ScanState["hosts"][string]>();
  const wrapHost = (host: ScanState["hosts"][string]): ScanState["hosts"][string] =>
    new Proxy(host, {
      get(target, prop, receiver) {
        if (prop === "sessions" || prop === "recent") {
          hits.add(prop);
          if (blocked.has(prop)) throw new Error(`unexpected read of host ${prop}`);
          const value: unknown = Reflect.get(target, prop, receiver);
          return prop === "sessions" ? wrapEntries(value as ScanState["sessions"]) : value;
        }
        return Reflect.get(target, prop, receiver);
      },
    });
  const hostsProxy = new Proxy(state.hosts, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop === "string" && value && typeof value === "object") {
        let proxy = hostProxies.get(prop);
        if (!proxy) {
          proxy = wrapHost(value as ScanState["hosts"][string]);
          hostProxies.set(prop, proxy);
        }
        return proxy;
      }
      return value;
    },
  });
  const proxy = new Proxy(state, {
    get(target, prop, receiver) {
      if (prop === "sessions" || prop === "recent") {
        hits.add(prop);
        if (blocked.has(prop)) throw new Error(`unexpected read of state ${prop}`);
        const value: unknown = Reflect.get(target, prop, receiver);
        return prop === "sessions" ? wrapEntries(value as ScanState["sessions"]) : value;
      }
      if (prop === "hosts") return hostsProxy;
      return Reflect.get(target, prop, receiver);
    },
  });
  return { state: proxy, hits };
}

function checkOnDemand(
  state: ScanState,
  parts: UsagePart[],
  forbidden: readonly ("sessions" | "recent")[],
  expectedTouched: readonly ("sessions" | "recent")[] = [],
  agent?: ViewInput["agent"],
): void {
  const guarded = guardedState(state, forbidden);
  const input: ViewInput = { kind: "view", range: "7d", granularity: "day", parts, ...(agent ? { agent } : {}) };
  const view = viewOf(guarded.state, input);
  assertExactParts(view, parts);
  for (const key of forbidden) assert.equal(guarded.hits.has(key), false, `unexpected ${key} access for ${parts.join(",")}`);
  for (const key of expectedTouched) assert.equal(guarded.hits.has(key), true, `expected ${key} access for ${parts.join(",")}`);
}

function checkSchemas(): void {
  assert.equal(usageQueryRpc.name, "usage.query");
  assert.equal(usageQueryRpc.input.safeParse({ kind: "today" }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "unpriced" }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: [] }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["totals"] }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({}).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "bogus" }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", parts: ["totals"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "forever", parts: ["totals"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d" }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: "totals" }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["bogus"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["totals"], granularity: "second" }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["totals"], from: 123 }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["totals"], agent: 123 }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "today" }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "view" }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "unpriced" }).success, false);
}

function checkAggregateParity(state: ScanState): void {
  const report = buildReport(state, "7d", SCAN, HOSTS, undefined, ENABLED, null, "day", PRICES);
  const view = viewOf(state, { kind: "view", range: "7d", granularity: "day", parts: ALL_AGGREGATE_PARTS });
  assertExactParts(view, ALL_AGGREGATE_PARTS);
  assertOutputSchema(view);
  assert.equal(view.generatedAt, report.generatedAt);
  assert.equal(view.scanning, report.scanning);
  assert.equal(view.scanDone, report.scanDone);
  assert.equal(view.scanTotal, report.scanTotal);
  assert.equal(view.scanError, report.scanError);
  assert.equal(view.firstDay, report.firstDay);
  assert.equal(view.agent, undefined);
  assert.equal(view.todayTokens, undefined);
  assert.deepEqual(view.origins, report.origins);
  assert.deepEqual(view.availableAgents, report.agents.map((row) => ({ id: row.id, label: row.label })));
  assert.deepEqual(part(view, "totals"), report.totals);
  assert.deepEqual(part(view, "previousTotals"), report.previousTotals);
  assert.deepEqual(part(view, "agents"), report.agents);
  assert.deepEqual(part(view, "previousAgents"), report.previousAgents);
  assert.deepEqual(part(view, "series"), report.series);
  assert.deepEqual(part(view, "models"), report.models);
  assert.deepEqual(part(view, "projects"), report.projects);
  assert.deepEqual(part(view, "calendar"), report.calendar);
  assert.deepEqual(part(view, "hourOfWeek"), report.hourOfWeek);
  assert.deepEqual(part(view, "hourOfDay"), report.hourOfDay);
  assert.deepEqual(part(view, "weekday"), report.weekday);
  assert.deepEqual(part(view, "monthToDate"), report.monthToDate);
  assert.deepEqual(part(view, "sessionStats"), report.sessionStats);
  assert.deepEqual(part(view, "sessionStarts"), report.sessionStats.startHours);
  assert.deepEqual(part(view, "requestStats"), report.requestStats);
  assert.deepEqual(part(view, "agentModels"), report.pairs.agentModels);
  assert.deepEqual(part(view, "projectAgents"), report.pairs.projectAgents);
  assert.deepEqual(part(view, "agentHours"), report.pairs.agentHours);
  assert.deepEqual(part(view, "activeDays"), {
    active: clientActiveDays(report.calendar),
    days: report.calendar.tokens.length,
  });
  assert.equal(part(view, "firstDay"), report.firstDay);
  assert.equal("pairs" in view.data, false);
  assert.equal("sessions" in view.data, false);

  const dates = calendarDates(part(view, "calendar"));
  const dayIndex = (date: string): number => dates.indexOf(date);
  assert.equal(part(view, "calendar").sessions[dayIndex("2026-02-14")], 1, "cross-midnight session counts on start day");
  assert.equal(part(view, "calendar").sessions[dayIndex("2026-02-15")], 2);
  assert.equal(part(view, "calendar").sessions[dayIndex("2026-02-12")], 1, "session-only day");
  assert.equal(part(view, "calendar").tokens[dayIndex("2026-02-12")], 0);
  assert.equal(part(view, "calendar").requests[dayIndex("2026-02-12")], 0);
  const tokenAndRequestDays = part(view, "calendar").tokens.reduce(
    (count, tokens, index) =>
      count + (tokens > 0 || (part(view, "calendar").requests[index] ?? 0) > 0 ? 1 : 0),
    0,
  );
  assert.equal(part(view, "activeDays").active, tokenAndRequestDays + 1, "active days include session-only days");

  const unpricedReport = buildReport(state, "7d", SCAN, HOSTS, undefined, ENABLED, null, "day");
  const unpricedView = viewOf(
    state,
    { kind: "view", range: "7d", granularity: "day", parts: ["totals", "models"] },
    HOSTS,
    ENABLED,
    [],
  );
  assert.deepEqual(part(unpricedView, "totals"), unpricedReport.totals);
  assert.deepEqual(part(unpricedView, "models"), unpricedReport.models);
  assert.ok(part(view, "totals").costUsd > part(unpricedView, "totals").costUsd);
  assert.equal(part(view, "totals").unpricedTokens, 0);
  assert.equal(part(unpricedView, "totals").unpricedTokens, 600_000);
}

function checkTodayAndUnpriced(state: ScanState): void {
  const todayReport = buildReport(state, "today", SCAN, HOSTS, undefined, ENABLED, null, "day", PRICES);
  const todaySum = todayReport.totals.input + todayReport.totals.output + todayReport.totals.cacheRead + todayReport.totals.cacheWrite;
  const today = query(state, { kind: "today" });
  if (today.kind !== "today") throw new Error("expected today");
  assert.equal(today.totalTokens, todaySum);
  assert.equal(today.scanning, SCAN.scanning);
  assertOutputSchema(today);

  const todayView = viewOf(state, { kind: "view", range: "today", granularity: "day", parts: ["totals"] });
  assert.deepEqual(part(todayView, "totals"), todayReport.totals);
  assert.equal(todayView.todayTokens, todaySum);
  assert.deepEqual(todayView.origins, todayReport.origins);

  const originReport = buildReport(state, "today", SCAN, HOSTS, "lab-1", ENABLED, null, "day", PRICES);
  const originView = viewOf(state, {
    kind: "view",
    range: "today",
    origin: "lab-1",
    granularity: "day",
    parts: ["totals", "firstDay"],
  });
  assert.deepEqual(part(originView, "totals"), originReport.totals);
  assert.equal(originView.todayTokens, undefined);
  assert.deepEqual(originView.origins, todayReport.origins);

  const agentReport = buildAgentReport(state, "codex", "today", undefined, ENABLED, null, "day", PRICES);
  const agentView = viewOf(state, {
    kind: "view",
    range: "today",
    agent: "codex",
    granularity: "day",
    parts: ["totals", "sessions", "requests"],
  });
  assert.deepEqual(part(agentView, "totals"), agentReport.totals);
  assert.equal(agentView.todayTokens, undefined);
  assert.deepEqual(agentView.origins, todayReport.origins);

  const unpricedReport = buildReport(state, "30d", SCAN, HOSTS, undefined, ENABLED, null, "day", PRICES);
  const unpriced = query(state, { kind: "unpriced" });
  if (unpriced.kind !== "unpriced") throw new Error("expected unpriced");
  assert.deepEqual(unpriced.unpricedModels, unpricedReport.totals.unpricedModels);
  assertOutputSchema(unpriced);

  const rawUnpricedReport = buildReport(state, "30d", SCAN, HOSTS, undefined, ENABLED, null, "day");
  const rawUnpriced = query(state, { kind: "unpriced" }, HOSTS, ENABLED, []);
  if (rawUnpriced.kind !== "unpriced") throw new Error("expected unpriced");
  assert.deepEqual(rawUnpriced.unpricedModels, rawUnpricedReport.totals.unpricedModels);
  assert.deepEqual(rawUnpriced.unpricedModels, ["unknown-model-x"]);
}

function checkAgentParity(state: ScanState): void {
  const aggregateReport = buildReport(state, "7d", SCAN, HOSTS, undefined, ENABLED, null, "day", PRICES);
  for (const agent of ["codex", "opencode", "agy"] as const) {
    const report = buildAgentReport(state, agent, "7d", undefined, ENABLED, null, "day", PRICES);
    const view = viewOf(state, { kind: "view", range: "7d", agent, granularity: "day", parts: ALL_AGENT_PARTS });
    assertExactParts(view, ALL_AGENT_PARTS);
    assertOutputSchema(view);
    assert.equal(view.generatedAt, aggregateReport.generatedAt);
    assert.equal(view.agent, agent);
    assert.equal(view.label, report.label);
    assert.equal(view.firstDay, aggregateReport.firstDay, "top-level firstDay stays global");
    assert.equal(view.scanError, aggregateReport.scanError);
    assert.equal(view.todayTokens, undefined);
    assert.deepEqual(view.origins, aggregateReport.origins, "toolbar origins use aggregate same-window view");
    assert.deepEqual(
      view.availableAgents,
      aggregateReport.agents.map((row) => ({ id: row.id, label: row.label })),
      "toolbar agents use aggregate same-window view",
    );
    assert.deepEqual(part(view, "totals"), report.totals);
    assert.deepEqual(part(view, "previousTotals"), report.previousTotals);
    assert.deepEqual(part(view, "series"), report.series);
    assert.deepEqual(part(view, "models"), report.models);
    assert.deepEqual(part(view, "projects"), report.projects);
    assert.deepEqual(part(view, "calendar"), report.calendar);
    assert.deepEqual(part(view, "hourOfWeek"), report.hourOfWeek);
    assert.deepEqual(part(view, "hourOfDay"), report.hourOfDay);
    assert.deepEqual(part(view, "weekday"), report.weekday);
    assert.deepEqual(part(view, "monthToDate"), report.monthToDate);
    assert.deepEqual(part(view, "sessionStats"), report.sessionStats);
    assert.deepEqual(part(view, "sessionStarts"), report.sessionStats.startHours);
    assert.deepEqual(part(view, "requestStats"), report.requestStats);
    assert.deepEqual(part(view, "sessions"), report.sessions);
    assert.equal(part(view, "sessionCount"), report.sessionCount);
    assert.deepEqual(part(view, "requests"), report.requests);
    assert.equal(part(view, "firstDay"), report.firstDay, "data.firstDay is scoped to the agent");
    assert.deepEqual(part(view, "activeDays"), {
      active: clientActiveDays(report.calendar),
      days: report.calendar.tokens.length,
    });
  }

  const hostReport = buildReport(state, "7d", SCAN, HOSTS, "lab-1", ENABLED, null, "day", PRICES);
  const hostAgentReport = buildAgentReport(state, "codex", "7d", "lab-1", ENABLED, null, "day", PRICES);
  const hostView = viewOf(state, {
    kind: "view",
    range: "7d",
    origin: "lab-1",
    agent: "codex",
    granularity: "day",
    parts: ["totals", "sessions", "requests"],
  });
  assert.deepEqual(part(hostView, "totals"), hostAgentReport.totals);
  assert.deepEqual(part(hostView, "sessions"), hostAgentReport.sessions);
  assert.deepEqual(part(hostView, "requests"), hostAgentReport.requests);
  assert.deepEqual(hostView.origins, hostReport.origins, "origin-filtered view keeps toolbar origins");
  assert.deepEqual(
    hostView.availableAgents,
    hostReport.agents.map((row) => ({ id: row.id, label: row.label })),
    "origin-filtered toolbar agents match the old overview query",
  );

  const codexReport = buildAgentReport(state, "codex", "7d", undefined, ENABLED, null, "day", PRICES);
  assert.ok(codexReport.requests.length > 0);
  assert.deepEqual(
    codexReport.requests.map((row) => row.ts),
    [...codexReport.requests.map((row) => row.ts)].sort((left, right) => right - left),
    "request rows sort newest first",
  );
  assert.equal(
    codexReport.sessions.every((session, index) => index === 0 || (codexReport.sessions[index - 1]?.start ?? 0) >= session.start),
    true,
    "session rows sort newest first",
  );
}

function checkCustomAndRhythm(state: ScanState): void {
  const customOld = buildReport(
    state,
    "custom",
    SCAN,
    HOSTS,
    undefined,
    ENABLED,
    { from: "2026-02-14", to: "2026-02-15" },
    "hour",
    PRICES,
  );
  const customView = viewOf(state, {
    kind: "view",
    range: "custom",
    from: "2026-02-14",
    to: "2026-02-15",
    granularity: "hour",
    parts: ["totals", "previousTotals", "series", "hourOfWeek", "hourOfDay", "weekday", "calendar", "activeDays", "firstDay"],
  });
  assert.deepEqual(part(customView, "totals"), customOld.totals);
  assert.deepEqual(part(customView, "previousTotals"), customOld.previousTotals);
  assert.deepEqual(part(customView, "series"), customOld.series);
  assert.deepEqual(part(customView, "hourOfWeek"), customOld.hourOfWeek);
  assert.deepEqual(part(customView, "hourOfDay"), customOld.hourOfDay);
  assert.deepEqual(part(customView, "weekday"), customOld.weekday);
  assert.deepEqual(part(customView, "calendar"), customOld.calendar);
  assert.deepEqual(part(customView, "activeDays"), {
    active: clientActiveDays(customOld.calendar),
    days: customOld.calendar.tokens.length,
  });
  assert.equal(part(customView, "firstDay"), customOld.firstDay);

  const reversedOld = buildReport(
    state,
    "custom",
    SCAN,
    HOSTS,
    undefined,
    ENABLED,
    { from: "2026-02-15", to: "2026-02-14" },
    "day",
    PRICES,
  );
  const reversedView = viewOf(state, {
    kind: "view",
    range: "custom",
    from: "2026-02-15",
    to: "2026-02-14",
    granularity: "day",
    parts: ["series", "calendar"],
  });
  assert.deepEqual(part(reversedView, "series"), reversedOld.series);
  assert.deepEqual(part(reversedView, "calendar"), reversedOld.calendar);

  const hoursReport = buildReport(state, "24h", SCAN, HOSTS, undefined, ENABLED, null, "hour", PRICES);
  const hoursView = viewOf(state, {
    kind: "view",
    range: "24h",
    granularity: "hour",
    parts: ["series", "hourOfWeek", "hourOfDay", "weekday"],
  });
  assert.deepEqual(part(hoursView, "series"), hoursReport.series);
  assert.deepEqual(part(hoursView, "hourOfWeek"), hoursReport.hourOfWeek);
  assert.deepEqual(part(hoursView, "hourOfDay"), hoursReport.hourOfDay);
  assert.deepEqual(part(hoursView, "weekday"), hoursReport.weekday);
}

function checkEmptyState(): void {
  const state = emptyState();
  const aggregateReport = buildReport(state, "7d", SCAN, [], undefined, ENABLED, null, "day", PRICES);
  const view = viewOf(
    state,
    { kind: "view", range: "7d", granularity: "day", parts: ALL_AGGREGATE_PARTS },
    [],
  );
  assertExactParts(view, ALL_AGGREGATE_PARTS);
  assert.deepEqual(part(view, "totals"), aggregateReport.totals);
  assert.deepEqual(part(view, "series"), aggregateReport.series);
  assert.deepEqual(part(view, "calendar"), aggregateReport.calendar);
  assert.deepEqual(part(view, "agents"), []);
  assert.deepEqual(part(view, "models"), []);
  assert.deepEqual(part(view, "projects"), []);
  assert.deepEqual(part(view, "activeDays"), { active: 0, days: aggregateReport.calendar.tokens.length });
  assert.equal(part(view, "firstDay"), null);
  assert.equal(view.firstDay, null);
  assert.equal(view.todayTokens, undefined);
  assert.deepEqual(view.availableAgents, []);
  assert.deepEqual(view.origins, [
    { id: "local", label: "本机", status: "ok", lastPullAt: null, lastError: null, requests: 0, totalTokens: 0, credits: 0 },
  ]);

  const agentReport = buildAgentReport(state, "codex", "7d", undefined, ENABLED, null, "day", PRICES);
  const agentView = viewOf(
    state,
    { kind: "view", range: "7d", agent: "codex", granularity: "day", parts: ALL_AGENT_PARTS },
    [],
  );
  assertExactParts(agentView, ALL_AGENT_PARTS);
  assert.deepEqual(part(agentView, "totals"), agentReport.totals);
  assert.deepEqual(part(agentView, "sessions"), []);
  assert.equal(part(agentView, "sessionCount"), 0);
  assert.deepEqual(part(agentView, "requests"), []);
  assert.deepEqual(part(agentView, "activeDays"), { active: 0, days: agentReport.calendar.tokens.length });
  assert.equal(part(agentView, "firstDay"), null);
  assert.equal(agentView.firstDay, null);

  const today = query(state, { kind: "today" }, [], ENABLED, PRICES);
  if (today.kind !== "today") throw new Error("expected today");
  assert.equal(today.totalTokens, 0);
  const unpriced = query(state, { kind: "unpriced" }, [], ENABLED, PRICES);
  if (unpriced.kind !== "unpriced") throw new Error("expected unpriced");
  assert.deepEqual(unpriced.unpricedModels, []);
}

function shiftDateKey(dateKey: string, days: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

function checkSeriesCoverageIn(tz: string): void {
  const wide = emptyState();
  addBucket(wide.buckets, "2015-01-01T00", "codex", "gpt-5-5", "acme-project", { r: 1, i: 1_000_000 });
  addBucket(wide.buckets, "2020-06-15T12", "codex", "gpt-5-5", "acme-project", { r: 1, i: 1_000_000 });
  addBucket(wide.buckets, "2024-12-31T23", "codex", "gpt-5-5", "acme-project", { r: 1, i: 1_000_000 });
  const custom = (
    granularity: NonNullable<ViewInput["granularity"]>,
    from = "2015-01-01",
    to = "2024-12-31",
  ): ViewInput => ({ kind: "view", range: "custom", from, to, granularity, parts: ["totals", "series"] });
  const run = (state: ScanState, input: ViewInput) => {
    const view = viewOf(state, input, []);
    const series = part(view, "series");
    return {
      view,
      series,
      coverage: seriesCoverage(input, series),
      requests: series.reduce((sum, point) => sum + point.requests, 0),
    };
  };
  const intervalRequests = (state: ScanState, from: string, to: string): number =>
    part(viewOf(state, { kind: "view", range: "custom", from, to, granularity: "day", parts: ["totals"] }, []), "totals").requests;

  const hour = run(wide, custom("hour"));
  assert.equal(hour.series.length, 2400, `${tz} hour points`);
  assert.deepEqual(hour.coverage, { from: hour.series[0].full, to: hour.series[2399].full }, `${tz} hour coverage`);
  assert.deepEqual(hour.coverage, { from: "2024-09-23 00:00", to: "2024-12-31 23:00" }, `${tz} hour range`);
  assert.equal(part(hour.view, "totals").requests, 3, `${tz} hour totals keep full window`);
  assert.equal(hour.requests, 1, `${tz} hour series covers tail only`);
  assert.equal(intervalRequests(wide, "2024-09-23", "2024-12-31"), hour.requests, `${tz} hour interval total`);

  const day = run(wide, custom("day"));
  assert.equal(day.series.length, 400);
  assert.deepEqual(day.coverage, { from: "2015-01-01", to: "2016-02-04" });
  assert.equal(part(day.view, "totals").requests, 3);
  assert.equal(day.requests, 1);
  assert.equal(intervalRequests(wide, "2015-01-01", "2016-02-04"), day.requests);

  const week = run(wide, custom("week"));
  assert.equal(week.series.length, 480);
  assert.deepEqual(week.coverage, { from: "2015-01-01", to: "2024-03-10" });
  assert.equal(part(week.view, "totals").requests, 3);
  assert.equal(week.requests, 2);
  assert.equal(intervalRequests(wide, "2015-01-01", "2024-03-10"), week.requests);

  const month = run(wide, custom("month"));
  assert.equal(month.series.length, 120);
  assert.equal(month.coverage, null);
  assert.equal(part(month.view, "totals").requests, 3);

  for (const granularity of ["hour", "day", "week"] as const) {
    const forward = run(wide, custom(granularity));
    const reversed = run(wide, custom(granularity, "2024-12-31", "2015-01-01"));
    assert.deepEqual(reversed.series, forward.series, `${tz} reversed ${granularity}`);
    assert.deepEqual(part(reversed.view, "totals"), part(forward.view, "totals"));
    assert.deepEqual(reversed.coverage, forward.coverage);
  }

  const dayExact = run(wide, custom("day", "2020-01-01", shiftDateKey("2020-01-01", 399)));
  assert.equal(dayExact.series.length, 400);
  assert.equal(dayExact.coverage, null, `${tz} exact 400 days is not truncated`);
  const dayOver = run(wide, custom("day", "2020-01-01", shiftDateKey("2020-01-01", 400)));
  assert.equal(dayOver.series.length, 400);
  assert.deepEqual(dayOver.coverage, { from: "2020-01-01", to: shiftDateKey("2020-01-01", 399) });

  const hourExact = run(wide, custom("hour", "2020-01-01", shiftDateKey("2020-01-01", 99)));
  assert.equal(hourExact.series.length, 2400);
  assert.equal(hourExact.coverage, null, `${tz} exact 2400 hours is not truncated`);
  const hourOver = run(wide, custom("hour", "2020-01-01", shiftDateKey("2020-01-01", 100)));
  assert.equal(hourOver.series.length, 2400);
  assert.deepEqual(hourOver.coverage, {
    from: `${shiftDateKey("2020-01-01", 1)} 00:00`,
    to: `${shiftDateKey("2020-01-01", 100)} 23:00`,
  });

  const weekExact = run(wide, custom("week", "2020-01-06", shiftDateKey("2020-01-06", 480 * 7 - 1)));
  assert.equal(weekExact.series.length, 480);
  assert.equal(weekExact.coverage, null, `${tz} exact 480 weeks is not truncated`);
  const weekOver = run(wide, custom("week", "2020-01-06", shiftDateKey("2020-01-06", 480 * 7)));
  assert.equal(weekOver.series.length, 480);
  assert.deepEqual(weekOver.coverage, { from: "2020-01-06", to: shiftDateKey("2020-01-06", 480 * 7 - 1) });
  const weekAligned = run(wide, custom("week", "2020-01-08", shiftDateKey("2020-01-06", 480 * 7)));
  assert.equal(weekAligned.series.length, 480);
  assert.deepEqual(weekAligned.coverage, { from: "2020-01-08", to: shiftDateKey("2020-01-06", 480 * 7 - 1) });

  const recent = emptyState();
  addBucket(recent.buckets, "2025-03-01T00", "codex", "gpt-5-5", "acme-project", { r: 1, i: 1_000_000 });
  addBucket(recent.buckets, "2025-06-01T12", "codex", "gpt-5-5", "acme-project", { r: 1, i: 1_000_000 });
  addBucket(recent.buckets, "2026-02-10T12", "codex", "gpt-5-5", "acme-project", { r: 1, i: 1_000_000 });
  const twelveHours = run(recent, { kind: "view", range: "12m", granularity: "hour", parts: ["totals", "series"] });
  assert.equal(twelveHours.series.length, 2400, `${tz} 12m/hour points`);
  assert.deepEqual(
    twelveHours.coverage,
    { from: twelveHours.series[0].full, to: twelveHours.series[2399].full },
    `${tz} 12m/hour coverage`,
  );
  assert.match(twelveHours.coverage!.from, /^\d{4}-\d{2}-\d{2} \d{2}:00$/, `${tz} hour label`);
  assert.equal(part(twelveHours.view, "totals").requests, 3);
  assert.equal(twelveHours.requests, 1);

  for (const granularity of ["hour", "day", "week", "month"] as const) {
    assert.equal(run(wide, custom(granularity, "2026-02-10", "2026-02-15")).coverage, null, `${tz} short ${granularity}`);
  }
  for (const [range, granularity] of [
    ["24h", "hour"],
    ["today", "day"],
    ["7d", "day"],
    ["30d", "day"],
    ["12w", "hour"],
    ["12w", "week"],
    ["12m", "day"],
    ["12m", "week"],
    ["12m", "month"],
  ] as const) {
    const input: ViewInput = { kind: "view", range, granularity, parts: ["series"] };
    const view = viewOf(wide, input, []);
    assert.equal(seriesCoverage(input, part(view, "series")), null, `${tz} preset ${range}/${granularity}`);
    if (range === "12w" && granularity === "hour") assert.ok(part(view, "series").length < 2400, `${tz} 12w/hour below cap`);
  }

  const empty = emptyState();
  for (const granularity of ["hour", "day", "week"] as const) {
    const result = run(empty, custom(granularity));
    assert.equal(result.series.length, granularity === "hour" ? 2400 : granularity === "day" ? 400 : 480);
    assert.ok(result.coverage, `${tz} no-data ${granularity} still reports coverage`);
  }
  assert.equal(run(empty, custom("month")).coverage, null);
  assert.equal(seriesCoverage(custom("hour"), undefined), null);
  assert.equal(seriesCoverage(custom("hour"), []), null);

  const sameDayInput = custom("hour", "2026-02-10", "2026-02-15");
  const sameDay = run(wide, sameDayInput);
  assert.equal(sameDay.coverage, null);
  const missingHours = sameDay.series.slice(5);
  assert.deepEqual(
    seriesCoverage(sameDayInput, missingHours),
    { from: missingHours[0].full, to: missingHours[missingHours.length - 1].full },
    `${tz} same-day missing hours`,
  );
}

function checkSeriesCoverage(): void {
  const previousTz = process.env.TZ;
  try {
    for (const tz of ["Asia/Shanghai", "UTC"]) {
      process.env.TZ = tz;
      checkSeriesCoverageIn(tz);
    }
  } finally {
    process.env.TZ = previousTz;
  }
}

function checkPartsCoverage(): void {
  const dashboard = defaultDashboard();
  assert.equal(dashboard.pages.length, 6);
  const cardIds = Object.keys(CARD_CATALOG) as CardId[];
  assert.equal(cardIds.length, 36);
  assert.deepEqual(Object.keys(EXPECTED_CARD_PARTS).sort(), cardIds.slice().sort());
  for (const cardId of cardIds) {
    const card: DashboardCard = { iid: `single:${cardId}`, card: cardId, span: "half" };
    for (const scope of ["aggregate", "agent"] as const) {
      const expected = expectedParts(EXPECTED_CARD_PARTS[cardId][scope === "aggregate" ? 0 : 1]);
      assert.deepEqual(partsForCards([card], scope), expected, `single ${scope}/${cardId}`);
      assert.deepEqual(
        partsForCards([card, { ...card, iid: `single:${cardId}:dup` }], scope),
        expected,
        `duplicate ${scope}/${cardId}`,
      );
    }
  }

  for (const page of dashboard.pages) {
    for (const scope of ["aggregate", "agent"] as const) {
      const expected = pageExpectedParts(page, scope);
      assert.deepEqual(partsForCards(page.cards, scope), expected, `page ${scope}/${page.id}`);
      assert.deepEqual(partsForCards([...page.cards].reverse(), scope), expected, `page order ${scope}/${page.id}`);
    }
  }

  const basePage = dashboard.pages.find((page) => page.id === "overview");
  assert.ok(basePage);
  let config = defaultDashboard();
  config = addCard(config, "overview", "projectRank");
  const overview = config.pages.find((page) => page.id === "overview");
  assert.ok(overview);
  const addedProject = overview.cards.at(-1);
  assert.ok(addedProject);
  config = toggleCardHidden(config, "overview", addedProject.iid);
  const hiddenPage = config.pages.find((page) => page.id === "overview");
  assert.ok(hiddenPage);
  for (const scope of ["aggregate", "agent"] as const) {
    assert.deepEqual(partsForCards(hiddenPage.cards, scope), pageExpectedParts(basePage, scope), `hidden ${scope}`);
  }

  config = addCard(config, "overview", "projectRank");
  config = addCard(config, "overview", "projectRank");
  config = addCard(config, "overview", "agentModel");
  const customPage = config.pages.find((page) => page.id === "overview");
  assert.ok(customPage);
  const aggregateExpected = expectedParts([...pageExpectedParts(basePage, "aggregate"), "projects", "agents", "agentModels"]);
  assert.deepEqual(partsForCards(customPage.cards, "aggregate"), aggregateExpected, "custom aggregate parts");
  assert.deepEqual(
    partsForCards([...customPage.cards].reverse(), "aggregate"),
    aggregateExpected,
    "custom aggregate order stable",
  );
  const agentExpected = expectedParts([...pageExpectedParts(basePage, "agent"), "projects"]);
  assert.deepEqual(partsForCards(customPage.cards, "agent"), agentExpected, "custom agent parts");
}

function checkOnDemandCalls(state: ScanState): void {
  const summaryGuard = guardedState(state, ["sessions", "recent"]);
  const today = query(summaryGuard.state, { kind: "today" });
  const unpriced = query(summaryGuard.state, { kind: "unpriced" });
  assert.equal(today.kind, "today");
  assert.equal(unpriced.kind, "unpriced");
  const todayView = viewOf(summaryGuard.state, {
    kind: "view",
    range: "today",
    granularity: "day",
    parts: ["totals"],
  });
  assert.notEqual(todayView.todayTokens, undefined);
  assert.equal(summaryGuard.hits.has("sessions"), false);
  assert.equal(summaryGuard.hits.has("recent"), false);

  checkOnDemand(state, ["totals"], ["sessions", "recent"]);
  checkOnDemand(state, ["previousTotals", "agents", "previousAgents", "series", "models", "projects", "monthToDate", "firstDay"], [
    "sessions",
    "recent",
  ]);
  checkOnDemand(state, ["calendar"], ["recent"], ["sessions"]);
  checkOnDemand(state, ["activeDays"], ["recent"], ["sessions"]);
  checkOnDemand(state, ["sessionStats"], ["recent"], ["sessions"]);
  checkOnDemand(state, ["requestStats"], ["sessions"], ["recent"]);
  checkOnDemand(state, ["models"], ["sessions", "recent"]);
  checkOnDemand(state, ["totals"], ["sessions", "recent"], [], "codex");
  checkOnDemand(state, ["sessions", "sessionCount"], ["recent"], ["sessions"], "codex");
  checkOnDemand(state, ["requests"], ["sessions"], ["recent"], "codex");
  checkOnDemand(state, ["sessionStats"], ["recent"], ["sessions"], "codex");
  for (const agent of [undefined, "codex"] as const) {
    const guarded = guardedState(state, ["recent"], new Set(["s"]));
    const input: ViewInput = { kind: "view", range: "7d", granularity: "day", parts: ["sessionStarts"], ...(agent ? { agent } : {}) };
    const view = viewOf(guarded.state, input);
    assertExactParts(view, ["sessionStarts"]);
    assert.equal(guarded.hits.has("recent"), false);
    assert.equal(guarded.hits.has("sessions"), true);
    const expected = agent
      ? buildAgentReport(state, agent, "7d", undefined, ENABLED, null, "day", PRICES).sessionStats.startHours
      : buildReport(state, "7d", SCAN, HOSTS, undefined, ENABLED, null, "day", PRICES).sessionStats.startHours;
    assert.deepEqual(part(view, "sessionStarts"), expected);
  }
}

function main(): void {
  checkSchemas();
  const state = fixture();
  checkAggregateParity(state);
  checkTodayAndUnpriced(state);
  checkAgentParity(state);
  checkCustomAndRhythm(state);
  checkEmptyState();
  checkSeriesCoverage();
  checkPartsCoverage();
  checkOnDemandCalls(state);
  console.log("query checks passed");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
