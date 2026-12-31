import "./test-isolation-gate.cjs";
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  USAGE_CUSTOM_RANGE_MAX_DAYS,
  isValidUsageCustomRange,
  usageQueryRpc,
  type UsagePart,
  type UsageViewResult,
} from "../shared/usage";
import { UsageQueryCache, queryFreshnessDeadline } from "../server/query/cache";
import { createUsageService } from "../server/service";
import { addBucket, emptyState, pluginDataDir } from "../server/scan/state";
import { openStateStore } from "../server/scan/storage";

process.env.TZ = "Asia/Shanghai";

const RealDate = Date;
let clockNow = new RealDate(2026, 1, 15, 10, 30, 0, 0).getTime();
const FixedDate = new Proxy(RealDate, {
  construct(target, args) {
    return Reflect.construct(target, args.length === 0 ? [clockNow] : args);
  },
  get(target, prop) {
    if (prop === "now") return () => clockNow;
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
globalThis.Date = FixedDate;

function checkContracts(): void {
  assert.equal(usageQueryRpc.name, "usage.query");
  assert.equal(usageQueryRpc.input.safeParse({ kind: "today" }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "today", extra: true }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "unpriced" }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "unpriced", agent: "codex" }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: [] }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["sessionStarts"] }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["totals", "totals"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", parts: ["sessions"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", agent: "codex", parts: ["sessions"] }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", agent: "codex", parts: ["agents"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", agent: "unknown", parts: ["totals"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "custom", from: "2026-02-15", to: "2026-02-14", parts: ["totals"] }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "custom", from: "2026-02-30", to: "2026-02-14", parts: ["totals"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "custom", from: "2024-02-29", to: "2024-03-01", parts: ["totals"] }).success, true);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "custom", from: "2023-02-29", to: "2023-03-01", parts: ["totals"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "custom", from: "2026-02-14", parts: ["totals"] }).success, false);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", from: "2026-02-14", to: "2026-02-15", parts: ["totals"] }).success, false);
  const longOrigin = "h".repeat(200);
  assert.equal(usageQueryRpc.input.safeParse({ kind: "view", range: "7d", origin: longOrigin, parts: ["totals"] }).success, true);

  const start = new RealDate(Date.UTC(2020, 0, 1)).getTime();
  const keyAt = (days: number): string => new RealDate(start + days * 86_400_000).toISOString().slice(0, 10);
  assert.equal(isValidUsageCustomRange(keyAt(0), keyAt(USAGE_CUSTOM_RANGE_MAX_DAYS)), true);
  assert.equal(isValidUsageCustomRange(keyAt(0), keyAt(USAGE_CUSTOM_RANGE_MAX_DAYS + 1)), false);
  assert.equal(
    usageQueryRpc.input.safeParse({ kind: "view", range: "custom", from: keyAt(0), to: keyAt(USAGE_CUSTOM_RANGE_MAX_DAYS), parts: ["totals"] }).success,
    true,
  );
  assert.equal(
    usageQueryRpc.input.safeParse({ kind: "view", range: "custom", from: keyAt(0), to: keyAt(USAGE_CUSTOM_RANGE_MAX_DAYS + 1), parts: ["totals"] }).success,
    false,
  );

  const baseView = {
    kind: "view" as const,
    generatedAt: 1,
    scanning: false,
    scanDone: 0,
    scanTotal: 0,
    scanError: null,
    firstDay: null,
    availableAgents: [],
    origins: [],
    data: {},
  };
  assert.equal(usageQueryRpc.output.safeParse(baseView).success, true);
  const missingFirstDay = usageQueryRpc.output.parse(baseView);
  assert.equal(missingFirstDay.kind === "view" && "firstDay" in missingFirstDay.data, false);
  const nullFirstDay = usageQueryRpc.output.parse({ ...baseView, data: { firstDay: null } });
  assert.equal(nullFirstDay.kind === "view" && "firstDay" in nullFirstDay.data, true);
  assert.equal(usageQueryRpc.output.safeParse({ ...baseView, data: { bogus: 1 } }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ ...baseView, data: { sessionStarts: Array<number>(24).fill(0) } }).success, true);
  assert.equal(usageQueryRpc.output.safeParse({ ...baseView, data: { sessionStarts: Array<number>(23).fill(0) } }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "view" }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "today", totalTokens: 0, scanning: false }).success, true);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "today", totalTokens: 0 }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "unpriced", unpricedModels: [] }).success, true);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "unpriced", unpricedModels: ["x"], extra: true }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ ...baseView, freshForMs: 5_000 }).success, true);
  assert.equal(usageQueryRpc.output.safeParse({ ...baseView, freshForMs: 10_001 }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ ...baseView, freshForMs: 1.5 }).success, false);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "today", totalTokens: 0, scanning: false, freshForMs: 0 }).success, true);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "unpriced", unpricedModels: [], freshForMs: 10_000 }).success, true);
  assert.equal(usageQueryRpc.output.safeParse({ kind: "unpriced", unpricedModels: [], freshForMs: -1 }).success, false);
}

