import assert from "node:assert/strict";
import { seriesCoverage } from "../client/dashboard-data";
import {
  canKeepPreviousModel,
  canReuseCard,
  defaultDashboard,
  loadFailureMode,
  partsForCards,
  planCardReuse,
  resolveDashboardPage,
  visiblePageCards,
  visiblePages,
  type DashboardViewSnapshot,
} from "../client/dashboard-model";
import { originStatus, originStatusText, originSync, scanStatus, todaySummary } from "../client/views/status";
import type { DashboardCard, UsageQueryInput, UsageSeriesPoint, UsageViewData } from "../shared/usage";

type ViewInput = Extract<UsageQueryInput, { kind: "view" }>;

const config = defaultDashboard();
const agentPages = visiblePages(config)
  .filter((page) => page.builtin)
  .map((page) => ({ page, cards: visiblePageCards(page, "agent") }))
  .filter((item) => item.cards.length > 0);

for (const id of ["overview", "composition", "rhythm", "sessions"]) {
  assert.equal(resolveDashboardPage(agentPages, id)?.page.id, id, `agent page ${id} stays selectable`);
}
assert.equal(resolveDashboardPage(agentPages, null)?.page.id, agentPages[0]?.page.id);
assert.equal(resolveDashboardPage(agentPages, "custom-1")?.page.id, agentPages[0]?.page.id);

assert.deepEqual(partsForCards([{ iid: "x", card: "sessionTable", span: "half", hidden: true }], "agent"), []);
assert.deepEqual(partsForCards([{ iid: "t", card: "sessionTable", span: "full" }], "agent"), ["sessions", "sessionCount"]);
assert.deepEqual(partsForCards([{ iid: "t", card: "sessionTable", span: "full" }], "aggregate"), ["sessionStats"]);
assert.deepEqual(partsForCards([{ iid: "agg", card: "agentModel", span: "full" }], "agent"), []);

const scopeKey = JSON.stringify(["7d", null, null, null, null]);
function snapshot(data: UsageViewData, granularity: DashboardViewSnapshot["granularity"], overrides: Partial<DashboardViewSnapshot> = {}): DashboardViewSnapshot {
  return {
    result: { kind: "view", generatedAt: 0, scanning: false, scanDone: 0, scanTotal: 0, scanError: null, firstDay: null, availableAgents: [], origins: [], data },
    pageId: "rhythm",
    scope: "aggregate",
    agent: null,
    origin: null,
    scopeKey,
    granularity,
    ...overrides,
  };
}

const rhythmData: UsageViewData = { hourOfDay: { tokens: [], requests: [] }, sessionStarts: Array(24).fill(0) };
const previous = snapshot(rhythmData, "day");
assert.equal(canReuseCard("hourly", "aggregate", { pageId: "rhythm", scopeKey, granularity: "week" }, previous), true);
assert.equal(canReuseCard("hourly", "aggregate", { pageId: "rhythm", scopeKey: JSON.stringify(["30d", null, null, null, null]), granularity: "day" }, previous), false);
assert.equal(canReuseCard("hourly", "aggregate", { pageId: "overview", scopeKey, granularity: "day" }, previous), false);
assert.equal(canReuseCard("hourly", "agent", { pageId: "rhythm", scopeKey, granularity: "day" }, previous), false);
assert.equal(canReuseCard("hourly", "aggregate", { pageId: "rhythm", scopeKey, granularity: "day" }, null), false);

assert.equal(canKeepPreviousModel(previous, { pageId: "rhythm", scope: "aggregate", agent: null, origin: null }), true);
assert.equal(canKeepPreviousModel(previous, { pageId: "rhythm", scope: "agent", agent: "claude", origin: null }), false);
assert.equal(canKeepPreviousModel(snapshot(rhythmData, "day", { agent: "claude" }), { pageId: "rhythm", scope: "agent", agent: "codex", origin: null }), false);
assert.equal(canKeepPreviousModel(snapshot(rhythmData, "day", { origin: "lab-1" }), { pageId: "rhythm", scope: "aggregate", agent: null, origin: "local" }), false);
assert.equal(canKeepPreviousModel(previous, { pageId: "overview", scope: "aggregate", agent: null, origin: null }), false);
assert.equal(canKeepPreviousModel(null, { pageId: "rhythm", scope: "aggregate", agent: null, origin: null }), false);

assert.equal(
  canReuseCard(
    "coverage",
    "aggregate",
    { pageId: "overview", scopeKey, granularity: "day" },
    snapshot({ activeDays: { active: 1, days: 365 }, firstDay: null }, "day", { pageId: "overview" }),
  ),
  true,
  "explicit null firstDay is valid data",
);

function point(key: string): UsageSeriesPoint {
  return {
    key,
    label: key,
    full: key,
    totalTokens: 1,
    requests: 1,
    input: 1,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
    credits: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
    byAgent: {},
    byAgentRequests: {},
    byAgentCostUsd: {},
  };
}

