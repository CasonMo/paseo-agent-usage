import assert from "node:assert/strict";
import { test } from "node:test";
import { PI_SEEN_LIMIT, piDedupOf } from "../server/scan/pi-dedup";

const firstTimestamp = "2026-01-02T03:04:05.000Z";
const secondTimestamp = "2026-01-02T03:04:06.000Z";
const firstKey = `entry-1@${firstTimestamp}`;
const secondKey = `entry-2@${firstTimestamp}`;
const replayKey = `entry-1@${secondTimestamp}`;

test("same id and timestamp replayed across files is counted once", () => {
  const state = { pi: { seen: [] as string[] } };
  const ledger = piDedupOf(state);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), false);
  assert.deepStrictEqual(state.pi.seen, [firstKey]);
  ledger.trim();
  assert.deepStrictEqual(state.pi.seen, [firstKey]);
});

test("different id or timestamp is counted and replayed variants stay rejected", () => {
  const state = { pi: { seen: [] as string[] } };
  const ledger = piDedupOf(state);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-2", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", secondTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-2", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("entry-1", secondTimestamp), false);
  assert.deepStrictEqual(state.pi.seen, [firstKey, secondKey, replayKey]);
});

test("missing or non-string identifiers are counted without entering the ledger", () => {
  const state = { pi: { seen: [] as string[] } };
  const ledger = piDedupOf(state);
  assert.deepStrictEqual(ledger.claim("", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", ""), true);
  assert.deepStrictEqual(ledger.claim("entry-1", ""), true);
  assert.deepStrictEqual(ledger.claim(undefined, firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", undefined), true);
  assert.deepStrictEqual(ledger.claim(null, firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim(7, firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", 123456), true);
  assert.deepStrictEqual(state.pi.seen, []);
});

test("restored ledger rejects recorded messages and accepts new ones once", () => {
  const state = { pi: { seen: [firstKey, secondKey] } };
  const ledger = piDedupOf(state);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("entry-2", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("entry-1", secondTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", secondTimestamp), false);
  assert.deepStrictEqual(state.pi.seen, [firstKey, secondKey, replayKey]);
});

test("replacing the whole pi ledger redirects an existing handle", () => {
  const oldSeen = [firstKey];
  const state = { pi: { seen: oldSeen } };
  const ledger = piDedupOf(state);
  const replacement = Array.from({ length: PI_SEEN_LIMIT + 1 }, (_, index) => `restored-${index}@${firstTimestamp}`);
  state.pi = { seen: replacement };
  assert.deepStrictEqual(ledger.claim("restored-0", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), false);
  assert.deepStrictEqual(oldSeen, [firstKey]);
  ledger.trim();
  assert.equal(replacement.length, 400_000);
  assert.equal(replacement[0], `restored-2@${firstTimestamp}`);
  assert.equal(replacement[399_999], firstKey);
  assert.equal(state.pi.seen, replacement);
  assert.deepStrictEqual(ledger.claim("restored-2", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("restored-0", firstTimestamp), true);
  assert.deepStrictEqual(oldSeen, [firstKey]);
});

test("replacing only the seen array redirects an existing handle", () => {
  const oldSeen = [firstKey, secondKey];
  const state = { pi: { seen: oldSeen } };
  const ledger = piDedupOf(state);
  const replacement = Array.from({ length: PI_SEEN_LIMIT + 1 }, (_, index) => `imported-${index}@${firstTimestamp}`);
  state.pi.seen = replacement;
  assert.deepStrictEqual(ledger.claim("imported-400000", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), false);
  assert.deepStrictEqual(oldSeen, [firstKey, secondKey]);
  ledger.trim();
  assert.equal(replacement.length, 400_000);
  assert.equal(replacement[0], `imported-2@${firstTimestamp}`);
  assert.equal(replacement[399_999], firstKey);
  assert.equal(state.pi.seen, replacement);
  assert.deepStrictEqual(ledger.claim("imported-2", firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim("imported-0", firstTimestamp), true);
  assert.deepStrictEqual(oldSeen, [firstKey, secondKey]);
});

test("separate states keep independent caches", () => {
  const state = { pi: { seen: [firstKey] } };
  const other = { pi: { seen: [] as string[] } };
  const ledger = piDedupOf(state);
  const otherLedger = piDedupOf(other);
  assert.deepStrictEqual(ledger.claim("entry-1", firstTimestamp), false);
  assert.deepStrictEqual(otherLedger.claim("entry-1", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-2", firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim("entry-2", firstTimestamp), false);
  assert.deepStrictEqual(state.pi.seen, [firstKey, secondKey]);
  assert.deepStrictEqual(other.pi.seen, [firstKey]);
});

test("one trim after 400003 claims keeps the newest 400000 keys", () => {
  const state = { pi: { seen: [] as string[] } };
  const ledger = piDedupOf(state);
  const prefix = "entry-";
  const suffix = `@${firstTimestamp}`;
  assert.equal(PI_SEEN_LIMIT, 400_000);
  for (let index = 0; index < PI_SEEN_LIMIT + 3; index += 1) {
    assert.deepStrictEqual(ledger.claim(`${prefix}${index}`, firstTimestamp), true);
  }
  assert.equal(state.pi.seen.length, 400_003);
  assert.deepStrictEqual(ledger.claim(`${prefix}0`, firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim(`${prefix}1`, firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim(`${prefix}2`, firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim(`${prefix}400002`, firstTimestamp), false);
  ledger.trim();
  assert.equal(state.pi.seen.length, 400_000);
  assert.equal(state.pi.seen[0], `${prefix}3${suffix}`);
  assert.equal(state.pi.seen[1], `${prefix}4${suffix}`);
  assert.equal(state.pi.seen[399_998], `${prefix}400001${suffix}`);
  assert.equal(state.pi.seen[399_999], `${prefix}400002${suffix}`);
  assert.deepStrictEqual(ledger.claim(`${prefix}0`, firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim(`${prefix}1`, firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim(`${prefix}2`, firstTimestamp), true);
  assert.deepStrictEqual(ledger.claim(`${prefix}3`, firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim(`${prefix}400002`, firstTimestamp), false);
  assert.deepStrictEqual(ledger.claim(`${prefix}0`, firstTimestamp), false);
  assert.equal(state.pi.seen.length, 400_003);
  assert.equal(state.pi.seen[400_000], `${prefix}0${suffix}`);
  assert.equal(state.pi.seen[400_001], `${prefix}1${suffix}`);
  assert.equal(state.pi.seen[400_002], `${prefix}2${suffix}`);
});
