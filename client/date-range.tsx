import { useMemo, useState } from "react";
import { Text, View } from "react-native";
import { USAGE_CUSTOM_RANGE_MAX_DAYS, isValidUsageCustomRange } from "../shared/usage";
import { useI18n } from "./i18n";
import { AnchoredPopover, type PopoverPlacement } from "./popover";
import { RADIUS, type Theme } from "./ui-kit";
import { DashboardButton } from "./visuals";

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

function dateKeyOf(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function parseKey(key: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Number.isNaN(date.getTime()) ? null : date;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function shiftDays(key: string, days: number): string {
  const anchor = parseKey(key) ?? new Date();
  return dateKeyOf(addDays(anchor, days));
}

const WEEK_LABELS: Record<"zh" | "en", string[]> = {
  zh: ["一", "二", "三", "四", "五", "六", "日"],
  en: ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"],
};

interface Preset {
  key: string;
  label: string;
  range: () => { from: string; to: string };
}

function buildWeeks(month: Date): Array<Array<{ key: string; day: number; inMonth: boolean }>> {
  const first = new Date(month.getFullYear(), month.getMonth(), 1);
  const offset = (first.getDay() + 6) % 7;
  const start = addDays(first, -offset);
  const rows: Array<Array<{ key: string; day: number; inMonth: boolean }>> = [];
  for (let row = 0; row < 6; row += 1) {
    const cells: Array<{ key: string; day: number; inMonth: boolean }> = [];
    for (let column = 0; column < 7; column += 1) {
      const date = addDays(start, row * 7 + column);
      cells.push({ key: dateKeyOf(date), day: date.getDate(), inMonth: date.getMonth() === month.getMonth() });
    }
    rows.push(cells);
  }
  return rows;
}

export function DateRangePicker({
  placement,
  theme,
  compact,
  from,
  to,
  onChange,
  onClose,
}: {
  placement: PopoverPlacement;
  theme: Theme;
  compact: boolean;
  from: string;
  to: string;
  onChange(next: { from: string; to: string }): void;
  onClose(): void;
}) {
  const { locale, t } = useI18n();
  const [draftFrom, setDraftFrom] = useState(from);
  const [draftTo, setDraftTo] = useState(to);
  const [cursor, setCursor] = useState(() => {
    const anchorDate = parseKey(from) ?? new Date();
    return new Date(anchorDate.getFullYear(), anchorDate.getMonth(), 1);
  });
  const [hover, setHover] = useState<string | null>(null);

  const today = dateKeyOf(new Date());
  const weeks = useMemo(() => buildWeeks(cursor), [cursor]);
  const complete = Boolean(draftFrom && draftTo && isValidUsageCustomRange(draftFrom, draftTo));
  const overLimit = Boolean(draftFrom && draftTo && !isValidUsageCustomRange(draftFrom, draftTo));
  const previewEnd = draftTo || (draftFrom && hover && hover >= draftFrom ? hover : "");
  const weekLabels = WEEK_LABELS[locale];

  const presets: Preset[] = useMemo(() => {
    const lastDays = (days: number) => () => ({ from: shiftDays(today, -(days - 1)), to: today });
    const monthStart = (offset: number) => {
      const now = parseKey(today) ?? new Date();
      return new Date(now.getFullYear(), now.getMonth() + offset, 1);
    };
    return [
      { key: "7", label: t("date.preset7"), range: lastDays(7) },
      { key: "14", label: t("date.preset14"), range: lastDays(14) },
      { key: "30", label: t("date.preset30"), range: lastDays(30) },
      { key: "90", label: t("date.preset90"), range: lastDays(90) },
      { key: "thisMonth", label: t("date.presetThisMonth"), range: () => ({ from: dateKeyOf(monthStart(0)), to: today }) },
      {
        key: "lastMonth",
        label: t("date.presetLastMonth"),
        range: () => ({ from: dateKeyOf(monthStart(-1)), to: dateKeyOf(addDays(monthStart(0), -1)) }),
      },
    ];
  }, [t, today]);

  function pickDay(key: string) {
    if (!draftFrom || draftTo) {
      setDraftFrom(key);
      setDraftTo("");
      return;
    }
    if (key < draftFrom) {
      setDraftFrom(key);
      setDraftTo("");
      return;
    }
    setDraftTo(key);
  }

  function apply() {
    if (!complete) return;
    onChange({ from: draftFrom, to: draftTo });
    onClose();
  }

  function applyPreset(preset: Preset) {
    onChange(preset.range());
    onClose();
  }

  return (
    <AnchoredPopover
      theme={theme}
      placement={placement}
      estimatedHeight={compact ? 392 : 424}
      onClose={onClose}
      contentStyle={{ padding: compact ? 10 : 12, gap: 8 }}
    >
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {presets.map((preset) => (
          <DashboardButton
            key={preset.key}
            theme={theme}
            onEscape={onClose}
            onPress={() => applyPreset(preset)}
            style={{
              paddingHorizontal: 10,
              borderRadius: RADIUS.pill,
              borderColor: theme.colors.border,
              backgroundColor: theme.colors.surface0,
            }}
          >
            <Text style={{ fontSize: 12, color: theme.colors.foreground }}>{preset.label}</Text>
          </DashboardButton>
        ))}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 4 }}>
        <DashboardButton
          theme={theme}
          accessibilityLabel={t("date.prevMonth")}
          onEscape={onClose}
          onPress={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() - 1, 1))}
          style={{ width: 44, height: 44, borderRadius: RADIUS.pill }}
        >
          <Text style={{ fontSize: 18, color: theme.colors.foreground }}>‹</Text>
        </DashboardButton>
        <Text accessibilityRole="header" style={{ fontSize: 14, fontWeight: "600", color: theme.colors.foreground }}>
          {t("date.ym", { year: cursor.getFullYear(), month: cursor.getMonth() + 1 })}
        </Text>
        <DashboardButton
          theme={theme}
          accessibilityLabel={t("date.nextMonth")}
          onEscape={onClose}
          onPress={() => setCursor(new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1))}
          style={{ width: 44, height: 44, borderRadius: RADIUS.pill }}
        >
          <Text style={{ fontSize: 18, color: theme.colors.foreground }}>›</Text>
        </DashboardButton>
      </View>

      <View style={{ flexDirection: "row" }}>
        {weekLabels.map((label) => (
          <Text key={label} style={{ flex: 1, textAlign: "center", fontSize: 12, color: theme.colors.foregroundMuted }}>
            {label}
          </Text>
        ))}
      </View>

      <View>
        {weeks.map((week, index) => (
          <View key={index} style={{ flexDirection: "row" }}>
            {week.map((cell) => {
              const isStart = cell.key === draftFrom;
              const isEnd = Boolean(previewEnd) && cell.key === previewEnd;
              const inRange = Boolean(draftFrom && previewEnd && cell.key >= draftFrom && cell.key <= previewEnd);
              const endpoint = isStart || isEnd;
              const isToday = cell.key === today;
              return (
                <View key={cell.key} style={{ flex: 1, paddingVertical: 1 }}>
                  <DashboardButton
                    theme={theme}
                    accessibilityRole="button"
                    accessibilityLabel={cell.key}
                    accessibilityState={{ selected: endpoint }}
                    onEscape={onClose}
                    onPress={() => pickDay(cell.key)}
                    onHoverIn={() => {
                      if (draftFrom && !draftTo) setHover(cell.key);
                    }}
                    onHoverOut={() => {
                      if (hover === cell.key) setHover(null);
                    }}
                    style={[
                      { flex: 1, height: 44, borderRadius: RADIUS.pill, borderColor: "transparent" },
                      inRange && !endpoint ? { backgroundColor: theme.colors.surface2 } : null,
                      endpoint ? { backgroundColor: theme.colors.accent } : null,
                    ]}
                  >
                    <Text
                      style={{
                        fontSize: 14,
                        fontVariant: ["tabular-nums"],
                        color: endpoint ? theme.colors.accentForeground : isToday ? theme.colors.accent : theme.colors.foreground,
                        fontWeight: endpoint || isToday ? "600" : "400",
                        opacity: cell.inMonth ? 1 : 0.45,
                      }}
                    >
                      {cell.day}
                    </Text>
                  </DashboardButton>
                </View>
              );
            })}
          </View>
        ))}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
        <Text style={{ flexShrink: 1, fontSize: 12, color: overLimit ? theme.colors.statusDanger : theme.colors.foregroundMuted }}>
          {overLimit
            ? t("date.spanInvalid", { days: USAGE_CUSTOM_RANGE_MAX_DAYS })
            : draftFrom
              ? draftTo
                ? `${draftFrom} ~ ${draftTo}`
                : t("date.pickEnd", { from: draftFrom })
              : t("date.pickStart")}
        </Text>
        {draftFrom || draftTo ? (
          <DashboardButton
            theme={theme}
            onEscape={onClose}
            onPress={() => {
              onChange({ from: "", to: "" });
              onClose();
            }}
            style={{ paddingHorizontal: 8 }}
          >
            <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{t("date.clear")}</Text>
          </DashboardButton>
        ) : null}
      </View>

      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
        <DashboardButton
          theme={theme}
          onEscape={onClose}
          onPress={onClose}
          style={{ paddingHorizontal: 14, borderRadius: RADIUS.pill, borderColor: theme.colors.border, backgroundColor: theme.colors.surface0 }}
        >
          <Text style={{ fontSize: 13, color: theme.colors.foreground }}>{t("common.cancel")}</Text>
        </DashboardButton>
        <DashboardButton
          theme={theme}
          disabled={!complete}
          onEscape={onClose}
          onPress={apply}
          style={{ paddingHorizontal: 18, borderRadius: RADIUS.pill, borderColor: theme.colors.accent, backgroundColor: theme.colors.accent }}
        >
          <Text style={{ fontSize: 13, fontWeight: "600", color: theme.colors.accentForeground }}>{t("date.apply")}</Text>
        </DashboardButton>
      </View>
    </AnchoredPopover>
  );
}
