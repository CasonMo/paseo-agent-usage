import type {
  UsageAgent,
  UsageAgentReport,
  UsageCalendarStats,
  UsageCallRecord,
  UsageOrigin,
  UsagePairMatrices,
  UsageQueryInput,
  UsageReport,
  UsageSeriesPoint,
  UsageTotals,
  UsageViewData,
  UsageViewResult,
} from "../shared/usage";
import type { DashboardScope } from "./dashboard-model";

type UsagePairMatrix = UsagePairMatrices["agentModels"];

export interface DashboardViewData extends UsageViewData {
  scope: DashboardScope;
  label?: string;
  generatedAt: number;
  scanning: boolean;
  scanDone: number;
  scanTotal: number;
  scanError: string | null;
  firstDay: string | null;
  origins: UsageOrigin[];
  pairs?: UsagePairMatrices;
}

export interface DashboardData extends DashboardViewData {
  totals: UsageTotals;
  previousTotals: UsageTotals;
  agents: UsageAgent[];
  previousAgents: UsageAgent[];
  series: NonNullable<UsageViewData["series"]>;
  models: NonNullable<UsageViewData["models"]>;
  projects: NonNullable<UsageViewData["projects"]>;
  activeDays: NonNullable<UsageViewData["activeDays"]>;
  calendar: UsageCalendarStats;
  hourOfWeek: NonNullable<UsageViewData["hourOfWeek"]>;
  hourOfDay: NonNullable<UsageViewData["hourOfDay"]>;
  weekday: NonNullable<UsageViewData["weekday"]>;
  sessionStats: NonNullable<UsageViewData["sessionStats"]>;
  requestStats: NonNullable<UsageViewData["requestStats"]>;
  sessionStarts: number[];
  sessions: NonNullable<UsageViewData["sessions"]>;
  sessionCount: number;
  requests: UsageCallRecord[];
  monthToDate: NonNullable<UsageViewData["monthToDate"]>;
}

function agentFromTotals(totals: UsageTotals, id: string, label: string): UsageAgent {
  return {
    id,
    label,
    requests: totals.requests,
    input: totals.input,
    output: totals.output,
    cacheRead: totals.cacheRead,
    cacheWrite: totals.cacheWrite,
    reasoning: totals.reasoning,
    totalTokens: totalTokens(totals),
    reportedCostUsd: totals.reportedCostUsd,
    estimatedCostUsd: totals.estimatedCostUsd,
    costUsd: totals.costUsd,
    cacheSavingsUsd: totals.cacheSavingsUsd,
    unpricedTokens: totals.unpricedTokens,
    credits: totals.credits,
  };
}

export function fromReport(report: UsageReport): DashboardData {
  return {
    scope: "aggregate",
    generatedAt: report.generatedAt,
    scanning: report.scanning,
    scanDone: report.scanDone,
    scanTotal: report.scanTotal,
    scanError: report.scanError,
    firstDay: report.firstDay,
    totals: report.totals,
    previousTotals: report.previousTotals,
    agents: report.agents,
    previousAgents: report.previousAgents,
    series: report.series,
    models: report.models,
    projects: report.projects,
    origins: report.origins,
    activeDays: summarizeActiveDays(report.calendar),
    calendar: report.calendar,
    sessionStats: report.sessionStats,
    requestStats: report.requestStats,
    sessionStarts: report.sessionStats.startHours,
    monthToDate: report.monthToDate,
    hourOfWeek: report.hourOfWeek,
    hourOfDay: report.hourOfDay,
    weekday: report.weekday,
    agentModels: report.pairs.agentModels,
    projectAgents: report.pairs.projectAgents,
    agentHours: report.pairs.agentHours,
    pairs: report.pairs,
    sessions: report.sessionStats.top,
    requests: [],
    sessionCount: report.sessionStats.count,
  };
}

export function fromAgentReport(report: UsageAgentReport): DashboardData {
  const agent = agentFromTotals(report.totals, report.agent, report.label);
  const previous = agentFromTotals(report.previousTotals, report.agent, report.label);
  return {
    scope: "agent",
    label: report.label,
    generatedAt: Date.now(),
    scanning: false,
    scanDone: 0,
    scanTotal: 0,
    scanError: null,
    firstDay: report.firstDay,
    totals: report.totals,
    previousTotals: report.previousTotals,
    agents: [agent],
    previousAgents: [previous],
    series: report.series,
    models: report.models,
    projects: report.projects,
    origins: [],
    activeDays: summarizeActiveDays(report.calendar),
    sessionStats: report.sessionStats,
    requestStats: report.requestStats,
    sessionStarts: report.sessionStats.startHours,
    calendar: report.calendar,
    monthToDate: report.monthToDate,
    hourOfWeek: report.hourOfWeek,
    hourOfDay: report.hourOfDay,
    weekday: report.weekday,
    sessions: report.sessions,
    requests: report.requests,
    sessionCount: report.sessionCount,
  };
}

