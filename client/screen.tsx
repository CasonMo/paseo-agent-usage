import { openExternalUrl, useActionHandler, useActionScope, usePaseo, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { TextStyle, ViewStyle } from "react-native";
import { Pressable, ScrollView, Text, View } from "react-native";
import {
  AGENT_IDS,
  AGENT_LABELS,
  USAGE_CUSTOM_RANGE_MAX_DAYS,
  isValidUsageCustomRange,
  type UsageGranularity,
  type UsageOrigin,
  type UsageQueryInput,
  type UsageRangeKey,
} from "../shared/usage";
import { ConfigScreen } from "./config";
import { Dashboard, type DashboardExitRequest, type DashboardViewState } from "./dashboard";
import { fromView, seriesCoverage } from "./dashboard-data";
import {
  canKeepPreviousModel,
  loadFailureMode,
  planCardReuse,
  type DashboardScope,
  type DashboardViewSnapshot,
  type ScreenExit,
} from "./dashboard-model";
import { useDashboardState } from "./dashboard-state";
import { DateRangePicker } from "./date-range";
import { PREFS_QUERY_KEY, useRefreshUsage, useSetPrefs, useUpdateCheck, useUsageView } from "./data";
import { useI18n } from "./i18n";
import { ISSUE_URL, PULL_REQUEST_URL } from "./links";
import { AnchoredPopover, type AnchorRect } from "./popover";
import { originStatusText } from "./views/status";

type SelectKey = "device" | "agent" | "range" | "granularity";
type PopoverState = { kind: "select"; key: SelectKey; rect: AnchorRect } | { kind: "date"; rect: AnchorRect };
interface SelectOption { value: string; label: string }
interface SelectSpec { value: string; options: SelectOption[]; onSelect: (value: string) => void }
type ViewInput = Extract<UsageQueryInput, { kind: "view" }>;
type ViewAgentId = NonNullable<ViewInput["agent"]>;

const RANGE_KEYS: UsageRangeKey[] = ["24h", "today", "7d", "30d", "12w", "12m", "custom"];
const RANGE_LABEL_KEYS = ["range.24h", "range.today", "range.7d", "range.30d", "range.12w", "range.12m", "range.custom"] as const;
const GRANULARITY_KEYS: UsageGranularity[] = ["hour", "day", "week", "month"];
const GRANULARITY_LABEL_KEYS = ["granularity.hour", "granularity.day", "granularity.week", "granularity.month"] as const;

function isAgentId(value: string): value is ViewAgentId {
  return AGENT_IDS.includes(value);
}

function defaultCustomRange(): { from: string; to: string } {
  const today = new Date();
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
  const key = (date: Date) => {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  };
  return { from: key(start), to: key(today) };
}

function openCommunityLink(url: string) {
  void openExternalUrl(url).catch((error) => {
    console.error("Failed to open Agent Usage community link", error);
  });
}

function measureInto(root: View | null, node: View | null, done: (rect: AnchorRect) => void) {
  const finish = (x: number, y: number, width: number, height: number) => {
    if (root && typeof root.measureInWindow === "function") {
      root.measureInWindow((rootX, rootY) => done({ x: x - rootX, y: y - rootY, width, height }));
      return;
    }
    done({ x, y, width, height });
  };
  if (node && typeof node.measureInWindow === "function") node.measureInWindow(finish);
  else done({ x: 0, y: 0, width: 0, height: 0 });
}

interface ViewSnapshot extends DashboardViewSnapshot {
  paseo: unknown;
  queryClient: unknown;
}

const NO_ORIGINS: UsageOrigin[] = [];
const NO_AGENTS: ReadonlyArray<{ id: string; label: string }> = [];

function scopeKeyOf(input: ViewInput): string {
  return JSON.stringify([
    input.range,
    input.origin ?? null,
    input.agent ?? null,
    input.from ?? null,
    input.to ?? null,
  ]);
}

export function UsageScreen(props: PluginScreenProps) {
  const { theme, layout } = props;
  const [range, setRange] = useState<UsageRangeKey | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [device, setDevice] = useState<string>("aggregate");
  const [tab, setTab] = useState<ViewAgentId | "overview">("overview");
  const [granularity, setGranularity] = useState<UsageGranularity | null>(null);
  const [customFrom, setCustomFrom] = useState<string>("");
  const [customTo, setCustomTo] = useState<string>("");
  const [showNotes, setShowNotes] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const [dismissingCommunity, setDismissingCommunity] = useState(false);
  const [popover, setPopover] = useState<PopoverState | null>(null);
  const [screenBox, setScreenBox] = useState({ width: 0, height: 0 });
  const screenRef = useRef<View>(null);
  const dateButton = useRef<View>(null);
  const openSelect: SelectKey | null = popover?.kind === "select" ? popover.key : null;
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const trialHost = { hostId: props.host.id, paseo, queryClient };
  const requestExit = useRef<DashboardExitRequest>(null);
  const settingsButton = useRef<View>(null);
  const setPrefs = useSetPrefs();
  const toast = useToast();
  const updateQuery = useUpdateCheck();
  const { locale, t } = useI18n();
  const scope: DashboardScope = tab === "overview" ? "aggregate" : "agent";
  const dashboardState = useDashboardState(scope);
  const { prefsQuery, prefsReady, parts } = dashboardState;
  const effectiveRange = range ?? prefsQuery.data?.defaultRange ?? "7d";
  const effectiveGranularity = granularity ?? prefsQuery.data?.defaultGranularity ?? "day";
  const fallbackCustom = useMemo(() => defaultCustomRange(), []);
  const appliedCustomRef = useRef(fallbackCustom);
  const customSelectionReady = isValidUsageCustomRange(customFrom, customTo);
  const appliedCustom = effectiveRange === "custom" && customSelectionReady ? { from: customFrom, to: customTo } : appliedCustomRef.current;
  const customPaused = effectiveRange === "custom" && (customFrom !== "" || customTo !== "") && !customSelectionReady;
  const customSpanInvalid = effectiveRange === "custom" && customFrom !== "" && customTo !== "" && !customSelectionReady;
  const requestGranularity = parts.includes("series") ? effectiveGranularity : null;
  const viewInput = useMemo<ViewInput>(() => {
    const custom = effectiveRange === "custom" ? { from: appliedCustom.from, to: appliedCustom.to } : {};
    return {
      kind: "view",
      range: effectiveRange,
      parts,
      ...custom,
      ...(requestGranularity ? { granularity: requestGranularity } : {}),
      ...(device !== "aggregate" ? { origin: device } : {}),
      ...(tab !== "overview" ? { agent: tab } : {}),
    };
  }, [effectiveRange, appliedCustom.from, appliedCustom.to, requestGranularity, parts, device, tab]);
  const queryEnabled = !showSettings && prefsReady && !customPaused;
  const query = useUsageView(viewInput, queryEnabled);
  const lifecycle = useMemo(
    () => ({ paseo, queryClient, view: viewInput, enabled: queryEnabled, active: false, query }),
    [paseo, queryClient, viewInput, queryEnabled],
  );
  const lifecycleRef = useRef(lifecycle);
  useLayoutEffect(() => {
    if (effectiveRange === "custom" && customSelectionReady) appliedCustomRef.current = { from: customFrom, to: customTo };
  }, [effectiveRange, customSelectionReady, customFrom, customTo]);
  useLayoutEffect(() => {
    lifecycleRef.current = lifecycle;
    lifecycle.active = true;
    return () => {
      lifecycle.active = false;
    };
  }, [lifecycle]);
  useLayoutEffect(() => {
    lifecycleRef.current.query = query;
  });
  const expectedAgent = tab === "overview" ? undefined : tab;
  const matched = query.data && query.data.agent === expectedAgent ? query.data : undefined;
  const viewResult =
    matched &&
    (device === "aggregate" || matched.origins.some((origin) => origin.id === device)) &&
    (tab === "overview" || matched.availableAgents.some((agent) => agent.id === tab))
      ? matched
      : undefined;
  const currentModel = viewResult ? fromView(viewResult, scope) : null;
  const pageId = dashboardState.active?.page.id ?? null;
  const scopeKey = scopeKeyOf(viewInput);
  const snapshotRef = useRef<ViewSnapshot | null>(null);
  useLayoutEffect(() => {
    if (!viewResult) return;
    snapshotRef.current = {
      paseo,
      queryClient,
      result: viewResult,
      pageId,
      scope,
      agent: viewInput.agent ?? null,
      origin: viewInput.origin ?? null,
      scopeKey,
      granularity: viewInput.granularity ?? "day",
    };
  }, [viewResult, paseo, queryClient, pageId, scope, scopeKey, viewInput.granularity]);
  const savedSnapshot =
    snapshotRef.current && snapshotRef.current.paseo === paseo && snapshotRef.current.queryClient === queryClient
      ? snapshotRef.current
      : null;
  const meta = matched ?? savedSnapshot?.result ?? null;
  const previous: DashboardViewSnapshot | null = savedSnapshot;
  const reuseModel =
    !currentModel && previous && canKeepPreviousModel(previous, { pageId, scope, agent: viewInput.agent ?? null, origin: viewInput.origin ?? null })
      ? fromView(previous.result, previous.scope)
      : null;
  const reusePlan = reuseModel
    ? planCardReuse(dashboardState.cards, scope, { pageId, scopeKey, granularity: requestGranularity ?? "day" }, previous)
    : null;
  const reusableIds = currentModel ? null : reusePlan?.reusable ?? null;
  const hasReusable = Boolean(reusePlan && reusePlan.reusable.size > 0);

  useEffect(() => {
    if (!matched) return;
    if (device !== "aggregate" && !matched.origins.some((origin) => origin.id === device)) setDevice("aggregate");
    if (tab !== "overview" && !matched.availableAgents.some((agent) => agent.id === tab)) setTab("overview");
  }, [matched, device, tab]);
  useEffect(() => {
    if (effectiveRange !== "custom" || customFrom !== "" || customTo !== "") return;
    setCustomFrom(fallbackCustom.from);
    setCustomTo(fallbackCustom.to);
  }, [effectiveRange, customFrom, customTo, fallbackCustom]);

  function chooseRange(next: UsageRangeKey, rect?: AnchorRect | null) {
    setRange(next);
    if (next === "custom" && (!customFrom || !customTo)) {
      const defaults = defaultCustomRange();
      setCustomFrom(defaults.from);
      setCustomTo(defaults.to);
    }
    setPopover(next === "custom" && rect ? { kind: "date", rect } : null);
  }

  function toggleMenu(key: SelectKey, node: View | null) {
    if (popover?.kind === "select" && popover.key === key) {
      setPopover(null);
      return;
    }
    measureInto(screenRef.current, node, (rect) => setPopover({ kind: "select", key, rect }));
  }

  function toggleDatePanel(node: View | null) {
    if (popover?.kind === "date") {
      setPopover(null);
      return;
    }
    measureInto(screenRef.current, node, (rect) => setPopover({ kind: "date", rect }));
  }
  const refreshUsage = useRefreshUsage();
  const actionScope = useActionScope("usage");

  function refreshNow() {
    if (lifecycleRef.current !== lifecycle || !lifecycle.active || !lifecycle.enabled) return;
    const isCurrent = () => lifecycleRef.current === lifecycle && lifecycle.active && lifecycle.enabled;
    void refreshUsage({}).then(
      () => {
        if (!isCurrent()) return;
        void lifecycle.query.refetch();
      },
      () => {
        if (!isCurrent()) return;
        toast.error(t("refresh.requestFailed"));
      },
    );
  }

  useActionHandler("refresh", refreshNow, { scope: actionScope });
  useActionHandler("date-range", () => chooseRange("custom"), { scope: actionScope });

  async function dismissCommunityBanner() {
    const current = prefsQuery.data;
    if (!current || dismissingCommunity) return;
    setDismissingCommunity(true);
    const next = { ...current, coCreateDismissed: true };
    try {
      await queryClient.cancelQueries({ queryKey: PREFS_QUERY_KEY });
      const result = await setPrefs(next);
      if (!result.saved) {
        toast.error(result.error ?? t("community.dismissFailed"));
        return;
      }
      queryClient.setQueryData(PREFS_QUERY_KEY, next);
    } catch {
      toast.error(t("community.dismissFailed"));
    } finally {
      setDismissingCommunity(false);
    }
  }

  const localLabel = prefsQuery.data?.localAlias || t("origin.local");
  const ranges = useMemo(() => RANGE_KEYS.map((key, index) => ({ key, label: t(RANGE_LABEL_KEYS[index]) })), [t]);
  const rangeDisplay = useMemo(() => {
    const customLabel = t("range.custom");
    if (effectiveRange !== "custom" || !customFrom || !customTo) return ranges.find((item) => item.key === effectiveRange)?.label ?? effectiveRange;
    return `${customLabel} ${customFrom.replace(/-/g, "/")}-${customTo.replace(/-/g, "/")}`;
  }, [effectiveRange, customFrom, customTo, ranges, t]);
  const granularities = useMemo(
    () => GRANULARITY_KEYS.map((key, index) => ({ value: key, label: t(GRANULARITY_LABEL_KEYS[index]) })),
    [t],
  );
  const compact = layout.compact;
  const styles = useMemo(
    () =>
      ({
        screen: { flex: 1, backgroundColor: theme.colors.surface0 },
        content: { padding: compact ? 12 : 24, gap: compact ? 12 : 16, paddingBottom: 48 },
        headerRow: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" },
        headerActions: { flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 8, flexShrink: 1, flexWrap: "wrap" },
        subtitle: { fontSize: 11, color: theme.colors.foregroundMuted },
        buttonRow: { flexDirection: "row", gap: 8 },
        refreshButton: {
          minHeight: 36,
          justifyContent: "center",
          paddingHorizontal: 14,
          borderRadius: 999,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
        },
        refreshText: { fontSize: 13, fontWeight: "500", color: theme.colors.foreground },
        toolbar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 8, flexShrink: 1 },
        dateButton: { minHeight: 36, justifyContent: "center", paddingHorizontal: 14, borderRadius: 999, backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1 },
        dateButtonText: { fontSize: 13, fontWeight: "500", color: theme.colors.foreground },
        communityBanner: {
          flexDirection: "row",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
          borderLeftColor: theme.colors.accent,
          borderWidth: 1,
          borderLeftWidth: 3,
          borderRadius: 16,
          paddingHorizontal: 14,
          paddingVertical: 10,
        },
        communityBody: { flex: 1, minWidth: compact ? "100%" : 240, flexDirection: "row", alignItems: "center", gap: 8 },
        communityText: { flex: 1, fontSize: 13, color: theme.colors.foreground, lineHeight: 18 },
        communityTitle: { color: theme.colors.accent, fontWeight: "700" },
        communityActions: { flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" },
        communityAction: {
          minHeight: 34,
          justifyContent: "center",
          paddingHorizontal: 8,
          paddingVertical: 5,
          borderRadius: 6,
          backgroundColor: theme.colors.surface1,
        },
        communityActionText: { fontSize: 12, fontWeight: "600", color: theme.colors.accent },
        communityDismiss: { minWidth: 28, minHeight: 28, alignItems: "center", justifyContent: "center", paddingHorizontal: 4, paddingVertical: 2 },
        communityDismissText: { fontSize: 13, color: theme.colors.foregroundMuted },
        banner: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 12, padding: 14, gap: 4 },
        bannerText: { fontSize: 13, lineHeight: 20, color: theme.colors.foregroundMuted },
        errorBanner: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 12, padding: 14 },
        scanErrorText: { fontSize: 13, lineHeight: 20, color: theme.colors.statusWarning },
        retryButton: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: theme.colors.surface2 },
        retryText: { fontSize: 12, fontWeight: "600", color: theme.colors.foreground },
        updateBanner: {
          flexDirection: "row",
          alignItems: "center",
          gap: 8,
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 12,
          paddingHorizontal: 14,
          paddingVertical: 10,
        },
        updateText: { flex: 1, fontSize: 13, color: theme.colors.foreground, lineHeight: 20 },
        updateDismiss: { paddingHorizontal: 4, paddingVertical: 2 },
        updateDismissText: { fontSize: 13, color: theme.colors.foregroundMuted },
        footer: { fontSize: 12, color: theme.colors.foregroundMuted, lineHeight: 18 },
        section: { backgroundColor: theme.colors.surface1, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 16, padding: 16, gap: 10 },
        sectionHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 },
        sectionTitle: { fontSize: 14, fontWeight: "600", color: theme.colors.foreground },
        notesToggle: { fontSize: 13, color: theme.colors.foregroundMuted },
        notesText: { fontSize: 13, color: theme.colors.foregroundMuted, lineHeight: 20 },
      }) satisfies Record<string, ViewStyle | TextStyle>,
    [theme, compact],
  );

  const origins = meta?.origins ?? NO_ORIGINS;
  const availableAgents = meta?.availableAgents ?? NO_AGENTS;
  const firstDay = meta?.firstDay ?? null;
  const scanning = meta?.scanning ?? false;
  const scanDone = meta?.scanDone ?? 0;
  const scanTotal = meta?.scanTotal ?? 0;
  const hasScanError = Boolean(meta?.scanError);
  const deviceTabs = useMemo(() => {
    const list: Array<{ id: string; label: string }> = [{ id: "aggregate", label: t("origin.aggregate") }];
    for (const origin of origins) {
      list.push({ id: origin.id, label: origin.id === "local" ? localLabel : origin.label });
    }
    return list;
  }, [origins, t, localLabel]);
  const hasDevice = device === "aggregate" || origins.some((origin) => origin.id === device);
  const activeDevice = matched && !hasDevice ? "aggregate" : device;
  const deviceLabel =
    activeDevice === "aggregate"
      ? t("origin.aggregate")
      : deviceTabs.find((item) => item.id === activeDevice)?.label ?? t("origin.unknown");
  const selectedOrigin = origins.find((origin) => origin.id === activeDevice) ?? null;
  const failedOrigins = origins.filter((origin) => origin.id !== "local" && origin.status === "error");

  const tabs = useMemo(() => {
    const list: Array<{ id: string; label: string }> = [{ id: "overview", label: t("tab.overview") }];
    for (const agent of availableAgents) {
      list.push({ id: agent.id, label: agent.label || AGENT_LABELS[agent.id] || t("origin.unknown") });
    }
    return list;
  }, [availableAgents, t]);
  const hasTab = tab === "overview" || availableAgents.some((agent) => agent.id === tab);
  const activeTab = matched && !hasTab ? "overview" : tab;
  const tabLabel = activeTab === "overview" ? t("tab.overview") : tabs.find((item) => item.id === activeTab)?.label ?? AGENT_LABELS[activeTab] ?? t("origin.unknown");

  function navigate(intent: ScreenExit) {
    if (intent.kind === "settings") {
      setShowSettings(true);
      return;
    }
    if (tab === "overview") dashboardState.enterAgentScope();
    setTab(intent.agentId);
  }

  const customIncomplete = customPaused && !customSpanInvalid;
  const failureMode = loadFailureMode({
    hasCurrentData: Boolean(currentModel),
    hasQueryData: Boolean(query.data),
    reusePlan,
    isError: query.isError,
    spanInvalid: customSpanInvalid,
  });
  const coverage = customSpanInvalid ? null : seriesCoverage(viewInput, currentModel?.series ?? reusePlan?.series);
  const retryDisabled = !queryEnabled || query.isFetching;
  const retryCurrent = () => {
    if (lifecycleRef.current !== lifecycle || !lifecycle.active || !lifecycle.enabled) return;
    if (lifecycle.query.isFetching) return;
    void lifecycle.query.refetch();
  };
  const refreshError = failureMode === "banner";
  const cardError = failureMode === "card" ? { onRetry: retryCurrent, retryDisabled } : null;
  const viewState: DashboardViewState = customSpanInvalid
    ? {
        kind: "notice",
        title: locale === "zh" ? "日期范围无效" : "Invalid date range",
        detail:
          locale === "zh"
            ? `自定义范围最多 ${USAGE_CUSTOM_RANGE_MAX_DAYS} 天，请重新选择。`
            : `Custom ranges are limited to ${USAGE_CUSTOM_RANGE_MAX_DAYS} days. Pick a valid range.`,
      }
    : failureMode === "blocked"
      ? { kind: "error", onRetry: retryCurrent, retryDisabled }
      : { kind: "ready" };
  const selectSpec: SelectSpec | null =
    openSelect === "device"
      ? {
          value: activeDevice,
          options: deviceTabs.map((item) => ({ value: item.id, label: item.label })),
          onSelect: (value) => {
            setDevice(value);
            setPopover(null);
          },
        }
      : openSelect === "agent"
        ? {
            value: activeTab,
            options: tabs.map((item) => ({ value: item.id, label: item.label })),
            onSelect: (value) => {
              if (value === activeTab || value === tab) {
                setPopover(null);
                return;
              }
              setPopover(null);
              if (value === "overview") setTab("overview");
              else if (isAgentId(value)) requestExit.current?.(trialHost, { kind: "agent", agentId: value });
            },
          }
        : openSelect === "range"
          ? {
              value: effectiveRange,
              options: ranges.map((item) => ({ value: item.key, label: item.label })),
              onSelect: (value) => chooseRange(value as UsageRangeKey, popover?.kind === "select" ? popover.rect : null),
            }
          : openSelect === "granularity"
            ? {
                value: effectiveGranularity,
                options: granularities.map((item) => ({ value: item.value, label: item.label })),
                onSelect: (value) => {
                  setGranularity(value as UsageGranularity);
                  setPopover(null);
                },
              }
            : null;

  if (showSettings) {
    return <ConfigScreen {...props} onBack={() => setShowSettings(false)} />;
  }

  return (
    <View
      ref={screenRef}
      onLayout={({ nativeEvent }) => setScreenBox({ width: nativeEvent.layout.width, height: nativeEvent.layout.height })}
      style={styles.screen}
    >
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.headerRow}>
          <Text numberOfLines={1} style={[styles.subtitle, { flexShrink: 1, minWidth: 0 }]}>{firstDay ? t("app.subtitleSince", { day: firstDay }) : t("app.subtitle")}</Text>
          <View style={styles.headerActions}>
            <View style={styles.toolbar}>
              <CompactSelect
                theme={theme}
                compact={compact}
                label={t("toolbar.device")}
                value={deviceLabel}
                onPress={(node) => toggleMenu("device", node)}
              />
              <CompactSelect
                theme={theme}
                compact={compact}
                label={t("toolbar.agent")}
                value={tabLabel}
                onPress={(node) => toggleMenu("agent", node)}
              />
              <CompactSelect
                theme={theme}
                compact={compact}
                label={t("toolbar.range")}
                value={rangeDisplay}
                grow
                onPress={(node) => toggleMenu("range", node)}
              />
              <CompactSelect
                theme={theme}
                compact={compact}
                label={t("toolbar.granularity")}
                value={granularities.find((item) => item.value === effectiveGranularity)?.label ?? effectiveGranularity}
                onPress={(node) => toggleMenu("granularity", node)}
              />
              {effectiveRange === "custom" ? (
                <Pressable ref={dateButton} accessibilityRole="button" onPress={() => toggleDatePanel(dateButton.current)} style={styles.dateButton}>
                  <Text style={styles.dateButtonText}>{t("toolbar.editDates")}</Text>
                </Pressable>
              ) : null}
            </View>
            <View style={styles.buttonRow}>
              <Pressable
                ref={settingsButton}
                accessibilityRole="button"
                accessibilityLabel={t("app.a11yOpenConfig")}
                style={styles.refreshButton}
                onPress={() => requestExit.current?.(trialHost, { kind: "settings" }, settingsButton.current)}
              >
                <Text style={styles.refreshText}>{t("app.config")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={t("app.a11yRefresh")}
                disabled={!queryEnabled}
                accessibilityState={{ disabled: !queryEnabled }}
                style={[styles.refreshButton, !queryEnabled ? { opacity: 0.45 } : null]}
                onPress={refreshNow}
              >
                <Text style={styles.refreshText}>{query.isFetching ? t("app.refreshing") : t("app.refresh")}</Text>
              </Pressable>
            </View>
          </View>
        </View>

        {prefsQuery.data && !prefsQuery.data.coCreateDismissed ? (
          <View style={styles.communityBanner}>
            <View style={styles.communityBody}>
              <Icon name="Sparkles" size={15} color={theme.colors.accent} />
              <Text style={styles.communityText}>
                <Text style={styles.communityTitle}>{t("community.title")}</Text>
                {` · ${t("community.hint")}`}
              </Text>
            </View>
            <View style={styles.communityActions}>
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={t("community.issueA11y")}
                hitSlop={6}
                onPress={() => openCommunityLink(ISSUE_URL)}
                style={styles.communityAction}
              >
                <Text style={styles.communityActionText}>{t("community.issue")}</Text>
              </Pressable>
              <Pressable
                accessibilityRole="link"
                accessibilityLabel={t("community.prA11y")}
                hitSlop={6}
                onPress={() => openCommunityLink(PULL_REQUEST_URL)}
                style={styles.communityAction}
              >
                <Text style={styles.communityActionText}>{t("community.pr")}</Text>
              </Pressable>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t("community.dismissA11y")}
              accessibilityState={{ disabled: dismissingCommunity }}
              disabled={dismissingCommunity}
              hitSlop={8}
              onPress={() => void dismissCommunityBanner()}
              style={styles.communityDismiss}
            >
              <Text style={styles.communityDismissText}>✕</Text>
            </Pressable>
          </View>
        ) : null}

        {updateQuery.data?.updateAvailable && !updateDismissed ? (
          <View style={styles.updateBanner}>
            <Text style={styles.updateText}>{t("update.available", { latest: updateQuery.data.latestVersion, current: updateQuery.data.currentVersion })}</Text>
            <Pressable accessibilityRole="button" accessibilityLabel={t("update.dismiss")} onPress={() => setUpdateDismissed(true)} style={styles.updateDismiss}>
              <Text style={styles.updateDismissText}>✕</Text>
            </Pressable>
          </View>
        ) : null}

        {activeDevice !== "aggregate" && selectedOrigin ? (
          <Text style={styles.footer}>
            {selectedOrigin.id === "local" ? localLabel : selectedOrigin.label} · {originStatusText(t, selectedOrigin.status, selectedOrigin.lastPullAt)}
          </Text>
        ) : null}
        {activeDevice === "aggregate"
          ? failedOrigins.map((origin) => (
              <Text key={origin.id} style={styles.footer}>
                {t("origin.pullFailed", { label: origin.label })}
              </Text>
            ))
          : null}

        {customIncomplete ? (
          <View style={styles.banner}>
            <Text style={styles.bannerText}>{customFrom ? `${customFrom} ~ ${t("date.incomplete")}` : t("date.pickStart")}</Text>
            {currentModel || hasReusable ? (
              <Text style={styles.bannerText}>{t("date.lastApplied", { from: appliedCustom.from, to: appliedCustom.to })}</Text>
            ) : null}
          </View>
        ) : null}

        {scanning ? (
          <View style={styles.banner}>
            <Text style={styles.bannerText}>
              {t("scan.scanning", { done: scanDone, total: Math.max(scanTotal, 1) })}
              {firstDay ? "" : t("scan.firstHint")}
            </Text>
          </View>
        ) : null}
        {hasScanError && !scanning ? (
          <View style={styles.banner}>
            <Text style={styles.bannerText}>{t("scan.error")}</Text>
            {meta?.scanError ? <Text style={styles.scanErrorText}>{meta.scanError}</Text> : null}
          </View>
        ) : null}

        {coverage ? (
          <View style={styles.banner}>
            <Text style={styles.bannerText}>{t("series.truncated", { from: coverage.from, to: coverage.to })}</Text>
          </View>
        ) : null}

        {refreshError ? (
          <View style={styles.errorBanner}>
            <Text style={styles.bannerText}>{t("refresh.failed")}</Text>
            <Pressable
              accessibilityRole="button"
              disabled={retryDisabled}
              accessibilityState={{ disabled: retryDisabled }}
              onPress={retryCurrent}
              style={[styles.retryButton, retryDisabled ? { opacity: 0.45 } : null]}
            >
              <Text style={styles.retryText}>{t("common.retry")}</Text>
            </Pressable>
          </View>
        ) : null}

        <Dashboard
          trialHost={trialHost}
          exitRef={requestExit}
          onExit={navigate}
          availableAgents={availableAgents}
          data={currentModel}
          reuseModel={reuseModel}
          reusableIds={reusableIds}
          cardError={cardError}
          state={dashboardState}
          view={viewState}
          theme={theme}
          compact={compact}
        />

        <View style={styles.section}>
          <Pressable style={styles.sectionHeader} onPress={() => setShowNotes((value) => !value)}>
            <Text style={styles.sectionTitle}>{t("notes.title")}</Text>
            <Text style={styles.notesToggle}>{showNotes ? t("notes.collapse") : t("notes.expand")}</Text>
          </Pressable>
          {showNotes ? (
            <View style={{ gap: 6 }}>
              <Text style={styles.notesText}>{t("notes.item1")}</Text>
              <Text style={styles.notesText}>{t("notes.item2")}</Text>
              <Text style={styles.notesText}>{t("notes.item3")}</Text>
              <Text style={styles.notesText}>{t("notes.item4")}</Text>
              <Text style={styles.notesText}>{t("notes.item5")}</Text>
            </View>
          ) : (
            <Text style={styles.footer}>{t("notes.collapsedHint")}</Text>
          )}
        </View>
      </ScrollView>
      {popover?.kind === "select" && selectSpec ? (
        <AnchoredPopover
          theme={theme}
          placement={{
            anchor: popover.rect,
            panelWidth: Math.max(200, Math.min(320, popover.rect.width + 48)),
            screenWidth: screenBox.width,
            screenHeight: screenBox.height,
          }}
          estimatedHeight={selectSpec.options.length * 46 + 12}
          onClose={() => setPopover(null)}
          contentStyle={{ padding: 6, gap: 2 }}
        >
          {selectSpec.options.map((option) => {
            const active = option.value === selectSpec.value;
            return (
              <Pressable
                key={option.value}
                accessibilityRole="button"
                accessibilityState={{ selected: active }}
                onPress={() => selectSpec.onSelect(option.value)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  minHeight: 44,
                  paddingVertical: 10,
                  paddingHorizontal: 12,
                  borderRadius: 12,
                  backgroundColor: active ? theme.colors.surface2 : "transparent",
                }}
              >
                <Text style={{ flex: 1, fontSize: 14, color: active ? theme.colors.foreground : theme.colors.foregroundMuted, fontWeight: active ? "600" : "400" }}>
                  {option.label}
                </Text>
                {active ? <Text style={{ fontSize: 13, color: theme.colors.accent }}>✓</Text> : null}
              </Pressable>
            );
          })}
        </AnchoredPopover>
      ) : null}
      {popover?.kind === "date" ? (
        <DateRangePicker
          placement={{
            anchor: popover.rect,
            panelWidth: Math.max(332, Math.min(344, (screenBox.width || 400) - 16)),
            screenWidth: screenBox.width,
            screenHeight: screenBox.height,
          }}
          theme={theme}
          compact={compact}
          from={customFrom}
          to={customTo}
          onChange={(next) => {
            if (!next.from && !next.to) {
              setCustomFrom("");
              setCustomTo("");
              chooseRange("7d");
              return;
            }
            setRange("custom");
            setCustomFrom(next.from);
            setCustomTo(next.to);
          }}
          onClose={() => setPopover(null)}
        />
      ) : null}
    </View>
  );
}
function CompactSelect({
  theme,
  compact,
  label,
  value,
  onPress,
  grow = false,
}: {
  theme: PluginScreenProps["theme"];
  compact: boolean;
  label: string;
  value: string;
  onPress: (node: View | null) => void;
  grow?: boolean;
}) {
  const localRef = useRef<View>(null);
  return (
    <Pressable
      ref={localRef}
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${value}`}
      onPress={() => onPress(localRef.current)}
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        minHeight: compact ? 44 : 36,
        paddingHorizontal: 14,
        borderRadius: 999,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        maxWidth: compact ? (grow ? "100%" : "48%") : undefined,
      }}
    >
      <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{label}</Text>
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 13, fontWeight: "600", color: theme.colors.foreground }}>{value}</Text>
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>▾</Text>
    </Pressable>
  );
}
