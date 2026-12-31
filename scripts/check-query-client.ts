import assert from "node:assert/strict";
import { mock } from "node:test";
import { setImmediate } from "node:timers/promises";
import { QueryClient, QueryObserver, environmentManager, focusManager } from "@tanstack/react-query";
import { usageTodayOptions, usageUnpricedOptions, usageViewOptions } from "../client/query";
import type { UsageGranularity, UsagePart, UsageQueryInput, UsageQueryOutput, UsageViewResult } from "../shared/usage";

const host = "test-host";
const input = { kind: "view", range: "today", parts: [] } satisfies UsageQueryInput;
type ViewInput = Extract<UsageQueryInput, { kind: "view" }>;

function view(todayTokens: number): UsageViewResult {
  return {
    kind: "view", generatedAt: Date.now(), scanning: false, scanDone: 0, scanTotal: 0, scanError: null,
    firstDay: null, availableAgents: [], origins: [], data: {}, todayTokens,
  };
}

function respondsLikeServer(result: UsageViewResult, request: UsageQueryInput): UsageViewResult {
  const shareable =
    request.kind === "view" && request.range === "today" && request.agent === undefined && request.origin === undefined &&
    (request.granularity ?? "day") === "day";
  if (!shareable) delete result.todayTokens;
  if (request.kind === "view" && request.agent !== undefined) result.agent = request.agent;
  return result;
}

async function checkHotSwitch(client: QueryClient) {
  let calls = 0;
  const call = async (request: UsageQueryInput) => {
    const result = view(++calls);
    if (request.kind === "view" && request.range !== "today") delete result.todayTokens;
    return result;
  };
  const options = usageViewOptions(client, host, call, input);
  const page = new QueryObserver(client, options);
  const stop = page.subscribe(() => {});
  await setImmediate();
  page.setOptions(usageViewOptions(client, host, call, { ...input, range: "7d" }));
  await setImmediate();
  assert.equal(calls, 2);
  mock.timers.tick(2_000);
  page.setOptions(options);
  await setImmediate();
  assert.equal(calls, 2, "12:14:59 to 12:15:01 stays fresh without a host deadline");
  stop();
}

async function checkRollover(client: QueryClient) {
  const calls: string[] = [];
  const freshForMs = 2_000;
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  const call = async (request: UsageQueryInput): Promise<UsageQueryOutput> => {
    calls.push(request.kind);
    const count = calls.length;
    await delayed;
    if (request.kind === "unpriced") return { kind: "unpriced", unpricedModels: [], freshForMs };
    if (request.kind === "today") return { kind: "today", totalTokens: count, scanning: false, freshForMs };
    return { ...view(count), freshForMs };
  };
  const sidebar = new QueryObserver(client, usageTodayOptions(client, host, call));
  const page = new QueryObserver(client, usageViewOptions(client, host, call, input));
  const prices = new QueryObserver(client, usageUnpricedOptions(client, host, call));
  const standalone = new QueryObserver(client, usageTodayOptions(client, "other-host", call));
  const observers = [sidebar, page, prices, standalone];
  const mount = () => observers.map((observer) => observer.subscribe(() => {}));
  const cold = mount();
  await setImmediate();
  mock.timers.tick(500);
  release();
  await setImmediate();
  assert.deepEqual(calls, ["view", "unpriced", "today"]);
  assert.equal(sidebar.getCurrentResult().data?.freshForMs, freshForMs);
  cold.forEach((stop) => stop());
  mock.timers.tick(1_000);
  const [stopSidebar, stopPage, ...stopOthers] = mount();
  await setImmediate();
  assert.equal(calls.length, 3);
  mock.timers.tick(501);
  assert.equal(calls.length, 3, "no extra polling at the host deadline");
  for (const observer of [page, prices, standalone]) assert.equal(observer.getCurrentResult().isStale, true);
  stopPage();
  assert.equal(sidebar.getCurrentResult().isStale, true, "sidebar inherits request time and deadline");
  stopSidebar();
  stopOthers.forEach((stop) => stop());
  const nextDay = mount();
  await setImmediate();
  assert.deepEqual(calls.slice(3), ["view", "unpriced", "today"]);
  assert.equal(sidebar.getCurrentResult().data?.totalTokens, 4);
  nextDay.forEach((stop) => stop());
}

