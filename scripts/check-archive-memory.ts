import assert from "node:assert/strict";
import { test } from "node:test";
import {
  archiveFileContribution,
  DEFAULT_ARCHIVE_RETENTION_DAYS,
  pruneArchivedHistoryAt,
  revokeArchivedFile,
  revokeFileContribution,
} from "../server/scan/archive-memory";
import type { AgyConversationArchive, ScanState, TokenTuple, UsageBucket } from "../server/scan/state";
import { mergeBuckets, mergeSessionEntry } from "../server/scan/usage-aggregates";

const firstPath = "synthetic/first.jsonl";
const secondPath = "synthetic/second.jsonl";
const bucketKey = "2000-01-01T00\u0001agent\u0001model\u0001acme";
const sessionKey = "agent\u0001shared";
const cursor = { offset: 64, size: 64, mtimeMs: 100 };
type Totals = Pick<ScanState, "buckets" | "sessions">;

function totals(start: number, end: number, bucket: UsageBucket & { bt: TokenTuple }): Totals {
  return {
    buckets: { [bucketKey]: bucket },
    sessions: {
      [sessionKey]: {
        ...bucket, s: start, e: end, p: "acme", title: "Synthetic",
        models: { model: [bucket.i, bucket.o, bucket.cr, bucket.cw] },
        bt: { model: [...bucket.bt] },
      },
    },
  };
}

const first = totals(20, 30, { r: 2, i: 20, o: 8, cr: 6, cw: 4, rz: 2, cost: 0.5, credits: 3, bt: [12, 5, 3, 1] });
const second = totals(10, 40, { r: 3, i: 60, o: 12, cr: 8, cw: 3, rz: 5, cost: 1.25, credits: 7, bt: [40, 8, 5, 2] });
const live = totals(1, 50, { r: 2, i: 17, o: 3, cr: 3, cw: 1, rz: 1, cost: 0.125, credits: 1, bt: [17, 3, 3, 1] });
const bothArchived = totals(10, 40, { r: 5, i: 80, o: 20, cr: 14, cw: 7, rz: 7, cost: 1.75, credits: 10, bt: [52, 13, 8, 3] });
const all = totals(1, 50, { r: 7, i: 97, o: 23, cr: 17, cw: 8, rz: 8, cost: 1.875, credits: 11, bt: [69, 16, 11, 4] });
const secondAndLive = totals(1, 50, { r: 5, i: 77, o: 15, cr: 11, cw: 4, rz: 6, cost: 1.375, credits: 8, bt: [57, 11, 8, 3] });

const untagged = { t: 1, m: "model", p: "acme", s: "shared", i: 1, o: 1, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0 };
const firstCall = { ...untagged, t: 20, f: firstPath };
const secondCall = { ...untagged, t: 10, f: secondPath };
const liveCall = { ...untagged, t: 50, f: "synthetic/live.jsonl" };
const initial: ScanState = {
  version: 13, ...all, files: {}, hosts: {},
  recent: { alpha: [firstCall, secondCall, untagged], beta: [liveCall, { ...firstCall, t: 30 }] },
  opencode: { watermark: 0, lastId: "" }, pi: { seen: [] },
  meta: { lastScanAt: null, scanError: null },
};
const afterFirst = { ...initial, ...secondAndLive, recent: { alpha: [secondCall, untagged], beta: [liveCall] } };
const firstSnapshot = { ...first, ledgerFrom0: true };
const secondSnapshot = { ...second, ledgerFrom0: true };
const secondArchive = { ...second, files: { [secondPath]: secondSnapshot } };

function file(contribution: Totals) {
  return { ...cursor, ...structuredClone(contribution), ledgerFrom0: true };
}

test("archiving already counted files adds only their archive contributions, never global usage", () => {
  const state = structuredClone(initial);
  archiveFileContribution(state, file(first), firstPath);
  assert.deepStrictEqual(state, { ...initial, archive: { ...first, files: { [firstPath]: firstSnapshot } } });
  archiveFileContribution(state, file(second), secondPath);
  assert.deepStrictEqual(state, {
    ...initial,
    archive: { ...bothArchived, files: { [firstPath]: firstSnapshot, [secondPath]: secondSnapshot } },
  });
});

