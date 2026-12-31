import type { UsageHistogramBucket, UsageRequestStats, UsageSessionItem, UsageSessionStats } from "../../shared/usage";
import { round0, round2 } from "./pricing";

const MAX_SCATTER = 240;
const MAX_REQUEST_SCATTER = 600;
const DURATION_EDGES = [0, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000, 2 * 3_600_000, 4 * 3_600_000, 8 * 3_600_000, 24 * 3_600_000];
const TOKEN_EDGES = [0, 1_000, 10_000, 100_000, 1_000_000, 10_000_000];
const REQUEST_EDGES = [0, 1_000, 5_000, 20_000, 100_000, 500_000];
const COST_EDGES = [0, 0.01, 0.1, 0.5, 1, 5, 20, 100];

function percentile(values: readonly number[], ratio: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(ratio * sorted.length) - 1))] ?? 0;
}

function histogram(values: readonly number[], edges: readonly number[]): UsageHistogramBucket[] {
  const buckets = edges.map((from, index) => ({ from, to: index + 1 < edges.length ? (edges[index + 1] as number) : null, count: 0 }));
  for (const value of values) {
    let index = edges.length - 1;
    for (let cursor = 0; cursor < edges.length; cursor += 1) {
      if (value >= (edges[cursor] as number) && (cursor === edges.length - 1 || value < (edges[cursor + 1] as number))) {
        index = cursor;
        break;
      }
    }
    const bucket = buckets[index];
    if (bucket) bucket.count += 1;
  }
  return buckets;
}

export function sessionStatsOf(sessions: readonly UsageSessionItem[], startHours: number[]): UsageSessionStats {
  const durations = sessions.map((session) => session.durationMs).filter((value) => value > 0);
  const tokens = sessions.map((session) => session.totalTokens).filter((value) => value > 0);
  const costs = sessions.map((session) => session.costUsd).filter((value) => value > 0);
  const unpricedCount = sessions.filter((session) => session.costSource === "unpriced").length;
  const sortedByStart = [...sessions].sort((left, right) => left.start - right.start);
  const stride = Math.max(1, Math.ceil(sortedByStart.length / MAX_SCATTER));
  const scatter = sortedByStart
    .filter((_, index) => index % stride === 0)
    .slice(0, MAX_SCATTER)
    .map((item) => ({
      id: item.id,
      agent: item.agent,
      project: item.project,
      start: item.start,
      durationMs: item.durationMs,
      tokens: item.totalTokens,
      requests: item.requests,
    }));
  const top = [...sessions]
    .sort((left, right) => right.totalTokens - left.totalTokens)
    .slice(0, 12);
  return {
    count: sessions.length,
    withDuration: durations.length,
    totalDurationMs: round0(durations.reduce((sum, value) => sum + value, 0)),
    medianDurationMs: round0(percentile(durations, 0.5)),
    p90DurationMs: round0(percentile(durations, 0.9)),
    totalTokens: round0(tokens.reduce((sum, value) => sum + value, 0)),
    medianTokens: round0(percentile(tokens, 0.5)),
    p90Tokens: round0(percentile(tokens, 0.9)),
    totalCostUsd: round2(costs.reduce((sum, value) => sum + value, 0)),
    medianCostUsd: round2(percentile(costs, 0.5)),
    p90CostUsd: round2(percentile(costs, 0.9)),
    unpricedCount,
    durationHistogram: histogram(durations, DURATION_EDGES),
    tokenHistogram: histogram(tokens, TOKEN_EDGES),
    costHistogram: histogram(costs, COST_EDGES),
    startHours,
    scatter,
    top,
  };
}

export function requestStatsOf(samples: readonly { ts: number; tokens: number; agent: string }[]): UsageRequestStats {
  const values = samples.map((sample) => sample.tokens);
  const sorted = [...samples].sort((left, right) => right.ts - left.ts).slice(0, MAX_REQUEST_SCATTER).sort((left, right) => left.ts - right.ts);
  return {
    sampled: values.length,
    medianTokens: round0(percentile(values, 0.5)),
    p90Tokens: round0(percentile(values, 0.9)),
    histogram: histogram(values, REQUEST_EDGES),
    scatter: sorted.map((sample) => ({ ts: sample.ts, tokens: sample.tokens, agent: sample.agent })),
  };
}