export function fromView(result: UsageViewResult, scope: DashboardScope): DashboardViewData {
  const agentLabel = result.label ?? result.agent ?? "";
  const view: DashboardViewData = {
    ...result.data,
    scope,
    ...(result.label ? { label: result.label } : {}),
    generatedAt: result.generatedAt,
    scanning: result.scanning,
    scanDone: result.scanDone,
    scanTotal: result.scanTotal,
    scanError: result.scanError,
    firstDay: result.data.firstDay ?? null,
    origins: result.origins,
  };
  if (scope === "agent" && result.agent) {
    if (result.data.totals) view.agents = [agentFromTotals(result.data.totals, result.agent, agentLabel)];
    if (result.data.previousTotals) view.previousAgents = [agentFromTotals(result.data.previousTotals, result.agent, agentLabel)];
  }
  return view;
}

export function totalTokens(totals: Pick<UsageTotals, "input" | "output" | "cacheRead" | "cacheWrite">): number {
  return totals.input + totals.output + totals.cacheRead + totals.cacheWrite;
}

export function cacheHitRate(totals: Pick<UsageTotals, "input" | "cacheRead" | "cacheWrite">): number | null {
  const denominator = totals.input + totals.cacheRead + totals.cacheWrite;
  return denominator > 0 ? totals.cacheRead / denominator : null;
}

export function activeDays(calendar: UsageCalendarStats): number {
  let count = 0;
  for (let index = 0; index < calendar.tokens.length; index += 1) {
    if ((calendar.tokens[index] ?? 0) > 0 || (calendar.requests[index] ?? 0) > 0 || (calendar.sessions[index] ?? 0) > 0) count += 1;
  }
  return count;
}

export function summarizeActiveDays(calendar: UsageCalendarStats): NonNullable<UsageViewData["activeDays"]> {
  return { active: activeDays(calendar), days: calendar.tokens.length };
}

export function streak(calendar: UsageCalendarStats): { current: number; longest: number } {
  const active = calendar.tokens.map((value, index) => value > 0 || (calendar.requests[index] ?? 0) > 0 || (calendar.sessions[index] ?? 0) > 0);
  let longest = 0;
  let run = 0;
  for (const value of active) {
    run = value ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  let current = 0;
  for (let index = active.length - 1; index >= 0; index -= 1) {
    if (!active[index]) break;
    current += 1;
  }
  return { current, longest };
}

export function calendarDates(calendar: UsageCalendarStats): string[] {
  const start = Date.parse(`${calendar.start}T00:00:00.000Z`);
  return calendar.tokens.map((_, index) => new Date(start + index * 86_400_000).toISOString().slice(0, 10));
}

function addUtcDays(dateKey: string, days: number): string {
  return new Date(Date.parse(`${dateKey}T00:00:00.000Z`) + days * 86_400_000).toISOString().slice(0, 10);
}

export function seriesCoverage(
  input: Extract<UsageQueryInput, { kind: "view" }>,
  series: UsageViewData["series"],
): { from: string; to: string } | null {
  if (!series || series.length === 0) return null;
  const granularity = input.granularity ?? "day";
  if (granularity === "month") return null;
  const first = series[0];
  const last = series[series.length - 1];

  if (input.range !== "custom") {
    return input.range === "12m" && granularity === "hour" ? { from: first.full, to: last.full } : null;
  }
  if (!input.from || !input.to) return null;
  const start = input.from <= input.to ? input.from : input.to;
  const end = input.from <= input.to ? input.to : input.from;

  if (granularity === "hour") {
    const startKey = `${start}T00`;
    const endKey = `${end}T23`;
    if (first.key <= startKey && last.key >= endKey) return null;
    const fromKey = first.key > startKey ? first.key : startKey;
    const toKey = last.key < endKey ? last.key : endKey;
    const label = (key: string, point: UsageSeriesPoint) =>
      key === point.key ? point.full : `${key.slice(0, 10)} ${key.slice(11, 13)}:00`;
    return { from: label(fromKey, first), to: label(toKey, last) };
  }

  if (granularity === "day") {
    if (first.key <= start && last.key >= end) return null;
    return {
      from: first.key > start ? first.key : start,
      to: last.key < end ? last.key : end,
    };
  }

  const weekEnd = addUtcDays(last.key, 6);
  if (first.key <= start && weekEnd >= end) return null;
  return {
    from: first.key > start ? first.key : start,
    to: weekEnd < end ? weekEnd : end,
  };
}