test("file snapshots own their nested token tuples independently of the source and archive totals", () => {
  const state = structuredClone(initial);
  const source = file(first);
  archiveFileContribution(state, source, firstPath);
  assert.deepStrictEqual(source, file(first));
  source.buckets[bucketKey].i = 999;
  source.buckets[bucketKey].bt![0] = 999;
  source.sessions[sessionKey].title = "Changed";
  source.sessions[sessionKey].models!.model[1] = 999;
  source.sessions[sessionKey].bt!.model[2] = 999;
  const archive = state.archive!;
  assert.deepStrictEqual(archive, { ...first, files: { [firstPath]: firstSnapshot } });
  archive.buckets[bucketKey].bt![3] = 777;
  archive.sessions[sessionKey].models!.model[0] = 777;
  archive.sessions[sessionKey].bt!.model[1] = 777;
  assert.deepStrictEqual(archive.files?.[firstPath], firstSnapshot);
  assert.deepStrictEqual(state.buckets, initial.buckets);
  assert.deepStrictEqual(state.sessions, initial.sessions);
});

test("revoking an active file subtracts its exact share and leaves the archive untouched", () => {
  const state = structuredClone(initial);
  archiveFileContribution(state, file(second), secondPath);
  const source = file(first);
  revokeFileContribution(state, source, firstPath);
  assert.deepStrictEqual(state, { ...afterFirst, archive: secondArchive });
  assert.deepStrictEqual(source, file(first));
});

test("revoking a reappearing file debits both ledgers once and preserves the live share", () => {
  const state = structuredClone(initial);
  archiveFileContribution(state, file(first), firstPath);
  archiveFileContribution(state, file(second), secondPath);
  assert.equal(revokeArchivedFile(state, firstPath), "revoked");
  assert.deepStrictEqual(state, { ...afterFirst, archive: secondArchive });
  assert.equal(revokeArchivedFile(state, firstPath), "none");
  assert.deepStrictEqual(state, { ...afterFirst, archive: secondArchive });
  assert.equal(revokeArchivedFile(state, secondPath), "revoked");
  assert.deepStrictEqual(state, { ...initial, ...live, recent: { alpha: [untagged], beta: [liveCall] } });
});

test("revoking the sole contributor removes empty buckets, sessions and archive", () => {
  const state = structuredClone({ ...initial, ...first, recent: { alpha: [firstCall] } });
  archiveFileContribution(state, file(first), firstPath);
  assert.equal(revokeArchivedFile(state, firstPath), "revoked");
  assert.deepStrictEqual(state, { ...initial, buckets: {}, sessions: {}, recent: { alpha: [] } });
  assert.equal(revokeArchivedFile(state, firstPath), "none");
});

test("archiving a reused path after revocation keeps only its new contribution", () => {
  const state = structuredClone({ ...initial, ...first, recent: {} });
  archiveFileContribution(state, file(first), firstPath);
  assert.equal(revokeArchivedFile(state, firstPath), "revoked");
  const replacement = file(second);
  mergeBuckets(state.buckets, replacement.buckets);
  mergeSessionEntry(state.sessions, sessionKey, replacement.sessions[sessionKey]);
  assert.deepStrictEqual(state, { ...initial, ...second, recent: {} });
  archiveFileContribution(state, replacement, firstPath);
  assert.deepStrictEqual(state, {
    ...initial, ...second, recent: {},
    archive: { ...second, files: { [firstPath]: secondSnapshot } },
  });
});

