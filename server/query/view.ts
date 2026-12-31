import { resolveModelRate, type CustomModelPrice } from "../../shared/pricing";
import type { UsagePart, UsageQueryInput, UsageViewData } from "../../shared/usage";
import type { ScanState } from "../scan/state";
import { createActivity } from "./activity";
import {
  addAggregate, addCounts, addMonthToDate, addTokens, agentOptions, agentRows, countsOf,
  group, modelRows, monthTotals, projectRows, roundedTokens, totalsOf, zero, zeroCounts, zeroTokens,
  type Aggregate, type Counts, type ModelAggregate,
} from "./aggregates";
import { collectRequests, collectSessions, type Source } from "./details";
import { createPairs, createTimeMatrices } from "./matrices";
import { hasUnbilledTokens, priceBucket } from "./pricing";
import { createSeries } from "./series";
import { dateKeyOf, hourBounds, previousWindow, rangeWindow } from "./window";

export interface HostView {
  name: string;
  target: string;
  status: "ok" | "pulling" | "error" | "never";
  lastPullAt: number | null;
  lastError: string | null;
}

type ViewInput = Omit<Extract<UsageQueryInput, { kind: "view" }>, "kind" | "agent" | "parts"> & {
  agent?: string;
  parts: readonly UsagePart[];
};

function sourcesOf(state: ScanState): Source[] {
  return [{ id: "local", state }, ...Object.entries(state.hosts).map(([id, host]) => ({ id, state: host }))];
}

export function buildSummary(
  state: ScanState,
  kind: "today" | "unpriced",
  scanning: boolean,
  enabled?: ReadonlySet<string>,
  customPrices?: readonly CustomModelPrice[],
) {
  const { startKey, endKey } = hourBounds(rangeWindow(kind === "today" ? "today" : "30d", new Date()));
  const tokens = zeroTokens();
  const candidates = new Set<string>();
  for (const source of sourcesOf(state)) {
    const buckets = source.state.buckets ?? {};
    for (const key of Object.keys(buckets)) {
      const bucketKey = key.slice(0, 13);
      if (bucketKey < startKey || bucketKey > endKey) continue;
      const [, harness = "", model = ""] = key.split("\u0001", 3);
      if (enabled && !enabled.has(harness)) continue;
      if (kind === "today") addTokens(tokens, buckets[key]);
      else if (!candidates.has(model) && hasUnbilledTokens(buckets[key])) candidates.add(model);
    }
  }
  if (kind === "today") return { kind, totalTokens: roundedTokens(tokens), scanning };
  const unpriced = new Set<string>();
  for (const model of candidates) {
    if (!resolveModelRate(model, customPrices)) unpriced.add(model || "unknown");
  }
  return { kind, unpricedModels: [...unpriced].sort() };
}

function originRows(hosts: HostView[], origins: Map<string, Counts>) {
  const originNumbers = (id: string) => countsOf(origins.get(id) ?? zeroCounts());
  return [
    { id: "local", label: "本机", status: "ok" as const, lastPullAt: null, lastError: null, ...originNumbers("local") },
    ...hosts.map((view) => ({
      id: view.name,
      label: view.name,
      status: view.status,
      lastPullAt: view.lastPullAt,
      lastError: view.lastError,
      ...originNumbers(view.name),
    })),
  ];
}

