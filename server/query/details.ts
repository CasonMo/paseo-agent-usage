import { estimateTokenCost, type CustomModelPrice } from "../../shared/pricing";
import type { UsageCallRecord, UsagePart, UsageSessionItem, UsageViewData } from "../../shared/usage";
import type { CallRecord, ScanState, SessionEntry } from "../scan/state";
import { localHourKey } from "../scan/util";
import { priceSessionEntry, round0, round2, round4 } from "./pricing";
import { requestStatsOf, sessionStatsOf } from "./statistics";

const MAX_AGENT_REQUESTS = 120;
const MAX_SESSIONS = 200;

export interface Source {
  id: string;
  state: Pick<ScanState, "buckets" | "sessions" | "recent">;
}

interface Scope {
  sources: Source[];
  startMs: number;
  endMs: number;
  startKey: string;
  endKey: string;
  origin?: string;
  agent?: string;
  enabled?: ReadonlySet<string>;
  customPrices?: readonly CustomModelPrice[];
  parts: ReadonlySet<UsagePart>;
}

interface Session {
  sid: string;
  harness: string;
  entry: SessionEntry;
}

function sessionItem({ sid, harness, entry }: Session, customPrices?: readonly CustomModelPrice[]): UsageSessionItem {
  const priced = priceSessionEntry(entry, customPrices);
  return {
    id: sid,
    title: typeof entry.title === "string" ? entry.title : "",
    agent: harness,
    project: entry.p,
    start: round0(entry.s),
    end: round0(entry.e),
    durationMs: round0(Math.max(0, entry.e - entry.s)),
    requests: round0(entry.r),
    input: round0(entry.i),
    output: round0(entry.o),
    cacheRead: round0(entry.cr),
    cacheWrite: round0(entry.cw),
    totalTokens: round0(entry.i + entry.o + entry.cr + entry.cw),
    reportedCostUsd: round2(priced.reportedCostUsd),
    estimatedCostUsd: round2(priced.estimatedCostUsd),
    costUsd: round2(priced.costUsd),
    cacheSavingsUsd: round2(priced.cacheSavingsUsd),
    costSource: priced.costSource,
    credits: round2(entry.credits),
  };
}

export function collectSessions(scope: Scope, data: UsageViewData, addSession?: (timestamp: number) => void): void {
  const { parts, agent, enabled, origin, customPrices } = scope;
  const stats = parts.has("sessionStats");
  const list = parts.has("sessions");
  const count = parts.has("sessionCount");
  const starts = parts.has("sessionStarts");
  const inWindow = stats || list || count || starts;
  if (!inWindow && !addSession) return;
  const startHours = stats || starts ? Array<number>(24).fill(0) : [];
  const matched: Session[] = [];
  let sessionCount = 0;
  for (const source of scope.sources) {
    if (origin && source.id !== origin) continue;
    const sessions = source.state.sessions ?? {};
    for (const key of Object.keys(sessions)) {
      const separator = key.indexOf("\u0001");
      if (separator < 0 || separator === key.length - 1) continue;
      const harness = key.slice(0, separator);
      if (enabled && !enabled.has(harness)) continue;
      if (agent && harness !== agent) continue;
      const entry = sessions[key];
      if (!entry || entry.s <= 0) continue;
      addSession?.(entry.s);
      if (!inWindow) continue;
      if (entry.s < scope.startMs || entry.s > scope.endMs) continue;
      if (stats || starts) startHours[new Date(round0(entry.s)).getHours()] += 1;
      if (count) sessionCount += 1;
      if (stats || list) matched.push({ sid: key.slice(separator + 1), harness, entry });
    }
  }
  if (starts) data.sessionStarts = startHours;
  if (count) data.sessionCount = sessionCount;
  if (stats) {
    const items = matched.map((session) => sessionItem(session, customPrices));
    data.sessionStats = sessionStatsOf(items, startHours);
    if (list) data.sessions = items.sort((left, right) => right.start - left.start).slice(0, MAX_SESSIONS);
  } else if (list) {
    data.sessions = matched
      .sort((left, right) => round0(right.entry.s) - round0(left.entry.s))
      .slice(0, MAX_SESSIONS)
      .map((session) => sessionItem(session, customPrices));
  }
}

function requestItem(record: CallRecord, origin: string, customPrices?: readonly CustomModelPrice[]): UsageCallRecord {
  const model = record.m || "unknown";
  const priced = estimateTokenCost(
    model,
    {
      input: record.i,
      output: record.o,
      cacheRead: record.cr,
      cacheWrite: record.cw,
      reportedCost: record.cost,
    },
    customPrices,
  );
  return {
    ts: record.t,
    model,
    project: record.p,
    session: record.s,
    input: round0(record.i),
    output: round0(record.o),
    cacheRead: round0(record.cr),
    cacheWrite: round0(record.cw),
    reasoning: round0(record.rz),
    credits: round2(record.credits),
    costUsd: round4(priced.costUsd),
    costSource: priced.source,
    origin,
  };
}

export function collectRequests(scope: Scope, data: UsageViewData): void {
  const { parts, agent, enabled, origin } = scope;
  const stats = parts.has("requestStats");
  const list = parts.has("requests");
  if (!stats && !list) return;
  const samples: Array<{ ts: number; tokens: number; agent: string }> = [];
  const requests: Array<{ record: CallRecord; origin: string }> = [];
  for (const source of scope.sources) {
    if (origin && origin !== source.id) continue;
    const records = source.state.recent ?? {};
    for (const harness of agent !== undefined ? [agent] : Object.keys(records)) {
      if (enabled && !enabled.has(harness)) continue;
      for (const record of records[harness] ?? []) {
        if (stats && record.t >= scope.startMs && record.t <= scope.endMs) {
          const tokens = record.i + record.o + record.cr + record.cw;
          if (tokens > 0) samples.push({ ts: record.t, tokens: round0(tokens), agent: harness });
        }
        if (list && (origin === undefined || origin === source.id)) {
          const hourKey = localHourKey(record.t);
          if (hourKey >= scope.startKey && hourKey <= scope.endKey) requests.push({ record, origin: source.id });
        }
      }
    }
  }
  if (stats) data.requestStats = requestStatsOf(samples);
  if (list) {
    data.requests = requests
      .sort((left, right) => right.record.t - left.record.t)
      .slice(0, MAX_AGENT_REQUESTS)
      .map(({ record, origin }) => requestItem(record, origin, scope.customPrices));
  }
}
