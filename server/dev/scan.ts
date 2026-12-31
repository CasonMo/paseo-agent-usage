/**
 * Dev-only helper: run a full local scan and print per-agent totals.
 * Usage: npx tsx server/dev/scan.ts [--dir <abs-dir>] [--fresh] [--fence <guard-file>]
 */
import { isAbsolute } from "node:path";
import { buildReport } from "../report";
import { scanAll } from "../scan/scanner";
import { pluginDataDir, type UsageBucket } from "../scan/state";
import { acquireWriteFence, openStateStore, StorageError } from "../scan/storage";

function argValue(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] ?? null : null;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const explicitDir = argValue(args, "--dir");
  if (explicitDir !== null && !isAbsolute(explicitDir)) throw new StorageError("path");
  const dir = explicitDir ?? pluginDataDir();
  const fencePath = argValue(args, "--fence");
  const fence = fencePath ? acquireWriteFence(dir, fencePath) : undefined;
  const freshRequested = args.includes("--fresh");
  const opened = await openStateStore(dir, { kind: "local", fence });
  const store = opened.store;
  try {
    if (freshRequested && !opened.fresh) throw new StorageError("fresh");
    if (opened.mode !== "read-write" || !store.writable() || !opened.state) {
      throw opened.error ?? new StorageError("fence");
    }
    const state = opened.state;
    const startedAt = Date.now();
    let lastLog = 0;
    await scanAll(state, {
      shouldStop: () => false,
      onProgress: (done, total) => {
        if (Date.now() - lastLog > 3_000 || done === total) {
          lastLog = Date.now();
          console.log(`progress ${done}/${total}`);
        }
      },
      onCheckpoint: async () => {
        await store.commit({ stateJson: JSON.stringify(state) });
      },
    });
    state.meta.lastScanAt = Date.now();
    state.meta.scanError = null;
    await store.commit({ stateJson: JSON.stringify(state) });
    const hostViews = Object.entries(state.hosts).map(([name, host]) => ({
      name,
      target: host.target,
      status: (host.lastError ? "error" : "ok") as "ok" | "error",
      lastPullAt: host.lastPullAt,
      lastError: host.lastError,
    }));
    const report = buildReport(state, "30d", { scanning: false, done: 0, total: 0 }, hostViews);
    console.log("agents:", JSON.stringify(report.agents, null, 2));
    console.log("totals:", JSON.stringify(report.totals));
    console.log("firstDay:", report.firstDay, "| buckets:", Object.keys(state.buckets).length, "| elapsed:", ((Date.now() - startedAt) / 1000).toFixed(1) + "s");
    console.log("recent records:", JSON.stringify(Object.fromEntries(Object.entries(state.recent).map(([key, list]) => [key, list.length]))));
    const allTime: Record<string, { requests: number; tokens: number }> = {};
    for (const [key, bucket] of Object.entries(state.buckets) as Array<[string, UsageBucket]>) {
      const harness = key.split("\u0001")[1] ?? "?";
      const entry = allTime[harness] ?? { requests: 0, tokens: 0 };
      entry.requests += bucket.r;
      entry.tokens += bucket.i + bucket.o + bucket.cr + bucket.cw;
      allTime[harness] = entry;
    }
    console.log("allTime:", JSON.stringify(allTime));
    console.log("origins:", JSON.stringify(report.origins));
  } finally {
    await store.close();
  }
}

void main().catch((error: unknown) => {
  const code = error instanceof StorageError ? error.code : "failed";
  console.error(`agent-usage dev scan failed: ${code}`);
  process.exitCode = 1;
});