test("a partial legacy ledger requests a reset without subtracting global usage or recent calls", () => {
  const state = structuredClone(initial);
  archiveFileContribution(state, { ...cursor, ...structuredClone(first) }, firstPath);
  archiveFileContribution(state, file(second), secondPath);
  assert.deepStrictEqual(state.archive?.files?.[firstPath], first);
  assert.equal(revokeArchivedFile(state, firstPath), "legacy_reset");
  assert.deepStrictEqual(state, { ...initial, archive: secondArchive });
  assert.equal(revokeArchivedFile(state, firstPath), "none");
  assert.deepStrictEqual(state, { ...initial, archive: secondArchive });
});

test("empty contributions do nothing and an archive without path snapshots cannot be revoked by path", () => {
  const state = structuredClone(initial);
  archiveFileContribution(state, { ...cursor, buckets: {}, sessions: {} }, firstPath);
  assert.deepStrictEqual(state, initial);
  archiveFileContribution(state, file(first));
  assert.equal(revokeArchivedFile(state, firstPath), "none");
  assert.deepStrictEqual(state, { ...initial, archive: first });
});

const fixedNow = new Date(2025, 0, 22, 9, 30, 0, 250).getTime();
const cutoffMs = new Date(2025, 0, 15, 9, 30, 0, 250).getTime();
const previousHour = "2025-01-15T08\u0001agent\u0001model\u0001acme";
const cutoffHour = "2025-01-15T09\u0001agent\u0001model\u0001acme";
const nextHour = "2025-01-15T10\u0001agent\u0001model\u0001acme";
const expiredSession = { ...first.sessions[sessionKey], s: cutoffMs - 60_000, e: cutoffMs - 1 };
const boundarySession = { ...second.sessions[sessionKey], s: cutoffMs - 60_000, e: cutoffMs };
const unknownEnd = { ...live.sessions[sessionKey], s: 0, e: 0 };
const agyHour = "2025-01-15T08\u0001agy\u0001model\u0001acme";
const expiredAgy: AgyConversationArchive = {
  archived: true, keys: ["synthetic-key"],
  buckets: { [agyHour]: first.buckets[bucketKey] },
  session: expiredSession,
};

function withAgy(conversation: AgyConversationArchive): ScanState {
  const state = structuredClone(initial);
  state.agy = { sample: structuredClone(conversation) };
  Object.assign(state.buckets, structuredClone(conversation.buckets));
  if (conversation.session) state.sessions["agy\u0001sample"] = structuredClone(conversation.session);
  return state;
}

test("the same three-day-old archive expires with one day of retention but survives seven", () => {
  const end = new Date(2025, 0, 19, 9, 30, 0, 250).getTime();
  const records = {
    buckets: { "2025-01-19T09\u0001agent\u0001model\u0001acme": first.buckets[bucketKey] },
    sessions: { [sessionKey]: { ...first.sessions[sessionKey], s: end - 60_000, e: end } },
  };
  const batch: ScanState = { ...initial, ...records, recent: {} };
  archiveFileContribution(batch, file(records), firstPath);
  const oneDay = structuredClone(batch);
  const sevenDays = structuredClone(batch);

  pruneArchivedHistoryAt(oneDay, 1, fixedNow);
  pruneArchivedHistoryAt(sevenDays, 7, fixedNow);
  assert.deepStrictEqual(oneDay, { ...initial, buckets: {}, sessions: {}, recent: {} });
  assert.deepStrictEqual(sevenDays, batch);
});

function assertPrunedTwice(state: ScanState, expected: ScanState) {
  pruneArchivedHistoryAt(state, 7, fixedNow);
  assert.deepStrictEqual(state, expected);
  pruneArchivedHistoryAt(state, 7, fixedNow);
  assert.deepStrictEqual(state, expected);
}

test("default, disabled and non-finite retention leave both archive types untouched", () => {
  assert.equal(DEFAULT_ARCHIVE_RETENTION_DAYS, 0);
  const before = withAgy(expiredAgy);
  archiveFileContribution(before, file(first), firstPath);
  for (const days of [DEFAULT_ARCHIVE_RETENTION_DAYS, -1, NaN, Infinity, -Infinity]) {
    const state = structuredClone(before);
    pruneArchivedHistoryAt(state, days, fixedNow);
    assert.deepStrictEqual(state, before, `retention days: ${days}`);
  }
});

