/** Dev-only: pull one configured host and print a summary (local state writes go through storage). */
import { readHostsFile } from "../remote/hosts-file";
import { pullHost, verifyHostCache, type HostConfig } from "../remote/ssh";
import { pluginDataDir } from "../scan/state";
import { acquireWriteFence, openStateStore, remoteIdentityForHost, StorageError, type RemoteVerifyInfo } from "../scan/storage";

function argValue(args: string[], name: string): string | null {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] ?? null : null;
}

function parseVerify(raw: Record<string, unknown>): RemoteVerifyInfo | null {
  if (typeof raw.targetId !== "string" || typeof raw.verified !== "boolean" || typeof raw.hasState !== "boolean") return null;
  if (typeof raw.fresh !== "boolean" || typeof raw.seq !== "number" || typeof raw.pending !== "boolean") return null;
  if (typeof raw.stateBytes !== "number") return null;
  if (raw.generation !== null && typeof raw.generation !== "string") return null;
  if (raw.lastOp !== null && typeof raw.lastOp !== "string") return null;
  if (raw.stateSha256 !== null && typeof raw.stateSha256 !== "string") return null;
  if (raw.error !== null && typeof raw.error !== "string") return null;
  return {
    targetId: raw.targetId,
    remoteTargetId: raw.targetId,
    verified: raw.verified,
    hasState: raw.hasState,
    fresh: raw.fresh,
    generation: raw.generation,
    seq: raw.seq,
    lastOp: raw.lastOp,
    stateBytes: raw.stateBytes,
    stateSha256: raw.stateSha256,
    pending: raw.pending,
    errorCode: raw.error as RemoteVerifyInfo["errorCode"],
  };
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const dir = pluginDataDir();
  const hosts = await readHostsFile(dir);
  const name = args.find((arg) => !arg.startsWith("--"));
  const host: HostConfig | undefined = name ? hosts.find((item) => item.name === name) : hosts.find((item) => item.enabled);
  if (!host) {
    console.log("no matching host. configured:", hosts.map((item) => item.name));
    return;
  }
  const fencePath = argValue(args, "--fence");
  const fence = fencePath ? acquireWriteFence(dir, fencePath) : undefined;
  const opened = await openStateStore(dir, { kind: "local", fence });
  const store = opened.store;
  try {
    if (opened.mode !== "read-write" || !store.writable()) throw opened.error ?? new StorageError("fence");
    const identity = remoteIdentityForHost(host);
    const ledger = await store.remoteState(identity);
    if (ledger && (ledger.state === "unknown" || ledger.pending)) {
      const verified = await verifyHostCache(host, dir);
      const info = verified.ok && verified.verify ? parseVerify(verified.verify) : null;
      const settled = info ? await store.settleRemote(identity, info) : null;
      console.log(`host ${host.name}: remote write state unknown; verify result ${settled?.outcome ?? "unknown"}`);
      return;
    }
    const op = `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    await store.beginRemote(identity, op, host.name);
    const testHost = { ...host, timeoutMs: 600000 };
    console.log(`pulling ${testHost.name} (${testHost.target}) ...`);
    const startedAt = Date.now();
    const result = await pullHost(testHost, dir, undefined, { op });
    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (!result.ok) {
      await store.completeRemote(identity, { ok: false, op, commit: null });
      console.log(`FAILED in ${seconds}s (write state unknown; run verify before retrying)`);
      return;
    }
    let projection: Record<string, unknown> | null = null;
    try {
      const parsed = JSON.parse(result.stdout) as unknown;
      if (parsed && typeof parsed === "object") projection = parsed as Record<string, unknown>;
    } catch {
      projection = null;
    }
    const commit = projection?.commit as Record<string, unknown> | undefined;
    if (
      !projection ||
      !commit ||
      typeof commit.generation !== "string" ||
      typeof commit.seq !== "number" ||
      typeof commit.batchId !== "string" ||
      (commit.op !== null && typeof commit.op !== "string") ||
      typeof commit.stateBytes !== "number" ||
      typeof commit.stateSha256 !== "string" ||
      typeof commit.targetId !== "string"
    ) {
      await store.completeRemote(identity, { ok: false, op, commit: null });
      console.log(`UNVERIFIED in ${seconds}s (projection did not carry a valid commit receipt)`);
      return;
    }
    const resolution = await store.completeRemote(identity, {
      ok: true,
      op,
      commit: {
        generation: commit.generation,
        seq: commit.seq,
        batchId: commit.batchId,
        op: commit.op as string | null,
        stateBytes: commit.stateBytes,
        stateSha256: commit.stateSha256,
        targetId: commit.targetId,
      },
    });
    const buckets = projection.buckets && typeof projection.buckets === "object" ? Object.keys(projection.buckets).length : 0;
    const recent = projection.recent && typeof projection.recent === "object" ? Object.keys(projection.recent).length : 0;
    console.log(`OK in ${seconds}s | node ${typeof projection.node === "string" ? projection.node : "?"} | buckets ${buckets} | recent ${recent} | commit ${resolution.entry.lastSeq}`);
  } finally {
    await store.close();
  }
}

void main().catch((error: unknown) => {
  const code = error instanceof StorageError ? error.code : "failed";
  console.error(`agent-usage dev pull failed: ${code}`);
  process.exitCode = 1;
});
