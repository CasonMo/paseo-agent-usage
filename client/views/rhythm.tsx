import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { agentColor, agentShort, TOKEN_COLORS } from "../agents";
import { activeDays, streak } from "../dashboard-data";
import { formatCount, formatHour, formatTokens } from "../format";
import { CalendarDots, Empty, LedgerStrip, Legend, MatrixHeatmap, MetricSwitch, Punchcard, TrendChart, type LedgerCell } from "../visuals";
import { missingDataText, percentText, pick, sum, type CardProps } from "./shared";

type CalendarMetric = "tokens" | "requests" | "sessions";

const summaryRow = { flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 } as const;
const highlight = { maxWidth: "100%", fontSize: 15, lineHeight: 20, fontWeight: "600" } as const;

const weekdayLabels = (locale: CardProps["locale"]): string[] =>
  locale === "zh" ? ["周一", "周二", "周三", "周四", "周五", "周六", "周日"] : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function CalendarCard({ data, theme, locale, compact }: CardProps) {
  const [metric, setMetric] = useState<CalendarMetric>("tokens");
  const calendar = data.calendar;
  if (!calendar) return <Empty theme={theme} text={missingDataText(locale)} />;
  const values = metric === "tokens" ? calendar.tokens : metric === "requests" ? calendar.requests : calendar.sessions;
  const days = activeDays(calendar);
  const streaks = streak(calendar);
  return (
    <View style={{ gap: 7 }}>
      <View style={summaryRow}>
        <Text style={[highlight, { color: theme.colors.foreground }]}>
          {pick(locale, `连续 ${streaks.current} 天`, `${streaks.current}-day streak`)}
          <Text style={{ fontSize: 12, fontWeight: "400", color: theme.colors.foregroundMuted }}>{pick(locale, ` · ${days} 个活跃日`, ` · ${days} active days`)}</Text>
        </Text>
        <MetricSwitch
          theme={theme}
          compact={compact}
          value={metric}
          options={[
            { value: "tokens", label: pick(locale, "Token", "Tokens") },
            { value: "requests", label: pick(locale, "请求", "Requests") },
            { value: "sessions", label: pick(locale, "会话", "Sessions") },
          ]}
          onChange={setMetric}
        />
      </View>
      <CalendarDots
        theme={theme}
        calendar={calendar}
        values={values}
        color={metric === "tokens" ? TOKEN_COLORS.cacheRead : metric === "requests" ? TOKEN_COLORS.input : TOKEN_COLORS.output}
        compact={compact}
        locale={locale}
        formatValue={metric === "tokens" ? formatTokens : formatCount}
      />
    </View>
  );
}

type PunchMetric = "tokens" | "requests";

export function PunchcardCard({ data, theme, locale, compact }: CardProps) {
  const [metric, setMetric] = useState<PunchMetric>("tokens");
  const matrix = data.hourOfWeek;
  if (!matrix) return <Empty theme={theme} text={missingDataText(locale)} />;
  const values = metric === "tokens" ? matrix.tokens : matrix.requests;
  const peak = values.reduce((best, value, index) => (value > (values[best] ?? 0) ? index : best), 0);
  return (
    <View style={{ gap: 7 }}>
      <View style={summaryRow}>
        <Text style={[highlight, { color: theme.colors.foreground }]}>
          {pick(locale, `峰值 ${weekdayLabels(locale)[Math.floor(peak / 24)]} ${formatHour(peak % 24)}`, `Peak ${weekdayLabels(locale)[Math.floor(peak / 24)]} ${formatHour(peak % 24)}`)}
        </Text>
        <MetricSwitch
          theme={theme}
          compact={compact}
          value={metric}
          options={[
            { value: "tokens", label: pick(locale, "Token", "Tokens") },
            { value: "requests", label: pick(locale, "请求", "Requests") },
          ]}
          onChange={setMetric}
        />
      </View>
      <Punchcard theme={theme} matrix={matrix} values={values} color={TOKEN_COLORS.cacheRead} compact={compact} locale={locale} formatValue={metric === "tokens" ? formatTokens : formatCount} />
    </View>
  );
}

type HourMetric = "tokens" | "requests" | "sessions";

