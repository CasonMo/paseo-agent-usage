/**
 * Remote collector entry. Runs on an SSH target that has Node, scans that
 * machine's agent logs with the same adapters as the local plugin, and prints
 * a JSON projection on stdout after the state commit is durable.
 *
 * Invocation over SSH (the script arrives on stdin):
 *   ssh host "node - --cache-dir ~/.cache/agent-usage-plugin"
 *
 * `--verify-only` runs a read-only verification without creating directories,
 * locks, or state files.
 */
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { scanAll } from "../scan/scanner";
import { DEFAULT_ARCHIVE_RETENTION_DAYS, type CallRecord, type ScanState } from "../scan/state";
import { acquireWriteFence, inspectStore, openStateStore, remoteTargetIdOf, StorageError, verifyInfoFromInspection } from "../scan/storage";

function argValue(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] ?? null : null;
}

function parseRetentionDays(args: string[]): number {
  const raw = argValue(args, "--archive-retention-days");
  if (raw === null) return DEFAULT_ARCHIVE_RETENTION_DAYS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.min(3650, Math.round(value)) : DEFAULT_ARCHIVE_RETENTION_DAYS;
}

function resolveCacheDir(args: string[]): string {
  const raw = argValue(args, "--cache-dir");
  if (raw === null) return join(homedir(), ".cache", "agent-usage-plugin");
  const expanded = raw === "~" ? homedir() : raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw;
  if (!isAbsolute(expanded)) throw new StorageError("path");
  return resolve(expanded);
}

function parseOp(args: string[]): string | null {
  const raw = argValue(args, "--op");
  if (raw === null) return null;
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(raw)) throw new StorageError("remote");
  return raw;
}

function exportRecent(recent: Record<string, CallRecord[]>): Record<string, CallRecord[]> {
  const out: Record<string, CallRecord[]> = {};
  for (const [harness, list] of Object.entries(recent)) {
    out[harness] = list.map(({ f: _file, ...rest }) => rest);
  }
  return out;
}

async function verifyOnly(cacheDir: string): Promise<void> {
  const inspection = inspectStore(cacheDir, "remote");
  const info = verifyInfoFromInspection(inspection);
  process.stdout.write(
    JSON.stringify({
      v: 1,
      verify: true,
      targetId: info.targetId,
      verified: info.verified,
      hasState: info.hasState,
      fresh: info.fresh,
      version: inspection.version,
      generation: info.generation,
      seq: info.seq,
      lastOp: info.lastOp,
      stateBytes: info.stateBytes,
      stateSha256: info.stateSha256,
      pending: info.pending,
      error: info.errorCode,
    }),
  );
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cacheDir = resolveCacheDir(args);
  if (args.includes("--verify-only")) {
    await verifyOnly(cacheDir);
    return;
  }
  const archiveRetentionDays = parseRetentionDays(args);
  const op = parseOp(args);
  const freshRequested = args.includes("--fresh");
  const fencePath = argValue(args, "--fence");
  const fence = fencePath ? acquireWriteFence(cacheDir, fencePath) : undefined;
  const opened = await openStateStore(cacheDir, { kind: "remote", fence, adoptWithoutFence: true });
  const store = opened.store;
  try {
    if (freshRequested && !opened.fresh) {
      throw new StorageError("fresh");
    }
    if (opened.mode !== "read-write" || !store.writable() || !opened.state) {
      throw opened.error ?? new StorageError("fence");
    }
    const state: ScanState = opened.state;
    let lastLog = 0;
    await scanAll(
      state,
      {
        shouldStop: () => false,
        onProgress: (done, total) => {
          const now = Date.now();
          if (now - lastLog > 3000 || done === total) {
            lastLog = now;
            process.stderr.write(`progress ${done}/${total}\n`);
          }
        },
        onCheckpoint: async () => {
          await store.commit({ stateJson: JSON.stringify(state), op });
        },
      },
      undefined,
      { archiveRetentionDays },
    );
    state.meta.lastScanAt = Date.now();
    state.meta.scanError = null;
    const commit = await store.commit({ stateJson: JSON.stringify(state), op });
    const projection = {
      v: 2,
      generatedAt: Date.now(),
      node: process.version,
      buckets: state.buckets,
      sessions: state.sessions,
      recent: exportRecent(state.recent),
      commit: {
        generation: commit.generation,
        seq: commit.seq,
        batchId: commit.batchId,
        op: commit.op,
        stateBytes: commit.stateBytes,
        stateSha256: commit.stateSha256,
        targetId: remoteTargetIdOf(store.dir),
      },
    };
    await store.close();
    process.stdout.write(JSON.stringify(projection));
    process.stderr.write(`agent-usage collector: done, ${Object.keys(state.buckets).length} buckets\n`);
  } catch (error) {
    await store.close().catch(() => {});
    throw error;
  }
}

void main().catch((error: unknown) => {
  const code = error instanceof StorageError ? error.code : "failed";
  process.stderr.write(`agent-usage collector failed: ${code}\n`);
  process.exitCode = 1;
});
