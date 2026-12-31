import type { CustomModelPrice } from "../shared/pricing";
import {
  AGENT_LABELS,
  type UsageAgentReport,
  type UsageGranularity,
  type UsagePart,
  type UsageQueryInput,
  type UsageQueryOutput,
  type UsageRangeKey,
  type UsageReport,
  type UsageViewData,
} from "../shared/usage";
import { round0 } from "./query/pricing";
import { buildSummary, buildView, type HostView } from "./query/view";
import type { ScanState } from "./scan/state";

export type { HostView };

export interface ScanInfo {
  scanning: boolean;
  done: number;
  total: number;
}

function scanFields(state: ScanState, scan: ScanInfo) {
  return {
    generatedAt: Date.now(),
    scanning: scan.scanning,
    scanDone: round0(scan.done),
    scanTotal: round0(scan.total),
    scanError: state.meta.scanError,
  };
}

export function buildUsageQuery(
  state: ScanState,
  input: UsageQueryInput,
  scan: ScanInfo,
  hosts: HostView[],
  enabledHarnesses?: ReadonlySet<string>,
  customModelPrices?: readonly CustomModelPrice[],
): UsageQueryOutput {
  if (input.kind !== "view") {
    return buildSummary(state, input.kind, scan.scanning, enabledHarnesses, customModelPrices);
  }
  const view = buildView(state, input, hosts, enabledHarnesses, customModelPrices);
  const { agent } = input;
  return {
    kind: "view",
    ...scanFields(state, scan),
    ...view,
    ...(agent !== undefined ? { agent, label: AGENT_LABELS[agent] ?? agent } : {}),
  };
}

const commonParts = [
  "totals", "previousTotals", "series", "models", "projects", "sessionStats", "requestStats",
  "calendar", "monthToDate", "hourOfWeek", "hourOfDay", "weekday",
] as const;
const reportParts = [...commonParts, "agents", "previousAgents", "agentModels", "projectAgents", "agentHours"] as const;
const agentParts = [...commonParts, "firstDay", "requests", "sessionCount", "sessions"] as const;

function requireParts<Part extends UsagePart>(
  data: UsageViewData,
  parts: readonly Part[],
): asserts data is Required<Pick<UsageViewData, Part>> {
  for (const part of parts) {
    if (data[part] === undefined) throw new Error(`Missing usage part: ${part}`);
  }
}

export function buildReport(
  state: ScanState,
  range: UsageRangeKey,
  scan: ScanInfo,
  hosts: HostView[],
  origin?: string,
  enabledHarnesses?: ReadonlySet<string>,
  custom?: { from?: string; to?: string } | null,
  granularity: UsageGranularity = "day",
  customModelPrices?: readonly CustomModelPrice[],
): UsageReport {
  const input = { range, origin, ...custom, granularity, parts: reportParts };
  const { data, firstDay, origins } = buildView(state, input, hosts, enabledHarnesses, customModelPrices);
  requireParts(data, reportParts);
  const { agentModels, projectAgents, agentHours, ...rows } = data;
  return { ...scanFields(state, scan), firstDay, ...rows, origins, pairs: { agentModels, projectAgents, agentHours } };
}

export function buildAgentReport(
  state: ScanState,
  agent: string,
  range: UsageRangeKey,
  origin?: string,
  enabledHarnesses?: ReadonlySet<string>,
  custom?: { from?: string; to?: string } | null,
  granularity: UsageGranularity = "day",
  customModelPrices?: readonly CustomModelPrice[],
): UsageAgentReport {
  const input = { range, origin, agent, ...custom, granularity, parts: agentParts };
  const { data } = buildView(state, input, undefined, enabledHarnesses, customModelPrices);
  requireParts(data, agentParts);
  return { agent, label: AGENT_LABELS[agent] ?? agent, ...data };
}
