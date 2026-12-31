import assert from "node:assert/strict";
import { test } from "node:test";
import { validateV13 } from "../server/scan/validate-v13";

function sampleState(hour = "2000-02-29T23") {
  const key = [hour, "claude", "model-x", "acme-project"].join("\u0001");
  return {
    version: 13,
    buckets: {
      [key]: { r: 1, i: 20, o: 5, cr: 3, cw: 2, rz: 1, cost: 0.25, credits: 0.5, bt: [20, 5, 3, 2] },
    },
    sessions: {},
    files: { sample: { offset: 64, size: 64, mtimeMs: 123.5, ledgerFrom0: true } },
    recent: {},
    opencode: { watermark: 42, lastId: "entry-2", seen: ["entry-2", "entry-1"] },
    pi: { seen: ["entry-3"] },
    hosts: {},
    meta: { lastScanAt: null, scanError: null },
  };
}

function expectInvalid(raw: unknown, reason: string) {
  assert.throws(() => validateV13(raw), { name: "Error", message: `invalid v13 state: ${reason}` });
}

test("validateV13 preserves valid data at empty and end-of-file cursors", () => {
  for (const size of [0, 64]) {
    const state = sampleState();
    state.files.sample.offset = size;
    state.files.sample.size = size;
    const before = structuredClone(state);
    validateV13(state);
    assert.deepStrictEqual(state, before);
  }
});

test("validateV13 rejects old, future and non-numeric versions", () => {
  for (const version of [12, 14, "13"]) {
    expectInvalid({ ...sampleState(), version }, "state.version");
  }
});

test("validateV13 rejects missing, malformed and non-finite fields", () => {
  const state = sampleState();
  expectInvalid({ ...state, meta: { lastScanAt: null } }, "meta.scanError is missing");
  expectInvalid({ ...state, pi: { seen: [42] } }, "pi.seen");
  state.files.sample.mtimeMs = Number.NaN;
  expectInvalid(state, "files entry.mtimeMs");
});

test("validateV13 rejects invalid byte counts and offsets past EOF", () => {
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    const state = sampleState();
    state.files.sample.offset = value;
    expectInvalid(state, "files entry.offset");
    state.files.sample.offset = 0;
    state.files.sample.size = value;
    expectInvalid(state, "files entry.size");
  }
  const state = sampleState();
  state.files.sample.offset = state.files.sample.size + 1;
  expectInvalid(state, "files entry.offset");
});

test("validateV13 rejects impossible calendar dates and invalid bucket hours", () => {
  for (const hour of ["1900-02-29T00", "2025-02-29T00", "2026-04-31T00", "2026-13-01T00", "2026-01-01T24"]) {
    expectInvalid(sampleState(hour), "buckets has invalid key");
  }
});