const longSeries = [point("2024-01-01"), point("2025-02-03")];
const total = {
  requests: 1,
  input: 1,
  output: 1,
  cacheRead: 1,
  cacheWrite: 1,
  reasoning: 0,
  reportedCostUsd: 0,
  estimatedCostUsd: 0,
  costUsd: 0,
  cacheSavingsUsd: 0,
  unpricedTokens: 0,
  unpricedModels: [],
  credits: 0,
};
const overviewPage = defaultDashboard().pages.find((page) => page.id === "overview");
assert.ok(overviewPage);
const overviewWithHiddenShare = {
  ...overviewPage,
  cards: overviewPage.cards.map((instance) => (instance.card === "agentShare" ? { ...instance, hidden: true } : instance)),
};
const overviewVisible = visiblePageCards(overviewWithHiddenShare, "aggregate");
const overviewData: UsageViewData = { totals: total, previousTotals: total, activeDays: { active: 1, days: 365 }, series: longSeries, firstDay: null };
const overviewPrevious = snapshot(overviewData, "day", { pageId: "overview" });
const overviewCurrent = { pageId: "overview", scopeKey, granularity: "day" as const };

const reuseAll = planCardReuse(overviewVisible, "aggregate", overviewCurrent, overviewPrevious);
assert.equal(reuseAll.allReusable, true, "hidden agentShare leaves all remaining overview cards reusable");
assert.equal(
  loadFailureMode({ hasCurrentData: false, hasQueryData: false, reusePlan: reuseAll, isError: true, spanInvalid: false }),
  "banner",
  "all-reusable failure keeps cards and shows lightweight retry",
);
assert.equal(
  loadFailureMode({ hasCurrentData: false, hasQueryData: false, reusePlan: reuseAll, isError: false, spanInvalid: false }),
  "none",
  "successful retry clears the failure mode",
);

const missingCard: DashboardCard = { iid: "projects", card: "projectRank", span: "half" };
const reuseSome = planCardReuse([...overviewVisible, missingCard], "aggregate", overviewCurrent, overviewPrevious);
assert.equal(reuseSome.allReusable, false);
assert.equal(reuseSome.reusable.size, overviewVisible.length, "only the missing-part card is not reusable");
assert.equal(
  loadFailureMode({ hasCurrentData: false, hasQueryData: false, reusePlan: reuseSome, isError: true, spanInvalid: false }),
  "card",
  "partial reuse reports failure only on the missing card",
);
const rejectedScope = planCardReuse(overviewVisible, "aggregate", { ...overviewCurrent, scopeKey: JSON.stringify(["30d", null, null, null, null]) }, overviewPrevious);
assert.equal(rejectedScope.reusable.size, 0);
assert.equal(
  loadFailureMode({ hasCurrentData: false, hasQueryData: false, reusePlan: rejectedScope, isError: true, spanInvalid: false }),
  "blocked",
  "first load without reusable cards still blocks",
);
assert.equal(
  loadFailureMode({ hasCurrentData: true, hasQueryData: true, reusePlan: null, isError: true, spanInvalid: false }),
  "banner",
  "same-key data keeps cards and shows a lightweight retry",
);
assert.equal(
  loadFailureMode({ hasCurrentData: false, hasQueryData: false, reusePlan: reuseAll, isError: true, spanInvalid: true }),
  "none",
  "invalid custom span suppresses load errors",
);

const longInput: ViewInput = { kind: "view", range: "custom", from: "2024-01-01", to: "2025-12-31", granularity: "day", parts: ["series"] };
const longScopeKey = JSON.stringify(["custom", null, null, "2024-01-01", "2025-12-31"]);
const longPrevious = snapshot({ series: longSeries }, "day", { pageId: "overview", scopeKey: longScopeKey });
const longPlan = planCardReuse(
  [{ iid: "trend", card: "trend", span: "full" }],
  "aggregate",
  { pageId: "overview", scopeKey: longScopeKey, granularity: "day" },
  longPrevious,
);
assert.equal(longPlan.allReusable, true);
assert.deepEqual(
  seriesCoverage(longInput, longPlan.series),
  { from: "2024-01-01", to: "2025-02-03" },
  "half-selected custom range keeps coverage for the applied 400-day window",
);
const noTrendPlan = planCardReuse(
  [{ iid: "hosts", card: "hostCompare", span: "half" }],
  "aggregate",
  { pageId: "overview", scopeKey: longScopeKey, granularity: "day" },
  longPrevious,
);
assert.equal(
  seriesCoverage(longInput, noTrendPlan.series),
  null,
  "no visible trend card does not report coverage",
);
const newInput: ViewInput = { ...longInput, from: "2023-01-01", to: "2024-12-31" };
const newPlan = planCardReuse(
  [{ iid: "trend", card: "trend", span: "full" }],
  "aggregate",
  { pageId: "overview", scopeKey: JSON.stringify(["custom", null, null, "2023-01-01", "2024-12-31"]), granularity: "day" },
  longPrevious,
);
assert.equal(seriesCoverage(newInput, newPlan.series), null, "new condition does not show stale coverage");
assert.equal(
  seriesCoverage({ ...longInput, from: "2024-01-01", to: "2025-02-03" }, longPlan.series),
  null,
  "short range without truncation shows no coverage",
);
const weekPlan = planCardReuse(
  [{ iid: "trend", card: "trend", span: "full" }],
  "aggregate",
  { pageId: "overview", scopeKey: longScopeKey, granularity: "week" },
  longPrevious,
);
assert.equal(weekPlan.series, undefined, "changed granularity rejects previous series");

