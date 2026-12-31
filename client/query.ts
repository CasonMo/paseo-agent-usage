import type { QueryClient, QueryKey, QueryObserverOptions } from "@tanstack/react-query";
import type { UsageQueryInput, UsageQueryOutput, UsageViewResult } from "../shared/usage";

type UsageCall = (input: UsageQueryInput) => Promise<UsageQueryOutput>;
type ViewInput = Extract<UsageQueryInput, { kind: "view" }>;
type TodayResult = Extract<UsageQueryOutput, { kind: "today" }>;
type UnpricedResult = Extract<UsageQueryOutput, { kind: "unpriced" }>;

const usageKey = "agent-usage-query";
const sharedHosts = new WeakMap<QueryClient, Set<string>>();
const requestTimes = new WeakMap<QueryKey, { startedAt: number; generatedAt?: number }>();

function staleTime({ queryKey, state }: { queryKey: QueryKey; state: { dataUpdatedAt: number; data?: UsageQueryOutput } }) {
  const startedAt = requestTimes.get(queryKey)?.startedAt ?? state.dataUpdatedAt;
  const elapsed = Math.max(0, state.dataUpdatedAt - startedAt);
  return Math.max(0, (state.data?.freshForMs ?? 10_000) - elapsed);
}

function pollInterval(data?: { scanning: boolean }) {
  return data?.scanning ? 2_500 : 30_000;
}

function todayOwners(client: QueryClient) {
  const existing = sharedHosts.get(client);
  if (existing) return existing;
  const hosts = new Set<string>();
  sharedHosts.set(client, hosts);
  const cache = client.getQueryCache();
  cache.subscribe((event) => {
    const [scope, hostId, kind] = event.query.queryKey;
    if (scope !== usageKey || typeof hostId !== "string" || kind !== "today-view") return;
    if (event.type === "observerResultsUpdated" || event.type === "added") return;
    if (event.type === "updated" && !["fetch", "success", "error"].includes(event.action.type)) return;

    const sidebarKey = [usageKey, hostId, "today"];
    const sharing = !!cache.find({
      queryKey: [usageKey, hostId, "today-view"],
      exact: false,
      type: "active",
      predicate: (query) => query.state.fetchStatus === "fetching" ||
        (query.state.status === "success" && client.getQueryData<UsageViewResult>(query.queryKey)?.todayTokens !== undefined),
    });
    const changed = sharing !== hosts.has(hostId);
    const received = event.type === "updated" && event.action.type === "success";
    if (!changed && !received) return;
    const today = cache.find<TodayResult>({ queryKey: sidebarKey });
    const queryKey = today?.queryKey ?? sidebarKey;
    if (changed) {
      if (sharing) hosts.add(hostId);
      else hosts.delete(hostId);
      if (today?.getObserversCount()) {
        if (sharing) void client.cancelQueries({ queryKey });
        today.setState({});
        if (!sharing && today.isStaleByTime(pollInterval(today.state.data))) {
          void client.refetchQueries({ queryKey, type: "active" });
        }
      }
    }
    if (!sharing || !event.query.isActive()) return;
    const updatedAt = event.query.state.dataUpdatedAt;
    if (!received && (today?.state.dataUpdatedAt ?? -1) >= updatedAt) return;
    const view = client.getQueryData<UsageViewResult>(event.query.queryKey);
    if (view?.todayTokens !== undefined) {
      const startedAt = requestTimes.get(event.query.queryKey)?.startedAt ?? updatedAt;
      const current = requestTimes.get(queryKey);
      if (current && today?.state.data && (current.startedAt > startedAt || (current.generatedAt ?? 0) > view.generatedAt)) return;
      requestTimes.set(queryKey, { startedAt, generatedAt: view.generatedAt });
      client.setQueryData<TodayResult>(queryKey, {
        kind: "today", totalTokens: view.todayTokens, scanning: view.scanning,
        ...(view.freshForMs === undefined ? {} : { freshForMs: view.freshForMs }),
      }, { updatedAt });
    }
  });
  return hosts;
}

function normalizeViewRequest(input: ViewInput): ViewInput {
  const { granularity: inputGranularity, parts: inputParts, ...rest } = input;
  const parts = [...new Set(inputParts)].sort();
  const granularity = parts.includes("series") ? inputGranularity ?? "day" : undefined;
  return { ...rest, ...(granularity !== undefined ? { granularity } : {}), parts };
}

export function usageViewOptions(client: QueryClient, hostId: string, call: UsageCall, input: ViewInput, enabled = true): QueryObserverOptions<UsageViewResult> {
  const request = normalizeViewRequest(input);
  const today = request.range === "today" && request.agent === undefined && request.origin === undefined &&
    (request.granularity === undefined || request.granularity === "day");
  if (today) todayOwners(client);
  return {
    queryKey: [usageKey, hostId, today ? "today-view" : "view", request],
    queryFn: async ({ queryKey }) => {
      requestTimes.set(queryKey, { startedAt: Date.now() });
      const result = await call(request);
      if (result.kind !== "view") throw new Error("Expected usage view");
      return result;
    },
    enabled,
    staleTime,
    refetchInterval: (query) => pollInterval(query.state.data),
  };
}

export function usageTodayOptions(client: QueryClient, hostId: string, call: UsageCall): QueryObserverOptions<TodayResult> {
  const owners = todayOwners(client);
  return {
    queryKey: [usageKey, hostId, "today"],
    enabled: () => !owners.has(hostId),
    queryFn: async ({ signal, queryKey }) => {
      await Promise.resolve();
      if (signal.aborted) throw new Error("Usage query cancelled");
      requestTimes.set(queryKey, { startedAt: Date.now() });
      const result = await call({ kind: "today" });
      if (result.kind !== "today") throw new Error("Expected usage today");
      return result;
    },
    staleTime,
    refetchInterval: ({ state }) => {
      const interval = pollInterval(state.data);
      if (!state.data || state.status === "error" || state.fetchStatus !== "idle") return interval;
      const remaining = interval - (Date.now() - state.dataUpdatedAt);
      return remaining > 0 ? remaining : interval;
    },
  };
}

export function usageUnpricedOptions(client: QueryClient, hostId: string, call: UsageCall): QueryObserverOptions<UnpricedResult> {
  return {
    queryKey: [usageKey, hostId, "unpriced"],
    queryFn: async ({ queryKey }) => {
      requestTimes.set(queryKey, { startedAt: Date.now() });
      const result = await call({ kind: "unpriced" });
      if (result.kind !== "unpriced") throw new Error("Expected unpriced models");
      return result;
    },
    staleTime,
    refetchInterval: 30_000,
  };
}

export async function invalidateUsage(client: QueryClient, hostId: string) {
  const queryKey = [usageKey, hostId];
  await client.cancelQueries({ queryKey });
  await client.invalidateQueries({ queryKey });
}
