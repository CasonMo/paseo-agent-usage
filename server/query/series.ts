import type { UsageGranularity, UsageSeriesPoint } from "../../shared/usage";
import type { UsageBucket } from "../scan/state";
import { addCounts, zeroCounts } from "./aggregates";
import { round0, round2, type BucketPriceResult } from "./pricing";
import { buildPlan, type RangeWindow } from "./window";

export function createSeries(win: RangeWindow, granularity: UsageGranularity, agent?: string) {
  const plan = buildPlan(win, granularity);
  const points = new Map<string, UsageSeriesPoint>();
  for (const key of plan.periodKeys) {
    points.set(key, {
      key,
      label: plan.label(key),
      full: plan.full(key),
      ...zeroCounts(),
      totalTokens: 0,
      reasoning: 0,
      costUsd: 0,
      cacheSavingsUsd: 0,
      byAgent: {},
      byAgentRequests: {},
      byAgentCostUsd: {},
    });
  }

  function add(bucketKey: string, harness: string, bucket: UsageBucket, priced: BucketPriceResult): void {
    const point = points.get(plan.periodKeyOf(bucketKey));
    if (!point) return;
    const tokens = bucket.i + bucket.o + bucket.cr + bucket.cw;
    addCounts(point, bucket);
    point.totalTokens += tokens;
    point.reasoning += bucket.rz;
    point.costUsd += priced.costUsd;
    point.cacheSavingsUsd += priced.cacheSavingsUsd;
    if (agent === undefined) {
      point.byAgent[harness] = (point.byAgent[harness] ?? 0) + tokens;
      point.byAgentRequests[harness] = (point.byAgentRequests[harness] ?? 0) + bucket.r;
      point.byAgentCostUsd[harness] = (point.byAgentCostUsd[harness] ?? 0) + priced.costUsd;
    }
  }

  function finish(): UsageSeriesPoint[] {
    return plan.periodKeys.map((key) => {
      const point = points.get(key)!;
      point.totalTokens = round0(point.totalTokens);
      point.requests = round0(point.requests);
      point.input = round0(point.input);
      point.output = round0(point.output);
      point.cacheRead = round0(point.cacheRead);
      point.cacheWrite = round0(point.cacheWrite);
      point.reasoning = round0(point.reasoning);
      point.credits = round2(point.credits);
      point.costUsd = round2(point.costUsd);
      point.cacheSavingsUsd = round2(point.cacheSavingsUsd);
      if (agent !== undefined) {
        if (point.totalTokens > 0) point.byAgent[agent] = point.totalTokens;
        if (point.requests > 0) point.byAgentRequests[agent] = point.requests;
        if (point.costUsd > 0) point.byAgentCostUsd[agent] = point.costUsd;
      } else {
        for (const id of Object.keys(point.byAgent)) {
          point.byAgent[id] = round0(point.byAgent[id]);
          point.byAgentRequests[id] = round0(point.byAgentRequests[id]);
          point.byAgentCostUsd[id] = round2(point.byAgentCostUsd[id]);
        }
      }
      return point;
    });
  }

  return { add, finish };
}
