import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import type { UsageModelItem, UsageProjectItem } from "../../shared/usage";
import { agentColor, agentShort, TOKEN_COLORS } from "../agents";
import { totalTokens } from "../dashboard-data";
import { formatCount, formatTokens, formatUsd, shortProject } from "../format";
import { Dial, Empty, Legend, MatrixHeatmap, MetricSwitch, RankedRows, ShareBar, Treemap, TrendChart } from "../visuals";
import { missingDataText, pick, sum, type CardProps } from "./shared";

type ValueMetric = "tokens" | "requests" | "cost";

const tokenNames = (locale: CardProps["locale"]) =>
  locale === "zh"
    ? { cacheRead: "缓存读", cacheWrite: "缓存写", input: "新输入", output: "输出" }
    : { cacheRead: "Cache read", cacheWrite: "Cache write", input: "New input", output: "Output" };

export function TokenCompositionCard({ data, theme, locale, compact }: CardProps) {
  const totals = data.totals;
  if (!totals) return <Empty theme={theme} text={missingDataText(locale)} />;
  const total = totalTokens(totals);
  const names = tokenNames(locale);
  const segments = [
    { key: "cacheRead", value: totals.cacheRead, color: TOKEN_COLORS.cacheRead },
    { key: "cacheWrite", value: totals.cacheWrite, color: TOKEN_COLORS.cacheWrite },
    { key: "input", value: totals.input, color: TOKEN_COLORS.input },
    { key: "output", value: totals.output, color: TOKEN_COLORS.output },
  ];
  const hit = total > 0 ? totals.cacheRead / Math.max(1, totals.input + totals.cacheRead + totals.cacheWrite) : null;
  return (
    <View style={{ flexDirection: compact ? "column" : "row", alignItems: "center", gap: 14 }}>
      <Dial
        theme={theme}
        size={124}
        stroke={14}
        segments={segments}
        center={
          <>
            <Text style={{ fontSize: 20, fontWeight: "700", color: theme.colors.foreground }}>{hit === null ? "—" : `${Math.round(hit * 100)}%`}</Text>
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, "缓存命中", "Cache hit")}</Text>
          </>
        }
      />
      <View style={[{ gap: 10, minWidth: 0 }, compact ? { width: "100%" } : { flex: 1 }]}>
        {segments.map((segment) => (
          <View key={segment.key} style={{ gap: 4 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexGrow: 1, maxWidth: "100%" }}>
                <View style={{ width: 8, height: 8, borderRadius: 2, backgroundColor: segment.color }} />
                <Text style={{ flexShrink: 1, minWidth: 0, fontSize: 13, color: theme.colors.foreground }}>{names[segment.key as keyof typeof names]}</Text>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", maxWidth: "100%", gap: 8 }}>
                <Text style={{ maxWidth: "100%", fontSize: 15, fontWeight: "700", color: theme.colors.foreground, fontVariant: ["tabular-nums"] }}>{formatTokens(segment.value)} tok</Text>
                <Text style={{ maxWidth: "100%", fontSize: 12, color: theme.colors.foregroundMuted, fontVariant: ["tabular-nums"] }}>{total > 0 ? `${Math.round((segment.value / total) * 100)}%` : "—"}</Text>
              </View>
            </View>
            <ShareBar theme={theme} height={3} segments={[{ key: segment.key, value: segment.value, color: segment.color }]} />
          </View>
        ))}
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, "缓存读通常占大头，输出才是实际生成量。", "Cache reads usually dominate; output is what gets generated.")}</Text>
      </View>
    </View>
  );
}

interface RankGroup {
  key: string;
  label: string;
  value: number;
  requests: number;
  cost: number;
  agents: Set<string>;
}

function groupModels(models: readonly UsageModelItem[]): RankGroup[] {
  const map = new Map<string, RankGroup>();
  for (const model of models) {
    const key = model.model || "unknown";
    const group = map.get(key) ?? { key, label: key, value: 0, requests: 0, cost: 0, agents: new Set<string>() };
    group.value += model.totalTokens;
    group.requests += model.requests;
    group.cost += model.costUsd;
    group.agents.add(model.agent);
    map.set(key, group);
  }
  return [...map.values()];
}

function groupProjects(projects: readonly UsageProjectItem[]): RankGroup[] {
  return projects.map((project) => ({
    key: project.project || "unknown",
    label: shortProject(project.project) || "—",
    value: project.totalTokens,
    requests: project.requests,
    cost: 0,
    agents: new Set<string>(),
  }));
}