async function checkLateReply(client: QueryClient) {
  let release!: () => void;
  const delayed = new Promise<void>((resolve) => { release = resolve; });
  let calls = 0;
  const call = async (request: UsageQueryInput) => {
    const result = view(++calls);
    if (request.kind === "view" && request.parts.includes("firstDay")) result.data.firstDay = null;
    if (calls === 1) {
      result.freshForMs = 2_000;
      await delayed;
    }
    return result;
  };
  const first = new QueryObserver(client, usageViewOptions(client, host, call, input));
  const sidebar = new QueryObserver(client, usageTodayOptions(client, host, call));
  const second = new QueryObserver(client, usageViewOptions(client, host, call, { ...input, parts: ["firstDay"] }));
  const stopFirst = first.subscribe(() => {});
  const stopSidebar = sidebar.subscribe(() => {});
  mock.timers.tick(2_100);
  const stopSecond = second.subscribe(() => {});
  await setImmediate();
  assert.equal(sidebar.getCurrentResult().data?.totalTokens, 2);
  release();
  await setImmediate();
  assert.equal(sidebar.getCurrentResult().data?.totalTokens, 2, "late reply must not replace newer total");
  assert.equal(first.getCurrentResult().isStale, true, "request outlasted the host deadline");
  assert.equal(calls, 2);
  stopFirst();
  stopSecond();
  stopSidebar();
}

async function checkGranularityNormalization(client: QueryClient) {
  const requests: UsageQueryInput[] = [];
  const call = async (request: UsageQueryInput): Promise<UsageQueryOutput> => {
    requests.push(request);
    return respondsLikeServer(view(requests.length), request);
  };
  const cases: Array<{ name: string; input: ViewInput; seriesParts: UsagePart[] }> = [
    {
      name: "aggregate",
      input: { kind: "view", range: "7d", granularity: "day", parts: ["sessionStats", "requestStats"] },
      seriesParts: ["sessionStats", "series"],
    },
    {
      name: "agent",
      input: { kind: "view", range: "7d", granularity: "day", agent: "claude", parts: ["sessionStats", "sessions", "sessionCount"] },
      seriesParts: ["sessionStats", "series"],
    },
  ];
  for (const item of cases) {
    const start = requests.length;
    const observer = new QueryObserver(client, usageViewOptions(client, host, call, item.input));
    const stop = observer.subscribe(() => {});
    await setImmediate();
    assert.equal(requests.length, start + 1, `${item.name}: cold request`);
    const cold = requests[start]!;
    assert.equal(cold.kind === "view" && "granularity" in cold, false, `${item.name}: non-series RPC omits granularity`);
    const baseKey = usageViewOptions(client, host, call, item.input).queryKey;
    for (const granularity of ["hour", "week", "day"] as const) {
      const options = usageViewOptions(client, host, call, { ...item.input, granularity });
      assert.deepEqual(options.queryKey, baseKey, `${item.name}: ${granularity} shares the non-series key`);
      observer.setOptions(options);
      await setImmediate();
      assert.equal(requests.length, start + 1, `${item.name}: ${granularity} switch issues no request`);
    }
    let expected = start + 1;
    for (const granularity of ["hour", "week"] as const) {
      observer.setOptions(usageViewOptions(client, host, call, { ...item.input, parts: item.seriesParts, granularity }));
      await setImmediate();
      expected += 1;
      assert.equal(requests.length, expected, `${item.name}: series ${granularity} fetches`);
      const latest = requests[expected - 1]!;
      assert.equal(latest.kind === "view" ? latest.granularity : undefined, granularity);
      assert.equal(latest.kind === "view" ? latest.agent : undefined, item.input.agent);
    }
    observer.setOptions(usageViewOptions(client, host, call, { ...item.input, granularity: "week" }));
    await setImmediate();
    assert.equal(requests.length, expected, `${item.name}: returning to non-series reuses the cached key`);
    stop();
  }
}

