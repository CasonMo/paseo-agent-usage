import type { UsagePart, UsageTimeMatrix, UsageViewData } from "../../shared/usage";
import type { UsageBucket } from "../scan/state";
import { group } from "./aggregates";
import { round0 } from "./pricing";
import { dateOfKey } from "./window";

const TOP_AGENTS = 8;
const TOP_MODELS = 8;
const TOP_PROJECTS = 8;

function emptyTimeMatrix(size: number): UsageTimeMatrix {
  return { tokens: Array.from({ length: size }, () => 0), requests: Array.from({ length: size }, () => 0) };
}

export function createTimeMatrices(parts: ReadonlySet<UsagePart>, data: UsageViewData) {
  if (parts.has("hourOfWeek")) data.hourOfWeek = emptyTimeMatrix(168);
  if (parts.has("hourOfDay")) data.hourOfDay = emptyTimeMatrix(24);
  if (parts.has("weekday")) data.weekday = emptyTimeMatrix(7);
  const { hourOfWeek, hourOfDay, weekday } = data;
  if (!hourOfWeek && !hourOfDay && !weekday) return;

  return (bucketKey: string, bucket: UsageBucket) => {
    const date = dateOfKey(bucketKey);
    const hour = Number(bucketKey.slice(11, 13));
    if (!date || !Number.isFinite(hour) || hour < 0 || hour > 23) return;
    const day = (date.getDay() + 6) % 7;
    const tokens = round0(bucket.i + bucket.o + bucket.cr + bucket.cw);
    const requests = round0(bucket.r);
    if (hourOfWeek) {
      hourOfWeek.tokens[day * 24 + hour] += tokens;
      hourOfWeek.requests[day * 24 + hour] += requests;
    }
    if (hourOfDay) {
      hourOfDay.tokens[hour] += tokens;
      hourOfDay.requests[hour] += requests;
    }
    if (weekday) {
      weekday.tokens[day] += tokens;
      weekday.requests[day] += requests;
    }
  };
}

type PairMap = Map<string, Map<string, number>>;

function addPair(map: PairMap, row: string, col: string, tokens: number): void {
  const cols = group(map, row, () => new Map<string, number>());
  cols.set(col, (cols.get(col) ?? 0) + tokens);
}

function matrixFromMap(map: PairMap, rowLimit: number, colLimit: number): { rows: string[]; cols: string[]; tokens: number[][] } {
  const rowTotals = new Map<string, number>();
  const colTotals = new Map<string, number>();
  for (const [row, cols] of map) {
    for (const [col, value] of cols) {
      rowTotals.set(row, (rowTotals.get(row) ?? 0) + value);
      colTotals.set(col, (colTotals.get(col) ?? 0) + value);
    }
  }
  const rows = [...rowTotals.entries()].sort((left, right) => right[1] - left[1]).slice(0, rowLimit).map(([key]) => key);
  const cols = [...colTotals.entries()].sort((left, right) => right[1] - left[1]).slice(0, colLimit).map(([key]) => key);
  return {
    rows,
    cols,
    tokens: rows.map((row) => cols.map((col) => round0(map.get(row)?.get(col) ?? 0))),
  };
}

function hourMatrix(map: PairMap) {
  const totals = [...map].map(([id, hours]) => ({
    id,
    tokens: [...hours.values()].reduce((sum, value) => sum + value, 0),
  }));
  const rows = totals.sort((left, right) => right.tokens - left.tokens).slice(0, TOP_AGENTS).map(({ id }) => id);
  const cols = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
  return { rows, cols, tokens: rows.map((id) => cols.map((hour) => round0(map.get(id)?.get(hour) ?? 0))) };
}

export function createPairs(parts: ReadonlySet<UsagePart>) {
  const agentModels: PairMap | undefined = parts.has("agentModels") ? new Map() : undefined;
  const projectAgents: PairMap | undefined = parts.has("projectAgents") ? new Map() : undefined;
  const agentHours: PairMap | undefined = parts.has("agentHours") ? new Map() : undefined;
  if (!agentModels && !projectAgents && !agentHours) return;

  function add(bucketKey: string, harness: string, model: string, project: string, bucket: UsageBucket) {
    const tokens = bucket.i + bucket.o + bucket.cr + bucket.cw;
    if (tokens <= 0) return;
    if (agentModels) addPair(agentModels, harness, model || "unknown", tokens);
    if (projectAgents) addPair(projectAgents, project || "unknown", harness, tokens);
    if (agentHours) addPair(agentHours, harness, bucketKey.slice(11, 13), tokens);
  }

  function finish(data: UsageViewData) {
    if (agentModels) data.agentModels = matrixFromMap(agentModels, TOP_AGENTS, TOP_MODELS);
    if (projectAgents) data.projectAgents = matrixFromMap(projectAgents, TOP_PROJECTS, TOP_AGENTS);
    if (agentHours) data.agentHours = hourMatrix(agentHours);
  }

  return { add, finish };
}
