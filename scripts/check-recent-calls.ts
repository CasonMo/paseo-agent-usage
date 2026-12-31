import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_RECENT_PER_AGENT, recordRecentCall } from "../server/scan/recent-calls";

function call(timestamp: number, id?: string) {
  return {
    t: timestamp, m: "synthetic", p: "acme", s: "session",
    i: timestamp, o: 1, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0,
    ...(id === undefined ? {} : { id }),
  };
}

test("each agent keeps 400 calls in insertion order, not timestamp order", () => {
  const recent: Record<string, ReturnType<typeof call>[]> = {};
  const middle = Array.from({ length: 399 }, (_, index) => index % 2 === 0 ? 1_000 + index : index);
  assert.equal(MAX_RECENT_PER_AGENT, 400);
  recordRecentCall(recent, "beta", call(42, "other"));
  for (const timestamp of [500, ...middle]) recordRecentCall(recent, "alpha", call(timestamp));
  assert.deepStrictEqual(recent.alpha, [500, ...middle].map((timestamp) => call(timestamp)));
  recordRecentCall(recent, "alpha", call(600));
  assert.deepStrictEqual(recent, {
    alpha: [...middle, 600].map((timestamp) => call(timestamp)),
    beta: [call(42, "other")],
  });
});

test("one append to a preloaded bucket of 403 calls evicts all four oldest calls", () => {
  const recent = {
    alpha: Array.from({ length: 403 }, (_, index) => call(index + 1)),
    beta: [call(42, "other")],
  };
  recordRecentCall(recent, "alpha", call(404));
  assert.deepStrictEqual(recent, {
    alpha: Array.from({ length: 400 }, (_, index) => call(index + 5)),
    beta: [call(42, "other")],
  });
});

test("replaceId replaces the whole record in place without moving its neighbours", () => {
  const calls = [call(8, "left"), call(2, "target"), call(5, "right")];
  const recent = { alpha: calls };
  const replacement = call(10, "new-id");
  recordRecentCall(recent, "alpha", replacement, "target");
  assert.strictEqual(recent.alpha, calls);
  assert.strictEqual(calls[1], replacement);
  assert.deepStrictEqual(calls, [call(8, "left"), call(10, "new-id"), call(5, "right")]);
});

test("only the last inserted match is replaced when IDs repeat", () => {
  const recent = { alpha: [call(90, "shared"), call(40), call(2, "shared"), call(1)] };
  recordRecentCall(recent, "alpha", call(3, "shared"), "shared");
  assert.deepStrictEqual(recent.alpha, [call(90, "shared"), call(40), call(3, "shared"), call(1)]);
});

test("the 32nd call from the end is inside the replacement window", () => {
  const tail = Array.from({ length: 31 }, (_, index) => call(31 - index));
  const recent = { alpha: [call(33), call(32, "target"), ...structuredClone(tail)] };
  recordRecentCall(recent, "alpha", call(80, "target"), "target");
  assert.deepStrictEqual(recent.alpha, [call(33), call(80, "target"), ...tail]);
});

test("the 33rd call from the end stays untouched and a new call is appended", () => {
  const tail = Array.from({ length: 32 }, (_, index) => call(32 - index));
  const recent = { alpha: [call(34), call(33, "target"), ...structuredClone(tail)] };
  recordRecentCall(recent, "alpha", call(80, "target"), "target");
  assert.deepStrictEqual(recent.alpha, [call(34), call(33, "target"), ...tail, call(80, "target")]);
});

test("missing and empty replacement IDs append even when record IDs match", () => {
  const recent = { alpha: [call(1, "known"), call(2), call(3, "")] };
  recordRecentCall(recent, "alpha", call(4, "known"));
  recordRecentCall(recent, "alpha", call(5));
  recordRecentCall(recent, "alpha", call(6, ""), "");
  assert.deepStrictEqual(recent.alpha, [call(1, "known"), call(2), call(3, ""), call(4, "known"), call(5), call(6, "")]);
});

test("a match in another agent does not prevent a local append or change on replacement", () => {
  const recent = { alpha: [call(1, "shared")], beta: [call(2, "other")] };
  recordRecentCall(recent, "beta", call(3, "shared"), "shared");
  assert.deepStrictEqual(recent, { alpha: [call(1, "shared")], beta: [call(2, "other"), call(3, "shared")] });
  recordRecentCall(recent, "alpha", call(4, "shared"), "shared");
  assert.deepStrictEqual(recent, { alpha: [call(4, "shared")], beta: [call(2, "other"), call(3, "shared")] });
});
