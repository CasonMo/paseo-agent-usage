import { AGENT_IDS, AGENT_LABELS, type CostSource, type UsageMonthToDate, type UsageTotals } from "../../shared/usage";
import type { UsageBucket } from "../scan/state";
import { round0, round2, type BucketPriceResult } from "./pricing";

const MAX_MODELS = 60;
const MAX_PROJECTS = 60;
const MAX_AGENT_MODELS = 30;
const MAX_AGENT_PROJECTS = 30;

export function zeroTokens() {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

type Tokens = ReturnType<typeof zeroTokens>;

export function addTokens(target: Tokens, bucket: UsageBucket): void {
  target.input += bucket.i;
  target.output += bucket.o;
  target.cacheRead += bucket.cr;
  target.cacheWrite += bucket.cw;
}

export function roundedTokens(target: Tokens): number {
  return round0(target.input) + round0(target.output) + round0(target.cacheRead) + round0(target.cacheWrite);
}

export function zeroCounts() {
  return { ...zeroTokens(), requests: 0, credits: 0 };
}

export type Counts = ReturnType<typeof zeroCounts>;

export function addCounts(target: Counts, bucket: UsageBucket): void {
  addTokens(target, bucket);
  target.requests += bucket.r;
  target.credits += bucket.credits;
}

export function countsOf(target: Counts) {
  return { requests: round0(target.requests), totalTokens: round0(tokenTotal(target)), credits: round2(target.credits) };
}

export function group<Value>(groups: Map<string, Value>, key: string, create: () => Value): Value {
  let value = groups.get(key);
  if (value === undefined) {
    value = create();
    groups.set(key, value);
  }
  return value;
}

export function zero() {
  return {
    ...zeroCounts(),
    reasoning: 0,
    reportedCost: 0,
    estimatedCost: 0,
    cost: 0,
    cacheSavings: 0,
    unpricedTokens: 0,
    unpricedModels: new Set<string>(),
  };
}

export type Aggregate = ReturnType<typeof zero>;
export type ModelAggregate = Aggregate & { agent: string; model: string };
const tokenTotal = (aggregate: Tokens): number => aggregate.input + aggregate.output + aggregate.cacheRead + aggregate.cacheWrite;

export function addAggregate(
  target: Aggregate,
  bucket: UsageBucket,
  model: string,
  priced: BucketPriceResult,
): void {
  addCounts(target, bucket);
  target.reasoning += bucket.rz;
  target.reportedCost += priced.reportedCostUsd;
  target.estimatedCost += priced.estimatedCostUsd;
  target.cost += priced.costUsd;
  target.cacheSavings += priced.cacheSavingsUsd;
  target.unpricedTokens += priced.unpricedTokens;
  if (priced.unpricedTokens > 0) target.unpricedModels.add(model || "unknown");
}

function modelCostSource(aggregate: Aggregate): CostSource {
  if (aggregate.reportedCost > 0 && aggregate.estimatedCost > 0) return "mixed";
  if (aggregate.reportedCost > 0) return "reported";
  if (aggregate.unpricedTokens > 0 && aggregate.estimatedCost <= 0) return "unpriced";
  return "estimated";
}

export function totalsOf(aggregate: Aggregate): UsageTotals {
  return {
    ...usageFields(aggregate),
    unpricedTokens: round0(aggregate.unpricedTokens),
    unpricedModels: [...aggregate.unpricedModels].sort(),
  };
}

export function addMonthToDate(target: UsageMonthToDate, bucket: UsageBucket, priced: BucketPriceResult): void {
  target.costUsd += priced.costUsd;
  target.reportedCostUsd += priced.reportedCostUsd;
  target.estimatedCostUsd += priced.estimatedCostUsd;
  target.cacheSavingsUsd += priced.cacheSavingsUsd;
  target.tokens += bucket.i + bucket.o + bucket.cr + bucket.cw;
  target.requests += bucket.r;
}

export function monthTotals(monthToDate: UsageMonthToDate): UsageMonthToDate {
  return {
    costUsd: round2(monthToDate.costUsd),
    reportedCostUsd: round2(monthToDate.reportedCostUsd),
    estimatedCostUsd: round2(monthToDate.estimatedCostUsd),
    cacheSavingsUsd: round2(monthToDate.cacheSavingsUsd),
    tokens: round0(monthToDate.tokens),
    requests: round0(monthToDate.requests),
  };
}

export function agentOptions(ids: ReadonlySet<string>) {
  return [...AGENT_IDS.filter((id) => ids.has(id)), ...[...ids].filter((id) => !AGENT_IDS.includes(id))]
    .map((id) => ({ id, label: AGENT_LABELS[id] ?? id }));
}

function usageFields(aggregate: Aggregate) {
  return {
    requests: round0(aggregate.requests),
    input: round0(aggregate.input),
    output: round0(aggregate.output),
    cacheRead: round0(aggregate.cacheRead),
    cacheWrite: round0(aggregate.cacheWrite),
    reasoning: round0(aggregate.reasoning),
    credits: round2(aggregate.credits),
    reportedCostUsd: round2(aggregate.reportedCost),
    estimatedCostUsd: round2(aggregate.estimatedCost),
    costUsd: round2(aggregate.cost),
    cacheSavingsUsd: round2(aggregate.cacheSavings),
  };
}

export function agentRows(agents: Map<string, Aggregate>) {
  return agentOptions(new Set(agents.keys())).map(({ id, label }) => {
    const aggregate = agents.get(id)!;
    return { id, label, ...usageFields(aggregate), totalTokens: round0(tokenTotal(aggregate)), unpricedTokens: round0(aggregate.unpricedTokens) };
  });
}

function byUsage(left: Counts, right: Counts): number {
  return tokenTotal(right) + right.credits - (tokenTotal(left) + left.credits);
}

export function modelRows(models: Map<string, ModelAggregate>, single: boolean) {
  return [...models.values()]
    .sort(byUsage)
    .slice(0, single ? MAX_AGENT_MODELS : MAX_MODELS)
    .map((aggregate) => ({
      agent: aggregate.agent,
      model: aggregate.model || "unknown",
      ...usageFields(aggregate),
      totalTokens: round0(tokenTotal(aggregate)),
      costSource: modelCostSource(aggregate),
    }));
}

export function projectRows(projects: Map<string, Counts>, single: boolean) {
  return [...projects.entries()]
    .sort((left, right) => byUsage(left[1], right[1]))
    .slice(0, single ? MAX_AGENT_PROJECTS : MAX_PROJECTS)
    .map(([project, aggregate]) => ({ project, ...countsOf(aggregate) }));
}
