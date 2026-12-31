import assert from "node:assert/strict";
import { test } from "node:test";
import { hasUnbilledTokens, priceBucket, priceSessionEntry } from "../server/query/pricing";
import { requestStatsOf, sessionStatsOf } from "../server/query/statistics";
import { estimateTokenCost, type CostSource } from "../shared/pricing";

function session(start: number, durationMs: number, totalTokens: number, costUsd: number, costSource: CostSource = "reported") {
  return {
    id: `session-${start}`, title: "Synthetic", agent: "agent", project: "acme",
    start, end: start + durationMs, durationMs, requests: 1,
    input: totalTokens, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens,
    reportedCostUsd: costSource === "reported" ? costUsd : 0,
    estimatedCostUsd: costSource === "estimated" ? costUsd : 0,
    costUsd, costSource, cacheSavingsUsd: 0, credits: 0,
  };
}

function counts(histogram: readonly { count: number }[]) {
  return histogram.map((bucket) => bucket.count);
}

test("empty samples have zero statistics and no scatter or top sessions", () => {
  const requests = requestStatsOf([]);
  assert.deepStrictEqual([requests.sampled, requests.medianTokens, requests.p90Tokens], [0, 0, 0]);
  assert.deepStrictEqual(requests.scatter, []);
  const stats = sessionStatsOf([], Array<number>(24).fill(0));
  assert.deepStrictEqual([stats.count, stats.withDuration, stats.unpricedCount], [0, 0, 0]);
  assert.deepStrictEqual([stats.totalDurationMs, stats.medianDurationMs, stats.p90DurationMs], [0, 0, 0]);
  assert.deepStrictEqual([stats.totalTokens, stats.medianTokens, stats.p90Tokens], [0, 0, 0]);
  assert.deepStrictEqual([stats.totalCostUsd, stats.medianCostUsd, stats.p90CostUsd], [0, 0, 0]);
  assert.deepStrictEqual(stats.scatter, []);
  assert.deepStrictEqual(stats.top, []);
  for (const histogram of [requests.histogram, stats.durationHistogram, stats.tokenHistogram, stats.costHistogram]) {
    assert.ok(histogram.length > 0 && histogram.every((bucket) => bucket.count === 0));
  }
});

test("a single sample supplies both percentiles and rounded session totals", () => {
  const sample = { ts: 3, tokens: 25, agent: "agent" };
  const requests = requestStatsOf([sample]);
  assert.deepStrictEqual([requests.sampled, requests.medianTokens, requests.p90Tokens], [1, 25, 25]);
  assert.deepStrictEqual(requests.scatter, [sample]);
  const item = session(3, 1_234, 25, 1.236, "estimated");
  const stats = sessionStatsOf([item], [1, ...Array<number>(23).fill(0)]);
  assert.deepStrictEqual([stats.count, stats.withDuration, stats.unpricedCount], [1, 1, 0]);
  assert.deepStrictEqual([stats.totalDurationMs, stats.medianDurationMs, stats.p90DurationMs], [1_234, 1_234, 1_234]);
  assert.deepStrictEqual([stats.totalTokens, stats.medianTokens, stats.p90Tokens], [25, 25, 25]);
  assert.deepStrictEqual([stats.totalCostUsd, stats.medianCostUsd, stats.p90CostUsd], [1.24, 1.24, 1.24]);
  assert.deepStrictEqual(stats.top, [item]);
});

test("request percentiles use nearest rank and each edge starts a new bucket", () => {
  const samples = [5_000, 0, 500_001, 999, 19_999, 100_000, 1_000, 99_999, 20_000, 4_999, 500_000, 499_999]
    .map((tokens, index) => ({ ts: (index * 5) % 12, tokens, agent: "agent" }));
  const before = structuredClone(samples);
  const stats = requestStatsOf(samples);
  assert.deepStrictEqual([stats.sampled, stats.medianTokens, stats.p90Tokens], [12, 19_999, 500_000]);
  assert.deepStrictEqual(stats.histogram, [
    { from: 0, to: 1_000, count: 2 },
    { from: 1_000, to: 5_000, count: 2 },
    { from: 5_000, to: 20_000, count: 2 },
    { from: 20_000, to: 100_000, count: 2 },
    { from: 100_000, to: 500_000, count: 2 },
    { from: 500_000, to: null, count: 2 },
  ]);
  assert.deepStrictEqual(samples, before);
});