const pulledAt = new Date(2025, 0, 8, 10, 42).getTime();
assert.equal(originStatusText((key) => key, "error", pulledAt), "origin.error");
assert.equal(originStatusText((key) => key, "ok", null), "origin.ok");
assert.equal(originStatusText((key, params) => `${key}:${params?.time}`, "ok", pulledAt), "origin.synced:10:42");
assert.equal(originStatusText((key) => key, undefined, pulledAt), "—");
for (const [locale, sentinel, failed, ok, never, local, scanFailed, noScanErrorReported] of [
  ["zh", "合成异常 /synthetic/trace-zh ID-ZH-42", "失败", "正常", "未拉取", "本机数据", "扫描有错误", "未报告扫描错误"],
  ["en", "Synthetic failure /synthetic/trace-en ID-EN-42", "Error", "OK", "Never", "Local data", "Scan error", "No scan error reported"],
] as const) {
  const remote = { id: "synthetic-remote", status: "error", lastPullAt: null, lastError: sentinel } as const;
  const clean = { ...remote, status: "ok", lastError: null } as const;
  assert.equal(originSync(locale, remote), failed);
  assert.equal(originSync(locale, clean), ok);
  assert.equal(originSync(locale, { ...remote, status: "never" }), never);
  assert.equal(originSync(locale, { ...clean, id: "local" }), `${ok} · ${local}`);
  const timed = originSync(locale, { ...remote, lastPullAt: pulledAt });
  const withoutDetail = { ...remote, lastPullAt: pulledAt, lastError: null };
  assert.equal(timed, originSync(locale, withoutDetail));
  assert.ok(timed.startsWith(`${failed} · `));
  assert.match(timed, /10:42/);
  assert.doesNotMatch(timed, /合成异常|Synthetic failure|synthetic\/trace|ID-(ZH|EN)-42/);
  assert.equal(originStatus(locale, sentinel), "—");
  assert.equal(originStatusText((key) => key, sentinel, pulledAt), "—");
  assert.equal(scanStatus(locale, { scanError: sentinel }), scanFailed);
  assert.equal(scanStatus(locale, { scanError: null }), noScanErrorReported);
  assert.equal(scanStatus(locale, {}), "—");
}

const zeroToday = { totalTokens: 0, scanning: false };
const positiveToday = { totalTokens: 2_500, scanning: false };
const scanningToday = { ...positiveToday, scanning: true };
const previousToday = { totalTokens: 4_200, scanning: false };
const formatTodayFixture = (tokens: number) => tokens === 2_500 ? "2.5k" : String(tokens);
for (const [locale, title, noData, unavailable, scanning] of [
  ["zh", "今日 Token", "暂无数据", "读取失败", "扫描中"],
  ["en", "Today's tokens", "No data", "Unavailable", "Scanning"],
] as const) {
  for (const [data, isPlaceholderData] of [
    [undefined, false],
    [zeroToday, false],
    [previousToday, false],
    [{ ...previousToday, scanning: true }, false],
    [{ ...previousToday, scanning: true }, true],
  ] as const) {
    assert.deepEqual(
      todaySummary(locale, { data, isError: true, isPlaceholderData }, () => assert.fail("failed today data must not be formatted")),
      { text: unavailable, accessibilityLabel: `${title}: ${unavailable}` },
    );
  }
  for (const [data, isPlaceholderData, text, spoken] of [
    [zeroToday, false, "0", "0"],
    [positiveToday, false, "2.5k", "2500"],
    [scanningToday, false, `2.5k · ${scanning}`, `2500 · ${scanning}`],
    [scanningToday, true, "—", noData],
    [undefined, false, "—", noData],
  ] as const) {
    assert.deepEqual(todaySummary(locale, { data, isError: false, isPlaceholderData }, formatTodayFixture), {
      text,
      accessibilityLabel: `${title}: ${spoken}`,
    });
  }
}

console.log("dashboard state checks passed");
