import { homedir } from "node:os";
import { join } from "node:path";
import { recordCall, recordFileBucket, recordFileSession, type FileState, type ScanState, type SessionEntry, type UsageBucket } from "./state";
import { piDedupOf } from "./pi-dedup";
import { clipTitle, firstMessageText, forEachNewLine, localHourKey, MACHINE_LABEL, num } from "./util";

export const PI = "pi";

export function piRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const roots: string[] = [];
  const sessionDir = env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (sessionDir) roots.push(sessionDir);
  const agentDir = env.PI_CODING_AGENT_DIR?.trim() || join(home, ".pi", "agent");
  roots.push(join(agentDir, "sessions"));
  return [...new Set(roots)];
}

export async function scanPiFile(state: ScanState, path: string): Promise<void> {
  const previousState = state.files[path];
  const fileBuckets: Record<string, UsageBucket> = previousState?.buckets ? { ...previousState.buckets } : {};
  const fileSessions: Record<string, SessionEntry> = previousState?.sessions ? { ...previousState.sessions } : {};
  let project = previousState?.project ?? "";
  let title = previousState?.sessionTitle ?? "";
  const base = path.split("/").pop() ?? "";
  const underscore = base.lastIndexOf("_");
  const session = (underscore >= 0 ? base.slice(underscore + 1) : base).replace(/\.jsonl$/, "");
  const ledger = piDedupOf(state);
  const result = await forEachNewLine(path, previousState?.offset ?? 0, (line) => {
    if (line.includes('"role":"user"')) {
      try {
        const entry = JSON.parse(line);
        const raw = entry?.type === "message" && entry.message?.role === "user" ? firstMessageText(entry.message.content) : "";
        const text = raw && !MACHINE_LABEL.test(raw.trim()) ? clipTitle(raw) : "";
        if (text && !title) title = text;
      } catch {
        /* fall through: not a parseable user message */
      }
    }
    if (!project && line.includes('"type":"session"')) {
      try {
        const entry = JSON.parse(line) as { cwd?: unknown };
        if (typeof entry?.cwd === "string") project = entry.cwd;
      } catch {
        /* ignore */
      }
      return;
    }
    if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (entry?.type !== "message") return;
    const message = entry.message;
    if (!message || typeof message !== "object" || message.role !== "assistant") return;
    const usage = message.usage;
    if (!usage || typeof usage !== "object") return;
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) return;
    // Pi fork / sub-run files replay messages copied from their parent with the
    // same entry id and timestamp. Count each message once across all files: a
    // rewritten or regenerated message gets a new id and is still counted.
    if (!ledger.claim(entry.id, entry.timestamp)) return;
    const cost = typeof usage.cost?.total === "number" && usage.cost.total > 0 ? usage.cost.total : 0;
    const model = typeof message.model === "string" && message.model ? message.model : "unknown";
    const input = num(usage.input);
    const output = num(usage.output);
    const cacheRead = num(usage.cacheRead);
    const cacheWrite = num(usage.cacheWrite);
    const reasoning = num(usage.reasoning);
    recordFileBucket(state, fileBuckets, localHourKey(ts), PI, model, project, {
      r: 1,
      i: input,
      o: output,
      cr: cacheRead,
      cw: cacheWrite,
      rz: reasoning,
      cost,
    });
    recordFileSession(state, fileSessions, PI, session, {
      t: ts,
      r: 1,
      p: project,
      model,
      title: title || undefined,
      i: input,
      o: output,
      cr: cacheRead,
      cw: cacheWrite,
      rz: reasoning,
      cost,
    });
    recordCall(state, PI, {
      t: ts,
      m: model,
      p: project,
      s: session,
      i: input,
      o: output,
      cr: cacheRead,
      cw: cacheWrite,
      rz: reasoning,
      cost,
      credits: 0,
      f: path,
    });
  });
  if (!result) return;
  ledger.trim();
  const ledgerFrom0 = !previousState || previousState.offset === 0 || Boolean(previousState.ledgerFrom0);
  const fileState: FileState = { offset: result.offset, size: result.size, mtimeMs: result.mtimeMs, project, sessionTitle: title || undefined };
  if (ledgerFrom0) fileState.ledgerFrom0 = true;
  if (Object.keys(fileBuckets).length > 0) fileState.buckets = fileBuckets;
  if (Object.keys(fileSessions).length > 0) fileState.sessions = fileSessions;
  state.files[path] = fileState;
}