function checkCache(): void {
  let now = new RealDate(2026, 1, 15, 10, 30, 0, 0).getTime();
  const cache = new UsageQueryCache({ now: () => now });
  const scope = { range: "7d" as const, enabled: "claude,codex", prices: "[]" };
  const base = cache.baseKey(scope);

  assert.notEqual(
    cache.baseKey({ range: "7d", origin: "a\u0000b", enabled: "", prices: "" }),
    cache.baseKey({ range: "7d", origin: "a", agent: "b", enabled: "", prices: "" }),
  );
  assert.notEqual(base, cache.baseKey({ ...scope, enabled: "claude" }));
  assert.notEqual(base, cache.baseKey({ ...scope, prices: "[{}]" }));
  assert.notEqual(base, cache.baseKey({ ...scope, range: "30d" }));
  assert.notEqual(base, cache.baseKey({ ...scope, origin: "lab-1" }));
  assert.notEqual(base, cache.baseKey({ ...scope, agent: "codex" }));
  assert.notEqual(
    cache.baseKey({ range: "custom", from: "2026-01-01", to: "2026-01-02", enabled: "", prices: "" }),
    cache.baseKey({ range: "custom", from: "2026-01-02", to: "2026-01-03", enabled: "", prices: "" }),
  );

  const deadline = queryFreshnessDeadline(now);
  cache.write(base, "totals", "day", { requests: 1 }, deadline);
  assert.deepEqual(cache.read(base, "totals", "day")?.value, { requests: 1 });
  assert.deepEqual(cache.read(base, "totals", "week")?.value, { requests: 1 });
  cache.write(base, "series", "day", [1], deadline);
  assert.equal(cache.read(base, "series", "week"), undefined);
  cache.write(base, "series", "week", [2], deadline);
  assert.deepEqual(cache.read(base, "series", "week")?.value, [2]);
  cache.writeToolbar(base, { firstDay: null, todayDay: false }, deadline);
  assert.deepEqual(cache.readToolbar(base), { firstDay: null, todayDay: false });
  cache.writeSlot(base, "unpriced", [], deadline);
  assert.deepEqual(cache.readSlot(base, "unpriced"), []);

  now = new RealDate(2026, 1, 15, 11, 0, 0, 0).getTime();
  assert.equal(cache.read(base, "totals", "day"), undefined);
  assert.equal(cache.readToolbar(base), undefined);

  now = new RealDate(2026, 1, 15, 10, 30, 0, 0).getTime();
  const backward = new UsageQueryCache({ now: () => now });
  const b1 = backward.baseKey(scope);
  backward.write(b1, "totals", "day", 1, queryFreshnessDeadline(now));
  now -= 1_000;
  assert.equal(backward.read(b1, "totals", "day"), undefined);
  now += 10 * 3_600_000;
  assert.equal(backward.read(b1, "totals", "day"), undefined);

  let nearClock = new RealDate(2026, 1, 15, 11, 59, 55, 0).getTime();
  const near = new UsageQueryCache({ now: () => nearClock });
  const nearBase = near.baseKey(scope);
  near.write(nearBase, "totals", "day", 5, queryFreshnessDeadline(nearClock));
  assert.equal(near.read(nearBase, "totals", "day")?.value, 5);
  nearClock = new RealDate(2026, 1, 15, 12, 0, 0, 0).getTime();
  assert.equal(near.read(nearBase, "totals", "day"), undefined);

  let crossingClock = new RealDate(2026, 1, 15, 11, 59, 59, 999).getTime();
  const crossing = new UsageQueryCache({ now: () => crossingClock });
  const crossingBase = crossing.baseKey(scope);
  const crossingDeadline = queryFreshnessDeadline(crossingClock);
  crossingClock = new RealDate(2026, 1, 15, 12, 0, 0, 1).getTime();
  crossing.write(crossingBase, "totals", "day", 6, crossingDeadline);
  assert.equal(crossing.read(crossingBase, "totals", "day"), undefined);
  assert.equal(crossing.size(), 0);

  const fixed = new RealDate(2026, 1, 15, 10, 30, 0, 0).getTime();
  const fixedDeadline = queryFreshnessDeadline(fixed);
  const bounded = new UsageQueryCache({ maxEntries: 2, now: () => fixed });
  const b2 = bounded.baseKey(scope);
  bounded.write(b2, "totals", "day", 1, fixedDeadline);
  bounded.write(b2, "models", "day", 2, fixedDeadline);
  bounded.write(b2, "projects", "day", 3, fixedDeadline);
  assert.equal(bounded.size(), 2);
  assert.equal(bounded.read(b2, "totals", "day"), undefined);
  assert.equal(bounded.read(b2, "models", "day")?.value, 2);
  assert.equal(bounded.read(b2, "projects", "day")?.value, 3);

  const first = new UsageQueryCache({ now: () => fixed });
  const second = new UsageQueryCache({ now: () => fixed });
  const sharedKey = first.baseKey(scope);
  first.write(sharedKey, "totals", "day", 99, fixedDeadline);
  assert.equal(first.read(sharedKey, "totals", "day")?.value, 99);
  assert.equal(second.read(sharedKey, "totals", "day"), undefined);
  second.write(sharedKey, "totals", "day", 100, fixedDeadline);
  assert.equal(first.read(sharedKey, "totals", "day")?.value, 99);

  const generation = new UsageQueryCache({ now: () => fixed });
  const oldBase = generation.baseKey(scope);
  generation.write(oldBase, "totals", "day", 42, fixedDeadline);
  generation.invalidate();
  assert.equal(generation.read(oldBase, "totals", "day"), undefined);
  assert.notEqual(generation.baseKey(scope), oldBase);
  assert.equal(generation.generation, 1);
}