test("session distributions exclude zero values but distinguish unpriced from zero-cost sessions", () => {
  const sessions = [
    session(9, 59_999, 999, 0.009),
    session(2, 60_000, 1_000, 0.01),
    session(7, 300_000, 10_000, 0.1),
    session(4, 900_000, 100_000, 0.5),
    session(5, 1_800_000, 1_000_000, 1),
    session(6, 3_600_000, 10_000_000, 5),
    session(3, 7_200_000, 9_999, 20),
    session(8, 14_400_000, 99_999, 100),
    session(1, 28_800_000, 999_999, 99.99),
    session(10, 86_400_000, 9_999_999, 100.01),
    session(11, 0, 1, 0, "unpriced"),
    session(12, 0, 0, 0, "estimated"),
  ];
  const hours = [12, ...Array<number>(23).fill(0)];
  const before = structuredClone({ sessions, hours });
  const stats = sessionStatsOf(sessions, hours);
  assert.deepStrictEqual([stats.count, stats.withDuration, stats.unpricedCount], [12, 10, 1]);
  assert.deepStrictEqual([stats.totalDurationMs, stats.medianDurationMs, stats.p90DurationMs], [143_519_999, 1_800_000, 28_800_000]);
  assert.deepStrictEqual([stats.totalTokens, stats.medianTokens, stats.p90Tokens], [22_221_996, 99_999, 9_999_999]);
  assert.deepStrictEqual([stats.totalCostUsd, stats.medianCostUsd, stats.p90CostUsd], [326.62, 1, 100]);
  assert.deepStrictEqual(counts(stats.durationHistogram), [1, 1, 1, 1, 1, 1, 1, 1, 1, 1]);
  assert.deepStrictEqual(counts(stats.tokenHistogram), [2, 2, 2, 2, 2, 1]);
  assert.deepStrictEqual(counts(stats.costHistogram), [1, 1, 1, 1, 1, 1, 2, 2]);
  assert.deepStrictEqual(stats.startHours, before.hours);
  assert.deepStrictEqual({ sessions, hours }, before);
});

