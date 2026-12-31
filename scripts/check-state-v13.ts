import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import { appendFile, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scanCodexFile } from "../server/scan/codex";
import {
  addBucket,
  applySession,
  archiveFileContribution,
  bucketKey,
  emptyState,
  loadState,
  mergeBuckets,
  mergeSessionEntry,
  recordCall,
  saveState,
  STATE_VERSION,
  type CallRecord,
  type FileState,
  type ScanState,
  type SessionEntry,
} from "../server/scan/state";
import { validateV13 } from "../server/scan/validate-v13";

const ENV_KEYS = [
  "HOME",
  "PASEO_HOME",
  "CLAUDE_CONFIG_DIR",
  "CODEX_HOME",
  "CODEBUDDY_CONFIG_DIR",
  "XDG_DATA_HOME",
  "PI_CODING_AGENT_DIR",
  "PI_CODING_AGENT_SESSION_DIR",
];
const canonical = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const requestTotal = (buckets: ScanState["buckets"]): number =>
  Object.values(buckets).reduce((sum, bucket) => sum + bucket.r, 0);
const sessionTotal = (sessions: Record<string, SessionEntry>): number =>
  Object.values(sessions).reduce((sum, session) => sum + session.r, 0);
const SESSION_KEYS = ["agy\u0001conv-1", "claude\u0001sess-archived", "claude\u0001sess-live", "codex\u0001sess-codex-live"];