function metricOf(group: RankGroup, metric: ValueMetric): number {
  return metric === "tokens" ? group.value : metric === "requests" ? group.requests : group.cost;
}

function RankCard({
  data,
  theme,
  locale,
  compact,
  kind,
}: CardProps & { kind: "model" | "project" }) {
  const [metric, setMetric] = useState<ValueMetric>("tokens");
  const [view, setView] = useState<"rank" | "pareto">("rank");
  const source = kind === "model" ? data.models : data.projects;
  const groups = useMemo(() => (kind === "model" ? groupModels(data.models ?? []) : groupProjects(data.projects ?? [])), [data.models, data.projects, kind]);
  const sorted = useMemo(() => [...groups].filter((group) => metricOf(group, metric) > 0).sort((a, b) => metricOf(b, metric) - metricOf(a, metric)), [groups, metric]);
  const total = sum(sorted.map((group) => metricOf(group, metric)));
  const rows = sorted.map((group) => ({
    key: group.key,
    label: group.label,
    sub: kind === "model" ? [...group.agents].map(agentShort).join(" · ") : `${formatCount(group.requests)} ${pick(locale, "请求", "req")}`,
    value: metricOf(group, metric),
    color: kind === "model" ? agentColor([...group.agents][0] ?? "codex") : TOKEN_COLORS.cacheRead,
  }));
  const pareto = useMemo(() => {
    let running = 0;
    return sorted.map((group) => {
      running += metricOf(group, metric);
      return {
        key: group.key,
        label: group.label.slice(0, 10),
        value: total > 0 ? (running / total) * 100 : 0,
        detail: group.label,
      };
    });
  }, [sorted, metric, total]);
  if (!source) return <Empty theme={theme} text={missingDataText(locale)} />;
  const formatter = (value: number) => (metric === "tokens" ? formatTokens(value) : metric === "requests" ? formatCount(value) : formatUsd(value));
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: compact ? "column" : "row", justifyContent: "space-between", gap: 6, flexWrap: "wrap" }}>
        <MetricSwitch
          theme={theme}
          compact={compact}
          value={view}
          options={[
            { value: "rank", label: pick(locale, "排行", "Rank") },
            { value: "pareto", label: pick(locale, "集中度", "Concentration") },
          ]}
          onChange={setView}
        />
        <MetricSwitch
          theme={theme}
          compact={compact}
          value={metric}
          options={[
            { value: "tokens", label: pick(locale, "Token", "Tokens") },
            { value: "requests", label: pick(locale, "请求", "Requests") },
            ...(kind === "model" ? [{ value: "cost" as const, label: pick(locale, "成本", "Cost") }] : []),
          ]}
          onChange={setMetric}
        />
      </View>
      <View style={{ flexDirection: "row", alignItems: "baseline", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ maxWidth: "100%", fontSize: 16, fontWeight: "700", color: theme.colors.foreground, fontVariant: ["tabular-nums"] }}>
          {pick(locale, "合计", "Total")} {formatter(total)}
        </Text>
        <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{pick(locale, `共 ${sorted.length} 项`, `${sorted.length} items`)}</Text>
      </View>
      {sorted.length === 0 ? (
        <Empty theme={theme} text={pick(locale, "当前范围没有可排行的数据。", "Nothing to rank in this range.")} />
      ) : view === "pareto" ? (
        <TrendChart theme={theme} points={pareto} color={kind === "model" ? agentColor("codex") : TOKEN_COLORS.cacheRead} format={(value) => `${value.toFixed(0)}%`} mode="line" average={false} height={110} compact />
      ) : (
        <RankedRows theme={theme} rows={rows} format={formatter} limit={6} compact={compact} emptyText="" locale={locale} />
      )}
    </View>
  );
}

export function ModelRankCard(props: CardProps) {
  return <RankCard {...props} kind="model" />;
}

export function ProjectRankCard(props: CardProps) {
  return <RankCard {...props} kind="project" />;
}