test("local cutoff hour and exact session end survive while older snapshot fields are removed", () => {
  const oldBuckets = { [previousHour]: first.buckets[bucketKey] };
  const oldSessions = { "agent\u0001expired": expiredSession };
  const buckets = { [cutoffHour]: second.buckets[bucketKey], [nextHour]: live.buckets[bucketKey] };
  const sessions = {
    [sessionKey]: boundarySession,
    "agent\u0001later": { ...live.sessions[sessionKey], s: cutoffMs, e: cutoffMs + 1 },
    "agent\u0001unknown": unknownEnd,
  };
  const state = structuredClone({
    ...initial, buckets: { ...oldBuckets, ...buckets }, sessions: { ...oldSessions, ...sessions },
  });
  archiveFileContribution(state, file({ buckets: oldBuckets, sessions }), firstPath);
  archiveFileContribution(state, file({ buckets, sessions: oldSessions }), secondPath);
  assertPrunedTwice(state, {
    ...initial, buckets, sessions,
    archive: {
      buckets, sessions,
      files: {
        [firstPath]: { sessions, ledgerFrom0: true },
        [secondPath]: { buckets, ledgerFrom0: true },
      },
    },
  });
});

test("expired file shares are subtracted once, preserving live usage, billed tuples and file ledger", () => {
  const state = structuredClone(initial);
  state.files[liveCall.f] = file(live);
  archiveFileContribution(state, file(first), firstPath);
  archiveFileContribution(state, file(second), secondPath);
  assertPrunedTwice(state, { ...initial, ...live, files: { [liveCall.f]: file(live) } });
});

test("the last expired snapshot removes the files map but not unexpired pathless history", () => {
  const retained = { buckets: { [cutoffHour]: live.buckets[bucketKey] }, sessions: {} };
  const state = structuredClone(initial);
  state.buckets[cutoffHour] = structuredClone(live.buckets[bucketKey]);
  archiveFileContribution(state, file(first), firstPath);
  archiveFileContribution(state, file(retained));
  assertPrunedTwice(state, {
    ...initial, ...secondAndLive, buckets: { ...secondAndLive.buckets, ...retained.buckets }, archive: retained,
  });
});

test("AGY keeps the entire conversation if its session or any bucket is still current", () => {
  const mixedHours = {
    ...expiredAgy.buckets,
    "2025-01-15T09\u0001agy\u0001model\u0001acme": second.buckets[bucketKey],
    "2025-01-15T07\u0001agy\u0001model\u0001acme": live.buckets[bucketKey],
  };
  for (const conversation of [
    { ...expiredAgy, session: boundarySession },
    { ...expiredAgy, session: unknownEnd },
    { ...expiredAgy, buckets: mixedHours },
  ]) {
    const state = withAgy(conversation);
    assertPrunedTwice(state, structuredClone(state));
  }
});

test("expired AGY shares are removed without pruning a live conversation in the same old bucket", () => {
  const retained = withAgy({
    keys: ["live-key"], buckets: { [agyHour]: second.buckets[bucketKey] }, session: second.sessions[sessionKey],
  });
  const state = structuredClone(retained);
  state.agy!.expired = structuredClone(expiredAgy);
  state.buckets[agyHour] = structuredClone(bothArchived.buckets[bucketKey]);
  state.sessions["agy\u0001expired"] = structuredClone(expiredSession);
  assertPrunedTwice(state, retained);
});

test("fully expired AGY entries release their keys and the empty AGY map", () => {
  const expired: AgyConversationArchive[] = [
    expiredAgy,
    { archived: true, buckets: expiredAgy.buckets },
    { archived: true, buckets: {}, session: expiredSession },
  ];
  for (const conversation of expired) assertPrunedTwice(withAgy(conversation), initial);
});