function isolateEnv(root: string): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    process.env[key] = join(root, key.toLowerCase());
  }
  return () => {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

function syntheticState(): ScanState {
  const state = emptyState();
  state.meta = { lastScanAt: 1_771_000_000_000, scanError: null };
  addBucket(state.buckets, "2026-02-15T09", "claude", "claude-sonnet-4-6", "acme-project", {
    r: 2,
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 1_000,
    cost: 3.5,
    credits: 0.25,
  });
  addBucket(state.buckets, "2026-02-15T08", "codex", "gpt-5-5", "beta-project", {
    r: 1,
    i: 500_000,
    o: 100_000,
    cost: 0,
  });
  applySession(state.sessions, "claude", "sess-live", {
    t: 1_771_000_000_000,
    r: 2,
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 1_000,
    cost: 3.5,
    credits: 0.25,
    p: "acme-project",
    model: "claude-sonnet-4-6",
    title: "Synthetic live session",
  });
  applySession(state.sessions, "codex", "sess-codex-live", {
    t: 1_771_000_000_000,
    r: 1,
    i: 500_000,
    o: 100_000,
    cost: 0,
    p: "beta-project",
    model: "gpt-5-5",
    title: "Synthetic codex session",
  });
  const record: CallRecord = {
    t: 1_771_000_000_000,
    m: "claude-sonnet-4-6",
    p: "acme-project",
    s: "sess-live",
    i: 1_000_000,
    o: 200_000,
    cr: 4_000_000,
    cw: 500_000,
    rz: 1_000,
    cost: 3.5,
    credits: 0.25,
  };
  recordCall(state, "claude", record);
  state.files["/synthetic/live.jsonl"] = {
    offset: 100,
    size: 100,
    mtimeMs: 1_770_000_000_000,
    project: "acme-project",
    model: "claude-sonnet-4-6",
    session: "sess-live",
    sessionTitle: "Synthetic live session",
    ledgerFrom0: true,
  };
  state.opencode = { watermark: 42, lastId: "msg-1", legacyWatermark: 7, legacyLastId: "old-1", seen: ["a", "b"] };
  state.pi = { seen: ["entry-1@1700000000000"] };

  const archivedBuckets: ScanState["buckets"] = {};
  addBucket(archivedBuckets, "2026-01-02T03", "claude", "claude-sonnet-4-6", "acme-project", {
    r: 1,
    i: 10_000,
    o: 1_000,
    cost: 0.5,
  });
  const archivedSessions: Record<string, SessionEntry> = {};
  applySession(archivedSessions, "claude", "sess-archived", {
    t: 1_767_000_000_000,
    r: 1,
    i: 10_000,
    o: 1_000,
    cost: 0.5,
    p: "acme-project",
    model: "claude-sonnet-4-6",
    title: "Synthetic archived session",
  });
  const archivedFile: FileState = {
    offset: 128,
    size: 128,
    mtimeMs: 1_770_000_000_000,
    buckets: archivedBuckets,
    sessions: archivedSessions,
    ledgerFrom0: true,
  };
  archiveFileContribution(state, archivedFile, "/synthetic/archived.jsonl");
  mergeBuckets(state.buckets, archivedBuckets, 1);
  mergeSessionEntry(state.sessions, "claude\u0001sess-archived", archivedSessions["claude\u0001sess-archived"]!, 1);

  const agyBuckets: ScanState["buckets"] = {};
  addBucket(agyBuckets, "2026-01-03T04", "agy", "gpt-5-5", "acme-project", {
    r: 1,
    i: 20_000,
    o: 2_000,
    cost: 0,
  });
  const agySession: SessionEntry = {
    s: 1_768_000_000_000,
    e: 1_768_000_060_000,
    r: 1,
    i: 20_000,
    o: 2_000,
    cr: 0,
    cw: 0,
    rz: 0,
    cost: 0,
    credits: 0,
    p: "acme-project",
    title: "Synthetic agy session",
    models: { "gpt-5-5": [20_000, 2_000, 0, 0] },
  };
  state.agy = { "conv-1": { buckets: agyBuckets, session: agySession, keys: ["k1"], archived: true } };
  mergeBuckets(state.buckets, agyBuckets, 1);
  mergeSessionEntry(state.sessions, "agy\u0001conv-1", agySession, 1);

  const hostBuckets: ScanState["buckets"] = {};
  addBucket(hostBuckets, "2026-02-15T10", "codex", "gpt-5-5", "remote-project", {
    r: 1,
    i: 200_000,
    cost: 0,
  });
  const hostSessions: Record<string, SessionEntry> = {};
  applySession(hostSessions, "codex", "sess-remote", {
    t: 1_771_000_100_000,
    r: 1,
    i: 200_000,
    cost: 0,
    p: "remote-project",
    model: "gpt-5-5",
    title: "Synthetic remote session",
  });
  state.hosts["lab-1"] = {
    target: "lab-1",
    buckets: hostBuckets,
    recent: {
      codex: [
        {
          t: 1_771_000_100_000,
          m: "gpt-5-5",
          p: "remote-project",
          s: "sess-remote",
          i: 200_000,
          o: 0,
          cr: 0,
          cw: 0,
          rz: 0,
          cost: 0,
          credits: 0,
        },
      ],
    },
    sessions: hostSessions,
    lastPullAt: 1_771_000_200_000,
    lastAttemptAt: 1_771_000_200_000,
    lastError: null,
    node: "lab-node",
    generatedAt: 1_771_000_200_000,
  };
  return state;
}

async function main(): Promise<void> {
  assert.equal(STATE_VERSION, 13, "STATE_VERSION moved past v13; storage changes must migrate scripts/check-state-v13.ts");
  const root = await mkdtemp(join(tmpdir(), "agent-usage-state-v13-"));
  const restoreEnv = isolateEnv(root);
  try {
    const dir = join(root, "state");
    const stateFile = join(dir, "state.json");
    const backupFile = join(root, "state.backup.json");
    const original = syntheticState();
    await saveState(dir, original);
    assert.equal((await readdir(dir)).includes("state.json"), true);
    assert.deepEqual(
      (await readdir(dir)).filter((name) => name.includes(".tmp")),
      [],
      "initial save must not leave temp files",
    );

    const assertAnchors = (state: ScanState, context: string): void => {
      assert.equal(requestTotal(state.buckets), 5, `${context}: local total = active 3 + file archive 1 + agy archive 1`);
      assert.equal(
        requestTotal(state.buckets) -
          requestTotal(state.archive?.buckets ?? {}) -
          requestTotal(state.agy?.["conv-1"]?.buckets ?? {}),
        3,
        `${context}: active local requests must stay 3`,
      );
      assert.equal(requestTotal(state.hosts["lab-1"]?.buckets ?? {}), 1, `${context}: remote total must stay 1`);
      assert.equal(requestTotal(state.archive?.buckets ?? {}), 1, `${context}: file archive ledger must stay 1`);
      assert.equal(requestTotal(state.agy?.["conv-1"]?.buckets ?? {}), 1, `${context}: agy archive ledger must stay 1`);
      assert.equal(sessionTotal(state.sessions), 5, `${context}: session total must stay 5 without loss or duplication`);
      assert.deepEqual(Object.keys(state.sessions).sort(), SESSION_KEYS, `${context}: session keys must stay unique`);
      assert.deepEqual(
        SESSION_KEYS.map((key) => state.sessions[key]?.r),
        [1, 1, 2, 1],
        `${context}: session request counts must stay exact`,
      );
      assert.equal(state.archive?.files?.["/synthetic/archived.jsonl"]?.ledgerFrom0, true, `${context}: archive file marker must survive`);
      assert.equal(
        state.archive?.files?.["/synthetic/archived.jsonl"]?.sessions?.["claude\u0001sess-archived"]?.r,
        1,
        `${context}: archived file session must stay 1`,
      );
      assert.equal(state.agy?.["conv-1"]?.session?.r, 1, `${context}: agy session must stay 1`);
      assert.equal(state.agy?.["conv-1"]?.keys?.[0], "k1", `${context}: agy dedup ledger must survive`);
      assert.equal(state.hosts["lab-1"]?.sessions["codex\u0001sess-remote"]?.r, 1, `${context}: remote session must stay 1`);
    };

    const beforeValidation = canonical(original);
    validateV13(original);
    assert.deepEqual(canonical(original), beforeValidation, "validateV13 must not mutate its input");

    const loaded = await loadState(dir);
    assert.deepEqual(canonical(loaded), canonical(original));
    assert.equal(loaded.version, 13);
    assertAnchors(loaded, "initial load");
    assert.equal(loaded.agy?.["conv-1"]?.archived, true);
    await copyFile(stateFile, backupFile);

    const validText = await readFile(stateFile, "utf8");
    const backupBytes = await readFile(backupFile);
    const validDraft = JSON.parse(validText) as any;
    const firstBucketKey = Object.keys(validDraft.buckets)[0]!;
    const firstSessionKey = Object.keys(validDraft.sessions)[0]!;
    const firstFileKey = Object.keys(validDraft.files)[0]!;

    const assertDesensitized = (error: unknown): boolean => {
      assert.ok(error instanceof Error, "rejection must be an Error");
      assert.equal(error.message.includes("/synthetic/"), false, "error must not echo state paths");
      assert.equal(error.message.includes(root), false, "error must not echo the state directory");
      return true;
    };

    const draftWithBucketKey = (key: string): any => {
      const draft = JSON.parse(validText) as any;
      const bucket = draft.buckets[firstBucketKey];
      delete draft.buckets[firstBucketKey];
      draft.buckets[key] = bucket;
      return draft;
    };
    const zeroLength = JSON.parse(validText) as any;
    zeroLength.files[firstFileKey].offset = 0;
    zeroLength.files[firstFileKey].size = 0;
    zeroLength.files[firstFileKey].mtimeMs = 1_770_000_000_000.5;
    validateV13(zeroLength);
    const fractionalMtime = JSON.parse(validText) as any;
    fractionalMtime.files[firstFileKey].mtimeMs = 1_770_000_000_000.25;
    validateV13(fractionalMtime);
    for (const hour of ["2000-02-29T23", "2024-02-29T00", "2026-01-01T00", "2026-12-31T23"]) {
      validateV13(draftWithBucketKey([hour, "claude", "claude-sonnet-4-6", "acme-project"].join("\u0001")));
    }
    validateV13(draftWithBucketKey(["2026-01-01T00", "claude", "model-x", ""].join("\u0001")));
    for (const hour of [
      "1900-02-29T00",
      "2025-02-29T00",
      "2026-04-31T00",
      "2026-00-10T00",
      "2026-13-01T00",
      "2026-01-00T00",
      "2026-01-01T24",
      "2026-01-01T99",
      "2026-01-01 00",
      "2026/01/01T00",
      "2026-01-01T0a",
      "2026-1-01T00",
      "2026-01-01T000",
      "2026-01-01",
    ]) {
      assert.throws(
        () => validateV13(draftWithBucketKey([hour, "claude", "claude-sonnet-4-6", "acme-project"].join("\u0001"))),
        assertDesensitized,
        `invalid hour key must be rejected: ${hour}`,
      );
    }
    for (const key of [
      ["2026-01-01T00", "claude", "model-x"].join("\u0001"),
      ["2026-01-01T00", "claude", "model-x", "acme-project", "extra"].join("\u0001"),
      ["2026-01-01T00", "", "model-x", "acme-project"].join("\u0001"),
    ]) {
      assert.throws(() => validateV13(draftWithBucketKey(key)), assertDesensitized, "invalid bucket key separator must be rejected");
    }

    const verifyBadState = async (label: string, badText: string, refuseWrite: boolean): Promise<void> => {
      await writeFile(stateFile, badText);
      const badBytes = await readFile(stateFile);
      let parsedBad: unknown;
      let parsed = false;
      try {
        parsedBad = JSON.parse(badText);
        parsed = true;
      } catch {
        parsed = false;
      }
      if (parsed) {
        assert.throws(() => validateV13(parsedBad), assertDesensitized, `${label}: validateV13 must reject`);
      }

      await assert.rejects(() => loadState(dir), assertDesensitized, `${label}: load must reject unreadable state`);
      assert.equal((await readFile(stateFile)).equals(badBytes), true, `${label}: load must not rewrite disk`);
      assert.deepEqual(
        (await readdir(dir)).filter((name) => name.includes(".tmp")),
        [],
        `${label}: read must not leave temp files`,
      );
      if (refuseWrite) {
        await assert.rejects(
          () => saveState(dir, emptyState()),
          assertDesensitized,
          `${label}: write must be refused while the existing state cannot be read`,
        );
        assert.equal((await readFile(stateFile)).equals(badBytes), true, `${label}: refused save must leave state unchanged`);
      }
      assert.equal((await readFile(backupFile)).equals(backupBytes), true, `${label}: backup bytes must remain unchanged`);

      await copyFile(backupFile, stateFile);
      const restored = await loadState(dir);
      assert.deepEqual(canonical(restored), canonical(original), `${label}: backup restore must match original v13 state`);
      assertAnchors(restored, `${label} restore`);
      assert.equal((await readFile(backupFile)).equals(backupBytes), true, `${label}: backup bytes must stay unchanged`);
    };

    const rawDir = join(root, "raw-v13");
    await mkdir(rawDir, { recursive: true, mode: 0o700 });
    await writeFile(join(rawDir, "state.json"), backupBytes, { mode: 0o600 });
    const rawLoaded = await loadState(rawDir);
    assert.deepEqual(canonical(rawLoaded), canonical(original), "raw v13 backup restore must be lossless");
    assertAnchors(rawLoaded, "raw v13 restore");
    await assert.rejects(
      () => saveState(rawDir, rawLoaded),
      assertDesensitized,
      "legacy v13 without a write fence must stay read-only",
    );
    assert.equal(
      (await readFile(join(rawDir, "state.json"))).equals(backupBytes),
      true,
      "read-only legacy v13 must keep its original bytes",
    );

    const rawBadDir = join(root, "raw-v13-bad");
    await mkdir(rawBadDir, { recursive: true, mode: 0o700 });
    const rawBadText = JSON.stringify({ ...validDraft, buckets: [] });
    await writeFile(join(rawBadDir, "state.json"), rawBadText, { mode: 0o600 });
    const rawBadBytes = Buffer.from(rawBadText, "utf8");
    await assert.rejects(() => loadState(rawBadDir), assertDesensitized, "raw legacy v13 corruption must reject");
    await assert.rejects(
      () => saveState(rawBadDir, emptyState()),
      assertDesensitized,
      "raw legacy v13 corruption must not be overwritten",
    );
    assert.equal(
      (await readFile(join(rawBadDir, "state.json"))).equals(rawBadBytes),
      true,
      "raw legacy v13 corruption must remain byte-identical",
    );

    const badCases: Array<[string, string]> = [];
    const addBad = (label: string, change: (draft: any) => void): void => {
      const draft = JSON.parse(validText) as any;
      change(draft);
      badCases.push([label, JSON.stringify(draft)]);
    };

    addBad("version-12", (draft) => {
      draft.version = 12;
    });
    addBad("version-14", (draft) => {
      draft.version = 14;
    });
    badCases.push(["corrupt-json", '{"version":13,"buckets":']);
    badCases.push(["empty-json", ""]);
    badCases.push(["top-level-array", "[]"]);
    badCases.push(["top-level-null", "null"]);
    badCases.push(["top-level-string", '"state"']);
    for (const key of ["version", "buckets", "sessions", "files", "recent", "opencode", "pi", "hosts", "meta"]) {
      addBad(`missing-top-${key}`, (draft) => {
        delete draft[key];
      });
    }
    addBad("unknown-top-level", (draft) => {
      draft.extra = {};
    });
    addBad("buckets-array", (draft) => {
      draft.buckets = [];
    });
    addBad("sessions-null", (draft) => {
      draft.sessions = null;
    });
    addBad("files-string", (draft) => {
      draft.files = "files";
    });
    addBad("recent-array", (draft) => {
      draft.recent = [];
    });
    addBad("opencode-array", (draft) => {
      draft.opencode = [];
    });
    addBad("pi-array", (draft) => {
      draft.pi = [];
    });
    addBad("hosts-array", (draft) => {
      draft.hosts = [];
    });
    addBad("meta-array", (draft) => {
      draft.meta = [];
    });

    addBad("bucket-missing-r", (draft) => {
      delete draft.buckets[firstBucketKey].r;
    });
    addBad("bucket-bad-cost", (draft) => {
      draft.buckets[firstBucketKey].cost = "3.5";
    });
    addBad("bucket-null-entry", (draft) => {
      draft.buckets[firstBucketKey] = null;
    });
    addBad("bucket-bad-key", (draft) => {
      const bucket = draft.buckets[firstBucketKey];
      delete draft.buckets[firstBucketKey];
      draft.buckets["broken-key"] = bucket;
    });
    addBad("bucket-bad-hour", (draft) => {
      const bucket = draft.buckets[firstBucketKey];
      delete draft.buckets[firstBucketKey];
      draft.buckets[["not-a-date", "claude", "model", "project"].join("\u0001")] = bucket;
    });
    addBad("bucket-bad-bt", (draft) => {
      draft.buckets[firstBucketKey].bt = [1, 2, 3];
    });
    addBad("bucket-bad-bt-type", (draft) => {
      draft.buckets[firstBucketKey].bt = [1, 2, 3, "4"];
    });

    addBad("session-missing-p", (draft) => {
      delete draft.sessions[firstSessionKey].p;
    });
    addBad("session-bad-key", (draft) => {
      const session = draft.sessions[firstSessionKey];
      delete draft.sessions[firstSessionKey];
      draft.sessions["no-separator"] = session;
    });
    addBad("session-bad-models", (draft) => {
      draft.sessions[firstSessionKey].models = { "claude-sonnet-4-6": [1, 2, 3] };
    });
    addBad("session-bad-bt", (draft) => {
      draft.sessions[firstSessionKey].bt = { "claude-sonnet-4-6": [1, 2, 3, 4, 5] };
    });
    addBad("session-bad-title", (draft) => {
      draft.sessions[firstSessionKey].title = 7;
    });
    addBad("session-bad-cost", (draft) => {
      draft.sessions[firstSessionKey].cost = "3.5";
    });
    addBad("session-null-entry", (draft) => {
      draft.sessions[firstSessionKey] = null;
    });

    addBad("file-missing-offset", (draft) => {
      delete draft.files[firstFileKey].offset;
    });
    addBad("file-bad-size", (draft) => {
      draft.files[firstFileKey].size = "100";
    });
    addBad("file-negative-offset", (draft) => {
      draft.files[firstFileKey].offset = -1;
    });
    addBad("file-negative-size", (draft) => {
      draft.files[firstFileKey].size = -1;
    });
    addBad("file-fractional-offset", (draft) => {
      draft.files[firstFileKey].offset = 99.5;
    });
    addBad("file-fractional-size", (draft) => {
      draft.files[firstFileKey].size = 100.5;
    });
    addBad("file-offset-past-size", (draft) => {
      draft.files[firstFileKey].offset = 101;
    });
    addBad("file-unsafe-integer-offset", (draft) => {
      draft.files[firstFileKey].offset = Number.MAX_SAFE_INTEGER + 1;
    });
    addBad("file-unsafe-integer-size", (draft) => {
      draft.files[firstFileKey].size = Number.MAX_SAFE_INTEGER + 1;
    });
    addBad("file-bad-ledger", (draft) => {
      draft.files[firstFileKey].ledgerFrom0 = "true";
    });
    addBad("file-bad-codex-fork", (draft) => {
      draft.files[firstFileKey].codexFork = { forked: true };
    });
    addBad("file-bad-totals", (draft) => {
      draft.files[firstFileKey].totals = [1, 2, 3, 4, 5];
    });
    addBad("file-bad-recent", (draft) => {
      draft.files[firstFileKey].recent = [{ id: "msg-1" }];
    });
    addBad("file-bad-buckets", (draft) => {
      draft.files[firstFileKey].buckets = { [firstBucketKey]: { r: 1 } };
    });
    addBad("file-bad-sessions", (draft) => {
      draft.files[firstFileKey].sessions = [];
    });

    addBad("archive-missing-buckets", (draft) => {
      delete draft.archive.buckets;
    });
    addBad("archive-missing-sessions", (draft) => {
      delete draft.archive.sessions;
    });
    addBad("archive-files-empty-entry", (draft) => {
      draft.archive.files["/synthetic/bad.jsonl"] = {};
    });
    addBad("archive-files-bad-buckets", (draft) => {
      draft.archive.files["/synthetic/bad.jsonl"] = { buckets: [] };
    });
    addBad("archive-files-bad-ledger", (draft) => {
      draft.archive.files["/synthetic/bad.jsonl"] = { buckets: {}, ledgerFrom0: "yes" };
    });

    addBad("agy-missing-buckets", (draft) => {
      delete draft.agy["conv-1"].buckets;
    });
    addBad("agy-bad-archived", (draft) => {
      draft.agy["conv-1"].archived = false;
    });
    addBad("agy-bad-keys", (draft) => {
      draft.agy["conv-1"].keys = ["k1", 2];
    });
    addBad("agy-bad-session", (draft) => {
      draft.agy["conv-1"].session = {};
    });
    addBad("agy-null-entry", (draft) => {
      draft.agy["conv-1"] = null;
    });

    addBad("opencode-missing-watermark", (draft) => {
      delete draft.opencode.watermark;
    });
    addBad("opencode-bad-watermark", (draft) => {
      draft.opencode.watermark = "42";
    });
    addBad("opencode-bad-lastId", (draft) => {
      draft.opencode.lastId = 5;
    });
    addBad("opencode-bad-seen", (draft) => {
      draft.opencode.seen = ["a", 2];
    });
    addBad("opencode-bad-legacy-watermark", (draft) => {
      draft.opencode.legacyWatermark = "7";
    });
    addBad("opencode-bad-legacy-last-id", (draft) => {
      draft.opencode.legacyLastId = [];
    });

    addBad("pi-missing-seen", (draft) => {
      delete draft.pi.seen;
    });
    addBad("pi-bad-seen", (draft) => {
      draft.pi.seen = [1];
    });

    addBad("host-missing-sessions", (draft) => {
      delete draft.hosts["lab-1"].sessions;
    });
    addBad("host-bad-buckets", (draft) => {
      draft.hosts["lab-1"].buckets = null;
    });
    addBad("host-bad-recent", (draft) => {
      draft.hosts["lab-1"].recent.codex[0].cost = "0";
    });
    addBad("host-bad-recent-container", (draft) => {
      draft.hosts["lab-1"].recent.codex = {};
    });
    addBad("host-bad-lastPullAt", (draft) => {
      draft.hosts["lab-1"].lastPullAt = "now";
    });
    addBad("host-unknown-field", (draft) => {
      draft.hosts["lab-1"].extra = 1;
    });

    addBad("meta-missing-scanError", (draft) => {
      delete draft.meta.scanError;
    });
    addBad("meta-bad-lastScanAt", (draft) => {
      draft.meta.lastScanAt = "today";
    });
    addBad("meta-unknown-field", (draft) => {
      draft.meta.extra = 1;
    });

    addBad("recent-missing-credits", (draft) => {
      delete draft.recent.claude[0].credits;
    });
    addBad("recent-bad-record", (draft) => {
      draft.recent.claude[0] = "x";
    });
    addBad("recent-bad-container", (draft) => {
      draft.recent.claude = {};
    });

    const REFUSE_WRITE = new Set([
      "version-12",
      "version-14",
      "corrupt-json",
      "missing-top-buckets",
      "bucket-bad-key",
      "session-bad-models",
      "file-bad-ledger",
      "archive-missing-sessions",
      "agy-bad-keys",
      "opencode-bad-watermark",
      "host-bad-recent",
      "meta-bad-lastScanAt",
      "recent-missing-credits",
    ]);
    for (const [label, badText] of badCases) {
      await verifyBadState(label, badText, REFUSE_WRITE.has(label));
    }

    const restoredAfterBad = await loadState(dir);
    assert.deepEqual(canonical(restoredAfterBad), canonical(original), "restored state must match original after bad cases");
    assertAnchors(restoredAfterBad, "restored after bad cases");
    await saveState(dir, restoredAfterBad);
    assert.equal(
      (await readFile(stateFile)).equals(backupBytes),
      true,
      "saving restored state must not alter committed bytes",
    );
    await saveState(dir, restoredAfterBad);
    assert.equal(
      (await readFile(stateFile)).equals(backupBytes),
      true,
      "repeated save of restored state must be idempotent",
    );

    const roundTripDir = join(root, "round-trip");
    await saveState(roundTripDir, restoredAfterBad);
    const firstRoundTripSave = await readFile(join(roundTripDir, "state.json"));
    const roundTripped = await loadState(roundTripDir);
    assert.deepEqual(
      canonical(roundTripped),
      canonical(restoredAfterBad),
      "restored state must round-trip without loss or duplication",
    );
    assertAnchors(roundTripped, "restored round-trip");
    await saveState(roundTripDir, roundTripped);
    assert.equal(
      (await readFile(join(roundTripDir, "state.json"))).equals(firstRoundTripSave),
      true,
      "round-trip save must be idempotent",
    );
    assert.equal((await readFile(backupFile)).equals(backupBytes), true, "backup bytes must remain unchanged");

    const legacyBucketKey = bucketKey("2026-01-01T00", "claude", "claude-sonnet-4-6", "acme-project");
    const legacyState: Record<string, unknown> = {
      version: 13,
      buckets: {
        [legacyBucketKey]: { r: 2, i: 10, o: 2, cr: 3, cw: 4, rz: 1, cost: 9.99, credits: 0 },
      },
      sessions: {
        "claude\u0001sess-old": {
          s: 1,
          e: 2,
          r: 1,
          i: 10,
          o: 2,
          cr: 3,
          cw: 4,
          rz: 1,
          cost: 9.99,
          credits: 0,
          p: "acme-project",
        },
      },
      files: {
        "/synthetic/claude-old.jsonl": {
          offset: 64,
          size: 64,
          mtimeMs: 1_700_000_000_000,
          sessionTitle: "Old synthetic session",
          recent: [
            {
              id: "msg-old",
              d: "2026-01-01T00",
              m: "claude-sonnet-4-6",
              p: "acme-project",
              i: 10,
              o: 2,
              cr: 3,
              cw: 4,
              rz: 1,
            },
          ],
        },
        "/synthetic/codex-old.jsonl": {
          offset: 128,
          size: 128,
          mtimeMs: 1_700_000_000_001.5,
          project: "acme-project",
          model: "gpt-5-5",
          session: "sess-codex-old",
          codexFork: { forked: true, point: null, baselineDone: false, firstTs: 1_700_000_000_000 },
          totals: [1, 2, 3, 4, 5, 6],
        },
      },
      recent: {
        claude: [
          {
            t: 1,
            m: "claude-sonnet-4-6",
            p: "acme-project",
            s: "sess-old",
            i: 10,
            o: 2,
            cr: 3,
            cw: 4,
            rz: 1,
            cost: 0,
            credits: 0,
            id: "msg-old",
          },
        ],
      },
      opencode: { watermark: 5, lastId: "msg-old" },
      pi: { seen: ["entry-old@1700000000000"] },
      hosts: {
        "old-host": {
          target: "old-host",
          buckets: {},
          recent: {},
          sessions: {},
          lastPullAt: null,
          lastAttemptAt: null,
          lastError: null,
          node: null,
          generatedAt: null,
        },
      },
      meta: { lastScanAt: null, scanError: null },
    };
    validateV13(legacyState);
    const rawLegacyDir = join(root, "legacy-raw");
    await mkdir(rawLegacyDir, { recursive: true, mode: 0o700 });
    const rawLegacyText = JSON.stringify(legacyState);
    await writeFile(join(rawLegacyDir, "state.json"), rawLegacyText, { mode: 0o600 });
    const rawLegacyLoaded = await loadState(rawLegacyDir);
    assert.deepEqual(
      canonical(rawLegacyLoaded),
      canonical(legacyState),
      "raw legacy v13 without a manifest must load without defaults injected",
    );
    await assert.rejects(
      () => saveState(rawLegacyDir, rawLegacyLoaded),
      assertDesensitized,
      "raw legacy v13 without a write fence must stay read-only",
    );
    assert.equal(
      (await readFile(join(rawLegacyDir, "state.json"), "utf8")) === rawLegacyText,
      true,
      "raw legacy v13 must keep its original bytes",
    );
    const legacyDir = join(root, "legacy-optional");
    await saveState(legacyDir, legacyState as unknown as ScanState);
    const legacyLoaded = await loadState(legacyDir);
    assert.deepEqual(
      canonical(legacyLoaded),
      canonical(legacyState),
      "legacy optional-field v13 must round-trip without defaults injected",
    );
    assert.equal(requestTotal(legacyLoaded.buckets), 2, "legacy bucket total must be preserved without recomputation");
    assert.equal(sessionTotal(legacyLoaded.sessions), 1, "validator must not assume sessions sum equals buckets");
    assert.equal(legacyLoaded.buckets[legacyBucketKey]?.cost, 9.99, "stored cost must not be recomputed");
    assert.equal(legacyLoaded.buckets[legacyBucketKey]?.bt, undefined);
    assert.equal(legacyLoaded.sessions["claude\u0001sess-old"]?.models, undefined);
    assert.equal(legacyLoaded.files["/synthetic/claude-old.jsonl"]?.ledgerFrom0, undefined);
    assert.equal(legacyLoaded.opencode.legacyWatermark, undefined);
    assert.equal("archive" in legacyLoaded, false, "legacy v13 without archive must not gain an archive");
    assert.equal("agy" in legacyLoaded, false, "legacy v13 without agy must not gain an agy ledger");

    const optionalState = JSON.parse(JSON.stringify(legacyState)) as any;
    const archiveBucketKey = bucketKey("2026-01-02T00", "claude", "claude-sonnet-4-6", "acme-project");
    const agyBucketKey = bucketKey("2026-01-03T00", "agy", "gpt-5-5", "acme-project");
    const archivedSessionKey = "claude\u0001sess-arch-old";
    const archivedSession = {
      s: 1,
      e: 2,
      r: 1,
      i: 1,
      o: 1,
      cr: 0,
      cw: 0,
      rz: 0,
      cost: 0,
      credits: 0,
      p: "acme-project",
    };
    optionalState.archive = {
      buckets: { [archiveBucketKey]: { r: 1, i: 10, o: 1, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0 } },
      sessions: { [archivedSessionKey]: archivedSession },
      files: {
        "/synthetic/archived-old.jsonl": {
          buckets: { [archiveBucketKey]: { r: 1, i: 10, o: 1, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0 } },
        },
        "/synthetic/archived-session-only.jsonl": {
          sessions: { [archivedSessionKey]: archivedSession },
        },
      },
    };
    optionalState.agy = {
      "conv-old": { buckets: { [agyBucketKey]: { r: 1, i: 5, o: 1, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0 } } },
    };
    validateV13(optionalState);
    const optionalDir = join(root, "optional-archive");
    await saveState(optionalDir, optionalState as ScanState);
    const optionalLoaded = await loadState(optionalDir);
    assert.deepEqual(
      canonical(optionalLoaded),
      canonical(optionalState),
      "optional archive/agy shapes must round-trip without new fields",
    );
    assert.equal(optionalLoaded.agy?.["conv-old"]?.archived, undefined);
    assert.equal(optionalLoaded.agy?.["conv-old"]?.keys, undefined);
    assert.equal(optionalLoaded.agy?.["conv-old"]?.session, undefined);
    assert.equal(optionalLoaded.archive?.files?.["/synthetic/archived-old.jsonl"]?.ledgerFrom0, undefined);

    const codexSessionsDir = join(root, "codex-sessions");
    await mkdir(codexSessionsDir, { recursive: true });
    const codexPath = join(codexSessionsDir, "synthetic-fork.jsonl");
    const tokenEvent = (timestamp: string, ordinal: number, total: number[], last?: number[]) => ({
      timestamp,
      ordinal,
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          total_token_usage: {
            input_tokens: total[0],
            cached_input_tokens: total[1],
            cache_write_input_tokens: total[2],
            output_tokens: total[3],
            reasoning_output_tokens: total[4],
            total_tokens: total[5],
          },
          ...(last
            ? {
                last_token_usage: {
                  input_tokens: last[0],
                  cached_input_tokens: last[1],
                  cache_write_input_tokens: last[2],
                  output_tokens: last[3],
                  reasoning_output_tokens: last[4],
                  total_tokens: last[5],
                },
              }
            : {}),
        },
      },
    });
    const codexMeta = {
      timestamp: "2026-02-15T00:00:00.000Z",
      type: "session_meta",
      payload: {
        cwd: "/synthetic/codex-project",
        id: "sess-codex-fork",
        forked_from_id: "parent-session",
        forked_from_ordinal_exclusive: 2,
      },
    };
    const codexTurn = { type: "turn_context", payload: { model: "gpt-5-5" } };
    const codexEvent1 = tokenEvent("2026-02-15T00:00:01.000Z", 1, [1000, 0, 0, 500, 0, 1500]);
    const codexEvent2 = tokenEvent("2026-02-15T00:00:02.000Z", 3, [1100, 100, 0, 550, 10, 1650], [100, 20, 0, 50, 10, 150]);
    await writeFile(
      codexPath,
      [codexMeta, codexTurn, codexEvent1, codexEvent2].map((line) => JSON.stringify(line)).join("\n") + "\n",
    );

    const codexState = emptyState();
    await scanCodexFile(codexState, codexPath);
    const codexBucketKeys = Object.keys(codexState.buckets);
    assert.equal(codexBucketKeys.length, 1, "codex fork first event should land in one hour bucket");
    const codexBucketKey = codexBucketKeys[0]!;
    assert.deepEqual(codexBucketKey.split("\u0001").slice(1), ["codex", "gpt-5-5", "/synthetic/codex-project"]);
    assert.deepEqual(
      canonical(codexState.buckets[codexBucketKey]),
      canonical({ r: 1, i: 80, o: 50, cr: 20, cw: 0, rz: 10, cost: 0, credits: 0 }),
      "forked codex first event should count last_token_usage once",
    );
    assert.equal(sessionTotal(codexState.sessions), 1);
    const codexFileState = codexState.files[codexPath]!;
    assert.deepEqual(canonical(codexFileState.totals), [1100, 100, 0, 550, 10, 1650]);
    assert.deepEqual(canonical(codexFileState.codexFork), {
      forked: true,
      point: 2,
      baselineDone: true,
      firstTs: null,
    });
    assert.equal(codexFileState.offset, codexFileState.size);
    validateV13(codexState);

    const codexDir = join(root, "codex-state");
    await saveState(codexDir, codexState);
    const codexLoaded = await loadState(codexDir);
    assert.deepEqual(
      canonical(codexLoaded),
      canonical(codexState),
      "codex fork checkpoint must round-trip before continuation",
    );

    const codexEvent3 = tokenEvent("2026-02-15T00:00:30.000Z", 4, [1300, 150, 0, 650, 15, 1950]);
    await appendFile(codexPath, JSON.stringify(codexEvent3) + "\n");
    await scanCodexFile(codexLoaded, codexPath);
    assert.equal(requestTotal(codexLoaded.buckets), 2, "continued codex fork should add one request");
    assert.equal(sessionTotal(codexLoaded.sessions), 2);
    assert.deepEqual(
      canonical(codexLoaded.buckets[codexBucketKey]),
      canonical({ r: 2, i: 230, o: 150, cr: 70, cw: 0, rz: 15, cost: 0, credits: 0 }),
      "continued codex scan should add only the cumulative delta",
    );
    const codexFileAfter = codexLoaded.files[codexPath]!;
    assert.deepEqual(canonical(codexFileAfter.totals), [1300, 150, 0, 650, 15, 1950]);
    assert.deepEqual(canonical(codexFileAfter.codexFork), {
      forked: true,
      point: 2,
      baselineDone: true,
      firstTs: null,
    });
    validateV13(codexLoaded);

    await saveState(codexDir, codexLoaded);
    const codexReloaded = await loadState(codexDir);
    assert.deepEqual(
      canonical(codexReloaded),
      canonical(codexLoaded),
      "codex continuation checkpoint must round-trip",
    );
    const beforeNoChange = canonical(codexReloaded);
    const codexBytes = await readFile(join(codexDir, "state.json"));
    await scanCodexFile(codexReloaded, codexPath);
    assert.deepEqual(canonical(codexReloaded), beforeNoChange, "unchanged codex rescan must not change counts or cursors");
    await saveState(codexDir, codexReloaded);
    assert.equal(
      (await readFile(join(codexDir, "state.json"))).equals(codexBytes),
      true,
      "unchanged codex rescan and save must be idempotent",
    );
    console.log("state v13 checks passed");
  } finally {
    restoreEnv();
    await rm(root, { recursive: true, force: true });
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