test("request scatter keeps the latest 600 in time order without truncating statistics", () => {
  const samples = Array.from({ length: 610 }, (_, index) => ({
    ts: (index * 137 + 19) % 610, tokens: ((index * 43 + 7) % 610) + 1, agent: "agent",
  }));
  const before = structuredClone(samples);
  const byTime = new Map(before.map((sample) => [sample.ts, sample]));
  const expectedTimes = Array.from({ length: 600 }, (_, index) => index + 10);
  const stats = requestStatsOf(samples);
  assert.deepStrictEqual(stats.scatter.map((point) => point.ts), expectedTimes);
  assert.deepStrictEqual(stats.scatter, expectedTimes.map((ts) => byTime.get(ts)));
  assert.deepStrictEqual([stats.sampled, stats.medianTokens, stats.p90Tokens], [610, 305, 549]);
  assert.deepStrictEqual(counts(stats.histogram), [610, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(samples, before);
});

test("session scatter caps at 240 without dropping totals, percentiles or the largest session", () => {
  const sessions = Array.from({ length: 480 }, (_, index) => {
    const start = ((index * 301 + 460) % 480) + 1;
    const durationMs = (((index * 47 + 29) % 480) + 1) * 1_000;
    const tokens = 480 - ((index * 37 + 11) % 480);
    return session(start, durationMs, tokens, tokens === 480 ? 0 : 1, tokens === 480 ? "unpriced" : "reported");
  });
  const before = structuredClone(sessions);
  const stats = sessionStatsOf(sessions, Array<number>(24).fill(20));
  assert.equal(stats.scatter.length, 240);
  assert.deepStrictEqual(stats.scatter.map((point) => point.start), Array.from({ length: 240 }, (_, index) => 2 * index + 1));
  assert.equal(stats.scatter.some((point) => point.id === "session-138"), false);
  assert.deepStrictEqual(stats.top.map(({ id, totalTokens }) => [id, totalTokens]), [
    ["session-138", 480], ["session-211", 479], ["session-284", 478], ["session-357", 477],
    ["session-430", 476], ["session-23", 475], ["session-96", 474], ["session-169", 473],
    ["session-242", 472], ["session-315", 471], ["session-388", 470], ["session-461", 469],
  ]);
  for (const item of stats.top) assert.deepStrictEqual(item, before.find((entry) => entry.id === item.id));
  assert.deepStrictEqual([stats.count, stats.withDuration, stats.unpricedCount], [480, 480, 1]);
  assert.deepStrictEqual([stats.totalDurationMs, stats.medianDurationMs, stats.p90DurationMs], [115_440_000, 240_000, 432_000]);
  assert.deepStrictEqual([stats.totalTokens, stats.medianTokens, stats.p90Tokens], [115_440, 240, 432]);
  assert.equal(stats.totalCostUsd, 479);
  assert.deepStrictEqual(counts(stats.tokenHistogram), [480, 0, 0, 0, 0, 0]);
  assert.deepStrictEqual(sessions, before);
});

const model = "synthetic-primary";
const prices = [
  { model: "synthetic-second", input: 2, output: 6 },
  { model, input: 4, output: 8, cacheRead: 1, cacheWrite: 2 },
];

test("token estimates include cache rates, defer to reported charges and expose unknown usage", () => {
  const tokens = { input: 1_000_000, output: 500_000, cacheRead: 2_000_000, cacheWrite: 500_000, reportedCost: 0 };
  const reported = { ...tokens, reportedCost: 7 };
  const before = structuredClone({ tokens, reported, prices });
  assert.deepStrictEqual(estimateTokenCost(model, tokens, prices), {
    reportedCostUsd: 0, estimatedCostUsd: 11, costUsd: 11, cacheSavingsUsd: 6, unpricedTokens: 0, source: "estimated",
  });
  assert.deepStrictEqual(estimateTokenCost(model, reported, prices), {
    reportedCostUsd: 7, estimatedCostUsd: 0, costUsd: 7, cacheSavingsUsd: 6, unpricedTokens: 0, source: "reported",
  });
  assert.deepStrictEqual(estimateTokenCost("synthetic-unknown", tokens, prices), {
    reportedCostUsd: 0, estimatedCostUsd: 0, costUsd: 0, cacheSavingsUsd: 0, unpricedTokens: 4_000_000, source: "unpriced",
  });
  assert.deepStrictEqual({ tokens, reported, prices }, before);
});

test("bucket pricing estimates only the unbilled remainder and never recharges reported tokens", () => {
  const bucket = { r: 2, i: 1_000_000, o: 500_000, cr: 2_000_000, cw: 500_000, rz: 0, cost: 7, credits: 0 };
  const unbilled = { ...bucket, cost: 0 };
  const full: Parameters<typeof priceBucket>[1] = { ...bucket, bt: [1_000_000, 500_000, 2_000_000, 500_000] };
  const partial: Parameters<typeof priceBucket>[1] = { ...bucket, bt: [500_000, 250_000, 1_000_000, 0] };
  const before = structuredClone({ bucket, unbilled, full, partial, prices });
  assert.equal(hasUnbilledTokens(unbilled), true);
  assert.deepStrictEqual(priceBucket(model, unbilled, prices), {
    reportedCostUsd: 0, estimatedCostUsd: 11, costUsd: 11, cacheSavingsUsd: 6, unpricedTokens: 0, source: "estimated",
  });
  for (const billed of [bucket, full]) {
    assert.equal(hasUnbilledTokens(billed), false);
    assert.deepStrictEqual(priceBucket(model, billed, prices), {
      reportedCostUsd: 7, estimatedCostUsd: 0, costUsd: 7, cacheSavingsUsd: 6, unpricedTokens: 0, source: "reported",
    });
  }
  assert.equal(hasUnbilledTokens(partial), true);
  assert.deepStrictEqual(priceBucket(model, partial, prices), {
    reportedCostUsd: 7, estimatedCostUsd: 6, costUsd: 13, cacheSavingsUsd: 6, unpricedTokens: 0, source: "mixed",
  });
  assert.deepStrictEqual(priceBucket("synthetic-unknown", partial, prices), {
    reportedCostUsd: 7, estimatedCostUsd: 0, costUsd: 7, cacheSavingsUsd: 0, unpricedTokens: 2_250_000, source: "reported",
  });
  assert.deepStrictEqual({ bucket, unbilled, full, partial, prices }, before);
});

test("session pricing subtracts billed tokens per model and preserves the reported amount", () => {
  const entry: Parameters<typeof priceSessionEntry>[0] = {
    s: 1, e: 2, r: 3, p: "acme", i: 2_000_000, o: 500_000, cr: 2_000_000, cw: 500_000, rz: 0, cost: 7, credits: 0,
    models: { [model]: [1_000_000, 500_000, 2_000_000, 500_000], "synthetic-second": [1_000_000, 0, 0, 0] },
    bt: { [model]: [500_000, 250_000, 1_000_000, 0] },
  };
  const before = structuredClone({ entry, prices });
  assert.deepStrictEqual(priceSessionEntry(entry, prices), {
    reportedCostUsd: 7, estimatedCostUsd: 8, costUsd: 15, cacheSavingsUsd: 6, costSource: "mixed",
  });
  for (const bt of [undefined, entry.models]) {
    assert.deepStrictEqual(priceSessionEntry({ ...entry, bt }, prices), {
      reportedCostUsd: 7, estimatedCostUsd: 0, costUsd: 7, cacheSavingsUsd: 6, costSource: "reported",
    });
  }
  const unbilled = { ...entry, cost: 0, bt: undefined };
  assert.deepStrictEqual(priceSessionEntry(unbilled, prices), {
    reportedCostUsd: 0, estimatedCostUsd: 13, costUsd: 13, cacheSavingsUsd: 6, costSource: "estimated",
  });
  assert.deepStrictEqual(priceSessionEntry(unbilled), {
    reportedCostUsd: 0, estimatedCostUsd: 0, costUsd: 0, cacheSavingsUsd: 0, costSource: "unpriced",
  });
  assert.deepStrictEqual({ entry, prices }, before);
});