export function HourlyCard({ data, theme, locale, compact }: CardProps) {
  const [metric, setMetric] = useState<HourMetric>("tokens");
  const hourOfDay = data.hourOfDay;
  const sessionStarts = data.sessionStarts;
  if (!hourOfDay || !sessionStarts) return <Empty theme={theme} text={missingDataText(locale)} />;
  const values = metric === "tokens" ? hourOfDay.tokens : metric === "requests" ? hourOfDay.requests : sessionStarts;
  const peak = values.reduce((best, value, index) => (value > (values[best] ?? 0) ? index : best), 0);
  const formatter = metric === "sessions" ? formatCount : metric === "requests" ? formatCount : formatTokens;
  return (
    <View style={{ gap: 6 }}>
      <View style={summaryRow}>
        <Text style={[highlight, { color: theme.colors.foreground }]}>
          {pick(locale, `峰值 ${formatHour(peak)}`, `Peak ${formatHour(peak)}`)}
        </Text>
        <MetricSwitch
          theme={theme}
          compact={compact}
          value={metric}
          options={[
            { value: "tokens", label: pick(locale, "Token", "Tokens") },
            { value: "requests", label: pick(locale, "请求", "Requests") },
            { value: "sessions", label: pick(locale, "会话启动", "Session starts") },
          ]}
          onChange={setMetric}
        />
      </View>
      <TrendChart
        theme={theme}
        points={values.map((value, hour) => ({ key: `hour:${hour}`, label: formatHour(hour), value, detail: `${formatHour(hour)} · ${formatter(value)}` }))}
        color={TOKEN_COLORS.input}
        format={formatter}
        height={116}
        compact={compact}
      />
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
        {pick(
          locale,
          `合计 ${formatter(sum(values))}；会话启动按会话首次请求所在的本地小时统计。`,
          `Total ${formatter(sum(values))}; session starts use the local hour of the first request.`,
        )}
      </Text>
    </View>
  );
}

type WeekdayMetric = "tokens" | "requests";

export function WeekdayCard({ data, theme, locale, compact }: CardProps) {
  const [metric, setMetric] = useState<WeekdayMetric>("tokens");
  const weekday = data.weekday;
  if (!weekday) return <Empty theme={theme} text={missingDataText(locale)} />;
  const values = metric === "tokens" ? weekday.tokens : weekday.requests;
  const labels = weekdayLabels(locale);
  const formatter = metric === "tokens" ? formatTokens : formatCount;
  const peak = values.reduce((best, value, index) => (value > (values[best] ?? 0) ? index : best), 0);
  return (
    <View style={{ gap: 6 }}>
      <View style={summaryRow}>
        <Text style={[highlight, { color: theme.colors.foreground }]}>{pick(locale, `最活跃 ${labels[peak]}`, `Most active ${labels[peak]}`)}</Text>
        <MetricSwitch
          theme={theme}
          compact={compact}
          value={metric}
          options={[
            { value: "tokens", label: pick(locale, "Token", "Tokens") },
            { value: "requests", label: pick(locale, "请求", "Requests") },
          ]}
          onChange={setMetric}
        />
      </View>
      <TrendChart
        theme={theme}
        points={values.map((value, day) => ({ key: `weekday:${day}`, label: labels[day] ?? "", value, detail: `${labels[day]} · ${formatter(value)}` }))}
        color={TOKEN_COLORS.cacheRead}
        format={formatter}
        height={116}
        average={false}
        compact={compact}
      />
    </View>
  );
}

export function ActivityCard({ data, theme, locale, compact }: CardProps) {
  const calendar = data.calendar;
  if (!calendar) return <Empty theme={theme} text={missingDataText(locale)} />;
  const days = activeDays(calendar);
  const streaks = streak(calendar);
  const totalDays = calendar.tokens.length;
  const frequency = totalDays > 0 ? days / totalDays : 0;
  const recent = calendar.tokens.slice(-30);
  const cells: LedgerCell[] = [
    { key: "current", label: pick(locale, "当前连续", "Current streak"), value: `${streaks.current}`, sub: pick(locale, "天", "days") },
    { key: "longest", label: pick(locale, "最长连续", "Longest streak"), value: `${streaks.longest}`, sub: pick(locale, "天", "days") },
    { key: "active", label: pick(locale, "活跃天数", "Active days"), value: `${days}`, sub: pick(locale, `共 ${totalDays} 天`, `of ${totalDays} days`), spark: { values: recent, color: TOKEN_COLORS.cacheRead } },
    { key: "frequency", label: pick(locale, "使用频率", "Frequency"), value: percentText(frequency), sub: pick(locale, "按自然日", "calendar days") },
  ];
  return (
    <View style={{ gap: 7 }}>
      <LedgerStrip theme={theme} cells={cells} compact={compact} locale={locale} />
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, "以自然日计算；有 Token、请求或会话即视为活跃。", "Calendar days; any token, request or session counts as active.")}</Text>
    </View>
  );
}

export function TimeAgentCard({ data, theme, locale, compact }: CardProps) {
  const pairs = data.agentHours;
  if (!pairs) return <Empty theme={theme} text={missingDataText(locale)} />;
  return (
    <View style={{ gap: 6 }}>
      <Legend theme={theme} items={pairs.rows.map((agent) => ({ key: agent, label: agentShort(agent), color: agentColor(agent) }))} />
      <MatrixHeatmap
        theme={theme}
        rows={pairs.rows}
        cols={pairs.cols}
        values={pairs.tokens}
        color={agentColor("opencode")}
        format={formatTokens}
        rowLabel={(key) => agentShort(key)}
        colLabel={(key) => key}
        compact={compact}
        locale={locale}
      />
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, "每行是一个 Agent，每列是一个本地小时。", "Each row is an agent; each column is a local hour.")}</Text>
    </View>
  );
}