async function checkService(): Promise<void> {
  const sandbox = await mkdtemp(join(tmpdir(), "usage-query-cache-"));
  const previousEnv = {
    PASEO_HOME: process.env.PASEO_HOME,
    PATH: process.env.PATH,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CODEX_HOME: process.env.CODEX_HOME,
    CODEBUDDY_CONFIG_DIR: process.env.CODEBUDDY_CONFIG_DIR,
    PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    PI_CODING_AGENT_SESSION_DIR: process.env.PI_CODING_AGENT_SESSION_DIR,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
  };
  process.env.PASEO_HOME = join(sandbox, "paseo");
  process.env.CLAUDE_CONFIG_DIR = join(sandbox, "claude");
  process.env.CODEX_HOME = join(sandbox, "codex");
  process.env.CODEBUDDY_CONFIG_DIR = join(sandbox, "codebuddy");
  process.env.PI_CODING_AGENT_DIR = join(sandbox, "pi");
  process.env.PI_CODING_AGENT_SESSION_DIR = join(sandbox, "pi-sessions");
  process.env.XDG_DATA_HOME = join(sandbox, "xdg");
  const binDir = join(sandbox, "bin");
  await mkdir(binDir, { recursive: true });
  const fakeSsh = join(binDir, "ssh");
  await writeFile(fakeSsh, "#!/bin/sh\nexit 255\n", { flag: "wx", mode: 0o700 });
  await chmod(fakeSsh, 0o700);
  const fakeSshInfo = await lstat(fakeSsh);
  if (!fakeSshInfo.isFile() || fakeSshInfo.isSymbolicLink() || (fakeSshInfo.mode & 0o100) === 0) {
    throw new Error("private fake ssh is unavailable");
  }
  process.env.PATH = binDir;

  const dir = pluginDataDir();
  const state = emptyState();
  state.meta.lastScanAt = clockNow;
  state.recent.agy = [];
  addBucket(state.buckets, "2026-02-15T09", "codex", "model-unpriced-x", "acme-project", {
    r: 2,
    i: 1000,
    o: 500,
    cr: 2000,
    cw: 100,
    rz: 10,
    credits: 0.25,
    cost: 0,
  });
  addBucket(state.buckets, "2026-02-14T23", "claude", "claude-sonnet-4-6", "beta-project", {
    r: 1,
    i: 400,
    o: 200,
    cr: 800,
    cw: 50,
    rz: 5,
    credits: 0,
    cost: 0,
  });
  const seeded = await openStateStore(dir, { kind: "local" });
  try {
    await seeded.store.commit({
      stateJson: JSON.stringify(state),
      prefs: { language: "auto", refreshMinutes: 0, coCreateDismissed: false },
    });
  } finally {
    await seeded.store.close();
  }

  const service = createUsageService();
  try {
    const view = { kind: "view" as const, range: "7d" as const, granularity: "day" as const, parts: ["totals", "series", "models"] as UsagePart[] };
    const first = await service.query(view);
    assert.equal(first.kind, "view");
    if (first.kind !== "view") throw new Error("expected view");
    assert.equal(usageQueryRpc.output.safeParse(first).success, true);
    assert.equal("freshForMs" in first, false);
    assert.equal(first.data.totals?.requests, 3);
    assert.equal(first.firstDay, "2026-02-14");

    const hit = await service.query(view);
    if (hit.kind !== "view") throw new Error("expected view");
    assert.strictEqual(hit.data.totals, first.data.totals);
    assert.strictEqual(hit.data.series, first.data.series);
    assert.strictEqual(hit.data.models, first.data.models);

    clockNow += 20_000;
    const later = await service.query(view);
    if (later.kind !== "view") throw new Error("expected view");
    assert.equal(later.generatedAt, clockNow);
    assert.strictEqual(later.data.totals, first.data.totals);

    const weekly = await service.query({ ...view, granularity: "week" });
    if (weekly.kind !== "view") throw new Error("expected view");
    assert.strictEqual(weekly.data.totals, first.data.totals);
    assert.notStrictEqual(weekly.data.series, first.data.series);

    const partial = await service.query({ ...view, parts: ["models", "projects"] });
    if (partial.kind !== "view") throw new Error("expected view");
    assert.strictEqual(partial.data.models, first.data.models);
    assert.deepEqual(Object.keys(partial.data).sort(), ["models", "projects"]);

    clockNow = new RealDate(2026, 1, 15, 11, 0, 0, 0).getTime();
    const afterHour = await service.query(view);
    if (afterHour.kind !== "view") throw new Error("expected view");
    assert.notStrictEqual(afterHour.data.totals, first.data.totals);

    const today = await service.query({ kind: "today" });
    assert.equal(today.kind, "today");
    if (today.kind !== "today") throw new Error("expected today");
    assert.equal(usageQueryRpc.output.safeParse(today).success, true);
    assert.equal(today.totalTokens, 3600);
    assert.equal(today.scanning, false);
    clockNow += 20_000;
    const todayHit = await service.query({ kind: "today" });
    assert.equal(todayHit.kind, "today");
    if (todayHit.kind !== "today") throw new Error("expected today");
    assert.equal(todayHit.totalTokens, 3600);
    const laterView = await service.query(view);
    if (laterView.kind !== "view") throw new Error("expected view");
    assert.strictEqual(laterView.data.totals, afterHour.data.totals);

    const unpriced = await service.query({ kind: "unpriced" });
    assert.equal(unpriced.kind, "unpriced");
    if (unpriced.kind !== "unpriced") throw new Error("expected unpriced");
    assert.equal(usageQueryRpc.output.safeParse(unpriced).success, true);
    assert.deepEqual(unpriced.unpricedModels, ["model-unpriced-x"]);

    const hourToday = await service.query({ kind: "view", range: "today", granularity: "hour", parts: ["totals"] });
    if (hourToday.kind !== "view") throw new Error("expected view");
    assert.equal(hourToday.todayTokens, undefined);
    const dayToday = await service.query({ kind: "view", range: "today", granularity: "day", parts: ["totals"] });
    if (dayToday.kind !== "view") throw new Error("expected view");
    assert.equal(dayToday.todayTokens, 3600);
    const hourAgain = await service.query({ kind: "view", range: "today", granularity: "hour", parts: ["totals"] });
    if (hourAgain.kind !== "view") throw new Error("expected view");
    assert.equal("todayTokens" in hourAgain, false);
    assert.strictEqual(hourAgain.data.totals, dayToday.data.totals);

    const prefs = await service.prefsGet();
    await service.prefsSet({ ...prefs, customModelPrices: [{ model: "model-unpriced-x", input: 1, output: 2 }] });
    const pricedUnpriced = await service.query({ kind: "unpriced" });
    if (pricedUnpriced.kind !== "unpriced") throw new Error("expected unpriced");
    assert.deepEqual(pricedUnpriced.unpricedModels, []);
    const afterPrice = await service.query(view);
    if (afterPrice.kind !== "view") throw new Error("expected view");
    assert.notStrictEqual(afterPrice.data.totals, afterHour.data.totals);

    const reversed = await service.query({ kind: "view", range: "custom", from: "2026-02-15", to: "2026-02-14", granularity: "day", parts: ["totals"] });
    const ordered = await service.query({ kind: "view", range: "custom", from: "2026-02-14", to: "2026-02-15", granularity: "day", parts: ["totals"] });
    if (reversed.kind !== "view" || ordered.kind !== "view") throw new Error("expected view");
    assert.strictEqual(ordered.data.totals, reversed.data.totals);
    const leapInput = usageQueryRpc.input.parse({
      kind: "view",
      range: "custom",
      from: "2024-02-29",
      to: "2024-03-01",
      granularity: "day",
      parts: ["totals"],
    });
    if (leapInput.kind !== "view") throw new Error("expected view input");
    const leap = await service.query(leapInput);
    if (leap.kind !== "view") throw new Error("expected view");
    assert.equal(usageQueryRpc.output.safeParse(leap).success, true);

    const agentView = await service.query({ kind: "view", range: "7d", agent: "codex", granularity: "day", parts: ["totals", "firstDay"] });
    if (agentView.kind !== "view") throw new Error("expected view");
    assert.equal(usageQueryRpc.output.safeParse(agentView).success, true);
    assert.equal(agentView.agent, "codex");
    assert.equal(agentView.label, "Codex");
    assert.equal(agentView.firstDay, "2026-02-14");
    assert.equal(agentView.data.firstDay, "2026-02-15");
    assert.equal(agentView.availableAgents.some((option) => option.id === "claude"), true);

    const rhythm = await service.query({ kind: "view", range: "7d", granularity: "day", parts: ["sessionStarts"] });
    if (rhythm.kind !== "view") throw new Error("expected view");
    assert.equal(rhythm.data.sessionStarts?.length, 24);

    const beforeAgents = await service.query(view);
    if (beforeAgents.kind !== "view") throw new Error("expected view");
    await service.agentsSet([{ id: "claude", enabled: false }]);
    const afterAgents = await service.query(view);
    if (afterAgents.kind !== "view") throw new Error("expected view");
    assert.notStrictEqual(afterAgents.data.totals, beforeAgents.data.totals);
    assert.equal(afterAgents.data.totals?.requests, 2);
    assert.equal(afterAgents.availableAgents.some((option) => option.id === "claude"), false);

    const beforeHosts = await service.query(view);
    if (beforeHosts.kind !== "view") throw new Error("expected view");
    const hostForm = (name: string, target: string, enabled: boolean) => ({
      name,
      target,
      enabled,
      port: null,
      identityFile: "",
      passwordCommand: "",
      nodePath: "",
      cacheDir: "",
      timeoutMs: null,
    });
    await service.hostsSet([hostForm("lab-1", "host-a", true)]);
    await service.hostsList();
    const withHost = await service.query(view);
    if (withHost.kind !== "view") throw new Error("expected view");
    assert.notStrictEqual(withHost.data.totals, beforeHosts.data.totals);
    assert.equal(withHost.origins.some((origin) => origin.id === "lab-1"), true);

    await service.hostsSet([{ ...hostForm("lab-2", "host-a", true), originalName: "lab-1" }]);
    await service.hostsList();
    const renamed = await service.query(view);
    if (renamed.kind !== "view") throw new Error("expected view");
    assert.equal(renamed.origins.some((origin) => origin.id === "lab-1"), false);
    assert.equal(renamed.origins.some((origin) => origin.id === "lab-2"), true);

    await service.hostsSet([hostForm("lab-2", "host-a", false)]);
    await service.hostsList();
    const disabled = await service.query(view);
    if (disabled.kind !== "view") throw new Error("expected view");
    assert.deepEqual(disabled.origins.map((origin) => origin.id), ["local"]);
    assert.notStrictEqual(disabled.data.totals, renamed.data.totals);

    clockNow = new RealDate(2026, 1, 15, 11, 59, 55, 0).getTime();
    const nearBoundary = await service.query(view);
    if (nearBoundary.kind !== "view") throw new Error("expected view");
    assert.equal(nearBoundary.freshForMs, 5_000);
    assert.equal(usageQueryRpc.output.safeParse(nearBoundary).success, true);
    assert.strictEqual(nearBoundary.data.totals, disabled.data.totals);
    const nearToday = await service.query({ kind: "today" });
    if (nearToday.kind !== "today") throw new Error("expected today");
    assert.equal(nearToday.freshForMs, 5_000);
    clockNow = new RealDate(2026, 1, 15, 12, 0, 0, 0).getTime();
    const crossed = await service.query(view);
    if (crossed.kind !== "view") throw new Error("expected view");
    assert.equal("freshForMs" in crossed, false);
    assert.notStrictEqual(crossed.data.totals, disabled.data.totals);

    await service.agentsSet([{ id: "claude", enabled: true }]);
    await service.agentsGet();
    const refreshedAgents = await service.query(view);
    if (refreshedAgents.kind !== "view") throw new Error("expected view");
    assert.equal(refreshedAgents.data.totals?.requests, 3);
    assert.equal(refreshedAgents.availableAgents.some((option) => option.id === "claude"), true);
  } finally {
    await service.stop();
    await rm(sandbox, { recursive: true, force: true });
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function main(): Promise<void> {
  checkContracts();
  checkCache();
  await checkService();
  console.log("query cache checks passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
