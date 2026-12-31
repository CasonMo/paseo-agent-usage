import { estimateTokenCost, type CustomModelPrice } from "../../shared/pricing";
import type { CostSource } from "../../shared/usage";
import type { SessionEntry, TokenTuple, UsageBucket } from "../scan/state";

export const round2 = (value: number): number => Math.round(value * 100) / 100;
export const round4 = (value: number): number => Math.round(value * 10_000) / 10_000;
export const round0 = (value: number): number => Math.round(value);

function unbilled(input: number, output: number, cacheRead: number, cacheWrite: number, billed?: TokenTuple) {
  return {
    input: Math.max(0, input - (billed?.[0] ?? 0)),
    output: Math.max(0, output - (billed?.[1] ?? 0)),
    cacheRead: Math.max(0, cacheRead - (billed?.[2] ?? 0)),
    cacheWrite: Math.max(0, cacheWrite - (billed?.[3] ?? 0)),
    reportedCost: 0,
  };
}

export function hasUnbilledTokens(bucket: UsageBucket): boolean {
  if (bucket.cost > 0 && !bucket.bt) return false;
  const remainder = unbilled(bucket.i, bucket.o, bucket.cr, bucket.cw, bucket.cost > 0 ? bucket.bt : undefined);
  return remainder.input + remainder.output + remainder.cacheRead + remainder.cacheWrite > 0;
}

export interface BucketPriceResult {
  reportedCostUsd: number;
  estimatedCostUsd: number;
  costUsd: number;
  cacheSavingsUsd: number;
  unpricedTokens: number;
  source: CostSource;
}

export function priceBucket(model: string, bucket: UsageBucket, customPrices?: readonly CustomModelPrice[]): BucketPriceResult {
  const full = estimateTokenCost(
    model,
    { input: bucket.i, output: bucket.o, cacheRead: bucket.cr, cacheWrite: bucket.cw, reportedCost: bucket.cost },
    customPrices,
  );
  if (bucket.cost <= 0 || !bucket.bt) return full;
  const remainder = unbilled(bucket.i, bucket.o, bucket.cr, bucket.cw, bucket.bt);
  if (remainder.input + remainder.output + remainder.cacheRead + remainder.cacheWrite <= 0) return full;
  const extra = estimateTokenCost(model, remainder, customPrices);
  return {
    ...full,
    estimatedCostUsd: extra.estimatedCostUsd,
    costUsd: full.reportedCostUsd + extra.estimatedCostUsd,
    unpricedTokens: extra.unpricedTokens,
    source: extra.estimatedCostUsd > 0 ? "mixed" : "reported",
  };
}

export function priceSessionEntry(
  entry: SessionEntry,
  customPrices?: readonly CustomModelPrice[],
): { reportedCostUsd: number; estimatedCostUsd: number; costUsd: number; cacheSavingsUsd: number; costSource: CostSource } {
  const reported = Math.max(0, entry.cost);
  const totalTokens = entry.i + entry.o + entry.cr + entry.cw;
  let cacheSavings = 0;
  let estimated = 0;
  let unpricedTokens = 0;
  const modelEntries = entry.models ? Object.entries(entry.models) : [];
  if (modelEntries.length > 0) {
    for (const [model, tuple] of modelEntries) {
      const fullPriced = estimateTokenCost(
        model,
        { input: tuple[0], output: tuple[1], cacheRead: tuple[2], cacheWrite: tuple[3], reportedCost: 0 },
        customPrices,
      );
      cacheSavings += fullPriced.cacheSavingsUsd;
      if (reported <= 0) {
        estimated += fullPriced.estimatedCostUsd;
        unpricedTokens += fullPriced.unpricedTokens;
      } else if (entry.bt !== undefined) {
        const remainder = unbilled(...tuple, entry.bt[model]);
        if (remainder.input + remainder.output + remainder.cacheRead + remainder.cacheWrite > 0) {
          const unbilledPriced = estimateTokenCost(model, remainder, customPrices);
          estimated += unbilledPriced.estimatedCostUsd;
          unpricedTokens += unbilledPriced.unpricedTokens;
        }
      }
    }
    const costSource: CostSource =
      reported > 0 && estimated > 0
        ? "mixed"
        : reported > 0
          ? "reported"
          : unpricedTokens > 0 && estimated <= 0
            ? "unpriced"
            : "estimated";
    return {
      reportedCostUsd: reported,
      estimatedCostUsd: estimated,
      costUsd: reported + estimated,
      cacheSavingsUsd: cacheSavings,
      costSource,
    };
  }
  if (reported > 0) {
    return { reportedCostUsd: reported, estimatedCostUsd: 0, costUsd: reported, cacheSavingsUsd: 0, costSource: "reported" };
  }
  return {
    reportedCostUsd: 0,
    estimatedCostUsd: 0,
    costUsd: 0,
    cacheSavingsUsd: 0,
    costSource: totalTokens > 0 ? "unpriced" : "estimated",
  };
}