async function checkTodaySharing(client: QueryClient) {
  const createClient = (): QueryClient => new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const makeCall = (requests: UsageQueryInput[], counter: { value: number }) =>
    async (request: UsageQueryInput): Promise<UsageQueryOutput> => {
      requests.push(request);
      counter.value += 1;
      if (request.kind === "today") return { kind: "today", totalTokens: counter.value, scanning: false };
      if (request.kind === "unpriced") return { kind: "unpriced", unpricedModels: [] };
      return respondsLikeServer(view(counter.value), request);
    };
  const cases: Array<{
    name: string;
    page: ViewInput;
    first: number;
    afterTick: number;
    granularity?: UsageGranularity;
    shared: boolean;
  }> = [
    { name: "no-series today", page: { kind: "view", range: "today", granularity: "week", parts: ["totals", "activeDays"] }, first: 1, afterTick: 2, shared: true },
    { name: "series today/day", page: { kind: "view", range: "today", granularity: "day", parts: ["totals", "series"] }, first: 1, afterTick: 2, granularity: "day", shared: true },
    { name: "series today/week", page: { kind: "view", range: "today", granularity: "week", parts: ["totals", "series"] }, first: 2, afterTick: 4, granularity: "week", shared: false },
    { name: "agent-limited today", page: { kind: "view", range: "today", granularity: "week", agent: "claude", parts: ["totals"] }, first: 2, afterTick: 4, shared: false },
    { name: "origin-limited today", page: { kind: "view", range: "today", granularity: "week", origin: "lab-1", parts: ["totals"] }, first: 2, afterTick: 4, shared: false },
  ];
  for (const [caseIndex, testCase] of cases.entries()) {
    for (const pageFirst of [false, true]) {
      const activeClient = caseIndex === 0 && !pageFirst ? client : createClient();
      const requests: UsageQueryInput[] = [];
      const counter = { value: 0 };
      const call = makeCall(requests, counter);
      const sidebar = new QueryObserver(activeClient, usageTodayOptions(activeClient, host, call));
      const page = new QueryObserver(activeClient, usageViewOptions(activeClient, host, call, testCase.page));
      const stops = pageFirst
        ? [page.subscribe(() => {}), sidebar.subscribe(() => {})]
        : [sidebar.subscribe(() => {}), page.subscribe(() => {})];
      await setImmediate();
      const label = `${testCase.name} (pageFirst=${pageFirst})`;
      assert.equal(requests.length, testCase.first, `${label}: first batch`);
      const viewRequest = requests.find((request) => request.kind === "view");
      assert.equal(viewRequest?.kind === "view" && "granularity" in viewRequest, testCase.granularity !== undefined, `${label}: granularity presence`);
      assert.equal(viewRequest?.kind === "view" ? viewRequest.granularity : undefined, testCase.granularity, `${label}: granularity value`);
      if (testCase.shared) {
        assert.equal(requests.every((request) => request.kind === "view"), true, `${label}: sidebar uses view todayTokens`);
        assert.equal(sidebar.getCurrentResult().data?.totalTokens, 1, `${label}: sidebar seeded from view`);
      } else {
        assert.equal(requests.filter((request) => request.kind === "today").length, 1, `${label}: sidebar keeps its own today RPC`);
        assert.equal(page.getCurrentResult().data?.todayTokens, undefined, `${label}: no incorrect sharing`);
      }
      mock.timers.tick(30_000);
      await setImmediate();
      assert.equal(requests.length, testCase.afterTick, `${label}: polling round`);
      if (testCase.shared) {
        assert.equal(requests.every((request) => request.kind === "view"), true, `${label}: shared polling stays view-only`);
        assert.equal(sidebar.getCurrentResult().data?.totalTokens, 2, `${label}: sidebar refreshed from shared view`);
      } else {
        assert.equal(page.getCurrentResult().data?.todayTokens, undefined, `${label}: still independent after poll`);
      }
      stops.forEach((stop) => stop());
      activeClient.clear();
    }
  }
}

async function main() {
  environmentManager.setIsServer(() => false);
  focusManager.setFocused(true);
  for (const [now, check] of [
    [Date.UTC(2026, 1, 1, 12, 14, 59), checkHotSwitch],
    [Date.UTC(2026, 1, 1, 18, 14, 58), checkRollover],
    [Date.UTC(2026, 1, 1, 23, 59, 58), checkLateReply],
    [Date.UTC(2026, 1, 1, 12, 30, 0), checkGranularityNormalization],
    [Date.UTC(2026, 1, 1, 13, 0, 0), checkTodaySharing],
  ] as const) {
    mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    try {
      await check(client);
    } finally {
      client.clear();
      mock.timers.reset();
    }
  }
  console.log("client query checks passed");
}

void main();