export function buildView(
  state: ScanState,
  input: ViewInput,
  hosts: HostView[] | undefined,
  enabled?: ReadonlySet<string>,
  customPrices?: readonly CustomModelPrice[],
) {
  const { range, origin, agent, granularity = "day" } = input;
  const single = agent !== undefined;
  const parts = new Set(input.parts);
  const needAgentFirstDay = single && parts.has("firstDay");
  const data: UsageViewData = {};
  const now = new Date();
  const win = rangeWindow(range, now, input);
  const { startKey, endKey } = hourBounds(win);
  const previous = parts.has("previousTotals") || parts.has("previousAgents") ? hourBounds(previousWindow(range, win)) : undefined;
  const monthKey = parts.has("monthToDate") ? dateKeyOf(now).slice(0, 7) : undefined;
  const month = monthKey ? { costUsd: 0, reportedCostUsd: 0, estimatedCostUsd: 0, cacheSavingsUsd: 0, tokens: 0, requests: 0 } : undefined;
  const totals = parts.has("totals") ? zero() : undefined;
  const previousTotals = parts.has("previousTotals") ? zero() : undefined;
  const agents = parts.has("agents") ? new Map<string, Aggregate>() : undefined;
  const previousAgents = parts.has("previousAgents") ? new Map<string, Aggregate>() : undefined;
  const models = parts.has("models") ? new Map<string, ModelAggregate>() : undefined;
  const projects = parts.has("projects") ? new Map<string, Counts>() : undefined;
  const series = parts.has("series") ? createSeries(win, granularity, agent) : undefined;
  const priceCurrent = totals || agents || models || series;
  const activity = createActivity(now, parts);
  const addTime = createTimeMatrices(parts, data);
  const pairs = createPairs(parts);
  const today = !single && origin === undefined && range === "today" && granularity === "day" ? totals ?? zeroTokens() : undefined;
  const origins = new Map<string, Counts>();
  const available = new Set<string>();
  const sources = sourcesOf(state);
  const disabled = single && enabled && !enabled.has(agent);
  let firstDay: string | null = null;
  let agentFirstDay: string | null = null;

  for (const source of sources) {
    const selected = origin === undefined || origin === source.id;
    const buckets = source.state.buckets ?? {};
    const originCounts = hosts ? group(origins, source.id, zeroCounts) : undefined;
    for (const key of Object.keys(buckets)) {
      const [bucketKey = "", harness = "", model = "", project = ""] = key.split("\u0001");
      if (enabled && !enabled.has(harness)) continue;
      const date = bucketKey.slice(0, 10);
      if (!firstDay || date < firstDay) firstDay = date;
      const current = bucketKey >= startKey && bucketKey <= endKey;
      const matchesAgent = !single || harness === agent;
      const scoped = selected && matchesAgent;
      if (needAgentFirstDay && scoped && (!agentFirstDay || date < agentFirstDay)) agentFirstDay = date;
      const inPrevious = scoped && previous && bucketKey >= previous.startKey && bucketKey <= previous.endKey;
      const inMonth = scoped && monthKey !== undefined && bucketKey.startsWith(monthKey);
      const includeActivity = activity && matchesAgent && (!origin || selected) && activity.includes(date);
      if (!current && !inPrevious && !inMonth && !includeActivity) continue;
      const bucket = buckets[key];
      if (current && originCounts) {
        addCounts(originCounts, bucket);
        if (selected) available.add(harness);
      }
      if (includeActivity) activity.addBucket(date, bucket);
      if (current && (!origin || selected)) pairs?.add(bucketKey, harness, model, project, bucket);
      if (!scoped) continue;
      if (current) {
        if (today && !totals) addTokens(today, bucket);
        if (projects) addCounts(group(projects, project, zeroCounts), bucket);
        addTime?.(bucketKey, bucket);
      }
      if (!(current && priceCurrent) && !inPrevious && !inMonth) continue;
      const priced = priceBucket(model, bucket, customPrices);
      if (month && inMonth) addMonthToDate(month, bucket, priced);
      if (inPrevious) {
        if (previousTotals) addAggregate(previousTotals, bucket, model, priced);
        if (previousAgents) addAggregate(group(previousAgents, harness, zero), bucket, model, priced);
      }
      if (!current) continue;
      if (totals) addAggregate(totals, bucket, model, priced);
      if (agents) addAggregate(group(agents, harness, zero), bucket, model, priced);
      if (models) {
        const row = group(models, harness + "\u0001" + model, () => ({ ...zero(), agent: harness, model }));
        addAggregate(row, bucket, model, priced);
      }
      series?.add(bucketKey, harness, bucket, priced);
    }
  }

  const scope = {
    sources: disabled ? [] : sources, origin, agent, enabled, customPrices, parts,
    startMs: win.start.getTime(), endMs: win.end.getTime(), startKey, endKey,
  };
  collectSessions(scope, data, activity?.addSession);
  collectRequests(scope, data);
  activity?.finish(data);
  pairs?.finish(data);
  if (totals) data.totals = totalsOf(totals);
  if (previousTotals) data.previousTotals = totalsOf(previousTotals);
  if (agents) data.agents = agentRows(agents);
  if (previousAgents) data.previousAgents = agentRows(previousAgents);
  if (series) data.series = series.finish();
  if (models) data.models = modelRows(models, single);
  if (projects) data.projects = projectRows(projects, single);
  if (month) data.monthToDate = monthTotals(month);
  if (parts.has("firstDay")) data.firstDay = single ? agentFirstDay : firstDay;
  return {
    firstDay,
    availableAgents: agentOptions(available),
    origins: hosts ? originRows(hosts, origins) : [],
    ...(today ? { todayTokens: roundedTokens(today) } : {}),
    data,
  };
}