function MatrixLabels({ rows, cols, theme, locale }: Pick<CardProps, "theme" | "locale"> & { rows: string[]; cols: string[] }) {
  if (!rows.length || !cols.length) return null;
  const text = { fontSize: 12, lineHeight: 16, color: theme.colors.foregroundMuted };
  return (
    <View style={{ gap: 3 }}>
      <Text style={text}>{pick(locale, "行：", "Rows: ")}{rows.join(" · ")}</Text>
      <Text style={text}>{pick(locale, "列：", "Columns: ")}{cols.join(" · ")}</Text>
    </View>
  );
}

export function AgentModelCard({ data, theme, locale, compact }: CardProps) {
  const pairs = data.agentModels;
  const agents = data.agents;
  if (!pairs || !agents) return <Empty theme={theme} text={missingDataText(locale)} />;
  const agentLabel = (key: string) => agents.find((agent) => agent.id === key)?.label ?? agentShort(key);
  return (
    <View style={{ gap: 6 }}>
      <MatrixHeatmap
        theme={theme}
        rows={pairs.rows}
        cols={pairs.cols}
        values={pairs.tokens}
        color={agentColor("codex")}
        format={formatTokens}
        rowLabel={agentLabel}
        colLabel={(key) => key}
        compact={compact}
        locale={locale}
      />
      <MatrixLabels rows={pairs.rows.map(agentLabel)} cols={pairs.cols} theme={theme} locale={locale} />
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, "Top 8 Agent × Top 8 模型。", "Top 8 agents × top 8 models.")}</Text>
    </View>
  );
}

export function ProjectAgentCard({ data, theme, locale, compact }: CardProps) {
  const pairs = data.projectAgents;
  if (!pairs) return <Empty theme={theme} text={missingDataText(locale)} />;
  return (
    <View style={{ gap: 6 }}>
      <MatrixHeatmap
        theme={theme}
        rows={pairs.rows}
        cols={pairs.cols}
        values={pairs.tokens}
        color={agentColor("opencode")}
        format={formatTokens}
        rowLabel={(key) => shortProject(key)}
        colLabel={(key) => agentShort(key)}
        compact={compact}
        locale={locale}
      />
      <MatrixLabels rows={pairs.rows.map(shortProject)} cols={pairs.cols.map(agentShort)} theme={theme} locale={locale} />
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, "Top 8 项目 × Top 8 Agent。", "Top 8 projects × top 8 agents.")}</Text>
    </View>
  );
}

export function TreemapCard({ data, theme, locale, compact }: CardProps) {
  const [kind, setKind] = useState<"project" | "model">("project");
  const agentModels = data.agentModels;
  const projectAgents = data.projectAgents;
  const items = useMemo(() => {
    if (!agentModels || !projectAgents) return [];
    if (kind === "project") {
      return projectAgents.rows.map((project, rowIndex) => {
        const parts = projectAgents.cols.map((agent, colIndex) => ({
          key: agent,
          value: projectAgents.tokens[rowIndex]?.[colIndex] ?? 0,
          color: agentColor(agent),
        }));
        return {
          key: project,
          label: shortProject(project),
          value: sum(parts.map((part) => part.value)),
          parts,
        };
      });
    }
    return agentModels.cols.map((model, colIndex) => {
      const parts = agentModels.rows.map((agent, rowIndex) => ({
        key: agent,
        value: agentModels.tokens[rowIndex]?.[colIndex] ?? 0,
        color: agentColor(agent),
      }));
      return {
        key: model,
        label: model,
        value: sum(parts.map((part) => part.value)),
        parts,
      };
    });
  }, [agentModels, projectAgents, kind]);
  if (!data.agents || !agentModels || !projectAgents) return <Empty theme={theme} text={missingDataText(locale)} />;
  return (
    <View style={{ gap: 7 }}>
      <View style={{ flexDirection: compact ? "column" : "row", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <MetricSwitch
          theme={theme}
          compact={compact}
          value={kind}
          options={[
            { value: "project", label: pick(locale, "项目", "Projects") },
            { value: "model", label: pick(locale, "模型", "Models") },
          ]}
          onChange={setKind}
        />
        <Legend
          theme={theme}
          items={data.agents.filter((agent) => agent.totalTokens > 0).map((agent) => ({ key: agent.id, label: agent.label, color: agentColor(agent.id) }))}
        />
      </View>
      <Treemap theme={theme} items={items} compact={compact} locale={locale} />
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, "面积代表总量，内部颜色按 Agent 切分；只显示 Top 8。", "Area is total, colour splits by agent; top 8 only.")}</Text>
    </View>
  );
}
