import { useActionHandler, useActionScope, type PluginActionScope, type PluginScreenProps } from "@getpaseo/plugin/client";
import { useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode, type Ref } from "react";
import { Platform, Text, TextInput, View } from "react-native";
import { DASHBOARD_MAX_CARDS, DASHBOARD_MAX_PAGES } from "../shared/usage";
import type { DashboardCard, DashboardConfig, DashboardPage } from "../shared/usage";
import {
  addCard,
  addPage,
  cardDescription,
  cardTitle,
  CARD_CATALOG,
  currentLayoutTrial,
  deletePage,
  isCardId,
  moveCard,
  movePage,
  pageCopy,
  pageHint,
  pageTitle,
  PAGE_ORDER,
  planTrialExit,
  projectTrialCards,
  removeCard,
  renamePage,
  resetAll,
  resetPage,
  startLayoutTrial,
  toggleCardHidden,
  toggleCardSpan,
  togglePageHidden,
  trialTargetAvailable,
  updateLayoutTrial,
  type CardAdjustment,
  type CardId,
  type LayoutTrial,
  type PageId,
  type ScreenExit,
  type TrialAction,
  type TrialExitAction,
  type TrialHost,
  type TrialIntent,
} from "./dashboard-model";
import type { DashboardViewData } from "./dashboard-data";
import type { DashboardState, PersistDashboard } from "./dashboard-state";
import { CARD_GAP, cardSlotStyle, dashboardLayout } from "./dashboard-ui";
import { useI18n } from "./i18n";
import { RADIUS, cardSurface } from "./ui-kit";
import { CardFrame, CardStatus, DashboardButton, MetricColumns } from "./visuals";
import { focusAfterAction, hasButtonFocus } from "./web";
import { pick } from "./views/shared";
import {
  AnomalyCard,
  AgentShareCard,
  HostCompareCard,
  PeriodCompareCard,
  PulseCard,
  TrendCard,
} from "./views/overview";
import { AgentModelCard, ModelRankCard, ProjectAgentCard, ProjectRankCard, TokenCompositionCard, TreemapCard } from "./views/composition";
import { AvgRequestCard, CacheFlowCard, CacheHitCard, CostCard, CumulativeCard, EfficiencyQuadrantCard, IoStructureCard } from "./views/efficiency";
import { ActivityCard, CalendarCard, HourlyCard, PunchcardCard, TimeAgentCard, WeekdayCard } from "./views/rhythm";
import { RecentPaceCard, RequestLogCard, RequestSizeCard, SessionDistributionCard, SessionScatterCard, SessionTableCard, SwimlaneCard, TopSessionsCard } from "./views/sessions";
import { AgentRadarCard, BudgetCard, CoverageCard } from "./views/compare";
import type { CardProps } from "./views/shared";

const CARD_COMPONENTS: Record<CardId, ComponentType<CardProps>> = {
  pulse: PulseCard,
  trend: TrendCard,
  periodCompare: PeriodCompareCard,
  anomaly: AnomalyCard,
  agentShare: AgentShareCard,
  hostCompare: HostCompareCard,
  tokenComposition: TokenCompositionCard,
  modelRank: ModelRankCard,
  projectRank: ProjectRankCard,
  agentModel: AgentModelCard,
  projectAgent: ProjectAgentCard,
  treemap: TreemapCard,
  cacheHit: CacheHitCard,
  cacheFlow: CacheFlowCard,
  avgRequest: AvgRequestCard,
  ioStructure: IoStructureCard,
  efficiencyQuadrant: EfficiencyQuadrantCard,
  cost: CostCard,
  cumulative: CumulativeCard,
  calendar: CalendarCard,
  punchcard: PunchcardCard,
  hourly: HourlyCard,
  weekday: WeekdayCard,
  activity: ActivityCard,
  timeAgent: TimeAgentCard,
  sessionScatter: SessionScatterCard,
  sessionDistribution: SessionDistributionCard,
  topSessions: TopSessionsCard,
  swimlane: SwimlaneCard,
  requestSize: RequestSizeCard,
  recentPace: RecentPaceCard,
  sessionTable: SessionTableCard,
  requestLog: RequestLogCard,
  agentRadar: AgentRadarCard,
  budget: BudgetCard,
  coverage: CoverageCard,
};

export type DashboardViewState =
  | { kind: "ready" }
  | { kind: "error"; onRetry: () => void; retryDisabled: boolean }
  | { kind: "notice"; title: string; detail: string };

export interface DashboardCardError {
  onRetry: () => void;
  retryDisabled: boolean;
}

export type DashboardExitRequest = (host: TrialHost, intent: ScreenExit, source?: View | null) => void;

function CardContent({ component: Component, ...props }: Omit<CardProps, "compact"> & { component: ComponentType<CardProps> }) {
  const columns = useContext(MetricColumns);
  return <Component {...props} compact={columns < 2} />;
}

function PageShortcut({ index, pageId, blocked, scope, onOpen }: { index: number; pageId: string | undefined; blocked: boolean; scope: PluginActionScope | null; onOpen: (id: string) => void }) {
  useActionHandler(`tab-${index + 1}`, () => {
    if (pageId && !blocked) onOpen(pageId);
  }, { scope });
  return null;
}

export function Dashboard({
  trialHost,
  exitRef,
  onExit,
  availableAgents,
  data,
  reuseModel,
  reusableIds,
  cardError,
  state,
  view,
  theme,
  compact,
}: {
  trialHost: TrialHost;
  exitRef: Ref<DashboardExitRequest>;
  onExit: (intent: ScreenExit) => void;
  availableAgents: readonly { id: string }[];
  data: DashboardViewData | null;
  reuseModel: DashboardViewData | null;
  reusableIds: ReadonlySet<string> | null;
  cardError: DashboardCardError | null;
  state: DashboardState;
  view: DashboardViewState;
  theme: PluginScreenProps["theme"];
  compact: boolean;
}) {
  const { locale, t } = useI18n();
  const { config, prefs, pages, active, configPage, cards, canEdit, mode, setMode, error, setActivePageId, persist, configRef } = state;
  const [columns, setColumns] = useState<1 | 2>(1);
  const stacked = columns === 1;
  const [localTrial, setLocalTrial] = useState<LayoutTrial | null>(null);
  const eligible = canEdit && mode === "browse" && !!active && active.page.id === configPage?.id;
  const trial = currentLayoutTrial(localTrial, trialHost, configPage, eligible);
  const displayed = projectTrialCards(cards, trial);
  const normalEdit = canEdit && !trial;
  const arranging = trial && !trial.preview && !trial.leaving;
  const exitContext = { host: trialHost, page: configPage, canEdit: eligible, cards, pages, availableAgents };
  const pendingPage = trial?.leaving?.kind === "page" ? trial.leaving.pageId : null;
  const live = useRef<{ host: TrialHost; trial: LayoutTrial | null } | null>(null);
  const trialButton = useRef<View>(null);
  const pageTab = useRef<View>(null);
  const returnFocus = useRef<{ page: boolean; source?: View | null } | null>(null);

  const actionScope = useActionScope("usage");
  useActionHandler(
    "edit-layout",
    () => {
      if (!normalEdit) return;
      setMode(mode === "edit" ? "browse" : "edit");
    },
    { scope: actionScope },
  );

  useLayoutEffect(() => {
    const target = returnFocus.current;
    returnFocus.current = null;
    if (localTrial && !trial) {
      setLocalTrial(null);
      return;
    }
    if (trial?.leaving && !trialTargetAvailable(trial.leaving, exitContext)) {
      returnFocus.current = { page: false };
      setLocalTrial({ ...trial, leaving: null });
      return;
    }
    live.current = { host: trialHost, trial };
    if (target) {
      focusAfterAction(Platform.OS, target.page ? pageTab.current : trialButton.current, pendingPage !== null ? pageTab.current : target.source ?? null);
    }
    return () => { live.current = null; };
  });

  useImperativeHandle(exitRef, (): DashboardExitRequest => (host, intent, source) => {
    if (host === trialHost) requestLeave(intent, source);
  });

  function openPage(id: string) {
    if (trial) {
      requestLeave({ kind: "page", pageId: id });
      return;
    }
    const current = live.current;
    if (!current || current.host !== trialHost || current.trial) return;
    setActivePageId(id);
    setMode("browse");
  }

  function requestLeave(intent: TrialIntent, source?: View | null) {
    handleExit({ type: "leave", intent }, source);
  }

  function handleExit(action: TrialExitAction, source?: View | null) {
    const current = live.current;
    if (!current || current.host !== trialHost || current.trial !== trial) return;
    const result = planTrialExit(current.trial, action, exitContext);
    if (!result) return;
    live.current = null;
    const { navigate } = result;
    if (!navigate || navigate.kind === "page") returnFocus.current = { page: !!navigate, source };
    setLocalTrial(result.trial);
    if (navigate?.kind === "page") setActivePageId(navigate.pageId);
    else if (navigate) onExit(navigate);
  }

  function changeTrial(action: TrialAction | { type: "start" }) {
    const current = live.current;
    if (!current || current.host !== trialHost || current.trial?.owner !== trial?.owner || !configPage) return;
    if (action.type === "start") {
      if (current.trial) return;
      current.trial = startLayoutTrial(trialHost, configPage, eligible);
    } else {
      if (!current.trial) return;
      current.trial = updateLayoutTrial(current.trial, action);
    }
    setLocalTrial(current.trial);
  }

  function createPage() {
    if (!normalEdit || config.pages.length >= DASHBOARD_MAX_PAGES) return;
    const next = addPage(config, "");
    const created = next.pages[next.pages.length - 1];
    persist(next);
    if (created) setActivePageId(created.id);
    setMode("edit");
  }

  if (mode === "pages" && normalEdit) {
    return (
      <PageManager
        config={config}
        theme={theme}
        locale={locale}
        compact={compact}
        activePageId={active?.page.id ?? null}
        setActivePageId={setActivePageId}
        persist={persist}
        getConfig={() => configRef.current}
        onBack={() => setMode("browse")}
      />
    );
  }

  if (mode === "picker" && normalEdit && active) {
    return <CardPicker config={config} pageId={active.page.id} theme={theme} locale={locale} persist={persist} onBack={() => setMode("edit")} />;
  }

  return (
    <View
      onLayout={({ nativeEvent }) => setColumns(dashboardLayout(nativeEvent.layout.width).cardColumns)}
      style={{ gap: CARD_GAP, minWidth: 0 }}
    >
      {PAGE_ORDER.map((_, index) => (
        <PageShortcut
          key={index}
          index={index}
          pageId={pages[index]?.page.id}
          blocked={Boolean(trial?.leaving)}
          scope={actionScope}
          onOpen={openPage}
        />
      ))}
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <View
          accessibilityRole="tablist"
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            gap: 4,
            padding: 4,
            borderWidth: 1,
            borderColor: theme.colors.border,
            borderRadius: RADIUS.pill,
            backgroundColor: theme.colors.surface1,
            maxWidth: "100%",
            flexShrink: 1,
          }}
        >
          {pages.map(({ page }) => {
            const selected = page.id === active?.page.id;
            const title = pageTitle(page, locale);
            return (
              <DashboardButton
                key={page.id}
                buttonRef={page.id === (pendingPage ?? active?.page.id) ? pageTab : undefined}
                theme={theme}
                accessibilityRole="tab"
                accessibilityLabel={title}
                accessibilityState={{ selected }}
                disabled={!!trial?.leaving}
                onPress={() => openPage(page.id)}
                onEscape={mode === "edit" ? () => setMode("browse") : undefined}
                style={{
                  maxWidth: "100%",
                  paddingHorizontal: 14,
                  borderRadius: RADIUS.pill,
                  backgroundColor: selected ? theme.colors.accent : "transparent",
                  borderColor: "transparent",
                }}
              >
                <Text style={{ fontSize: 14, color: selected ? theme.colors.accentForeground : theme.colors.foregroundMuted, fontWeight: selected ? "600" : "400" }}>{title}</Text>
              </DashboardButton>
            );
          })}
        </View>
        <View style={{ flexGrow: 1 }} />
        <View style={{ flexDirection: "row", gap: 6, flexWrap: "wrap", maxWidth: "100%" }}>
          {normalEdit ? (
            <>
              <SmallButton theme={theme} label={pick(locale, "页面", "Pages")} onPress={() => setMode("pages")} />
              <SmallButton theme={theme} label="+" accessibilityLabel={pick(locale, "新建页面", "New page")} disabled={config.pages.length >= DASHBOARD_MAX_PAGES} onPress={createPage} />
            </>
          ) : null}
        </View>
      </View>

      {error ? <Text accessibilityRole="alert" style={{ fontSize: 13, color: theme.colors.statusDanger }}>{error}</Text> : null}

      {active && configPage ? (
        <>
          <View style={{ flexDirection: stacked ? "column" : "row", alignItems: stacked ? "stretch" : "center", justifyContent: "space-between", gap: 8 }}>
            <Text style={{ flex: stacked ? undefined : 1, minWidth: 200, fontSize: 13, lineHeight: 20, color: theme.colors.foregroundMuted }}>{pageHint(active.page, locale)}</Text>
            <View style={{ flexDirection: "row", gap: 5, flexWrap: "wrap", maxWidth: "100%", flexShrink: 1 }}>
              {eligible && cards.length > 0 ? (
                <SmallButton
                  theme={theme}
                  buttonRef={trialButton}
                  active={!!trial}
                  label={!trial ? pick(locale, "临时试排 · 不保存", "Try layout · not saved")
                    : trial.leaving ? pick(locale, "继续试排", "Continue trial")
                    : trial.preview ? pick(locale, "返回试排", "Back to trial") : pick(locale, "预览", "Preview")}
                  onPress={() => {
                    if (trial?.leaving) handleExit({ type: "continue", confirmation: trial });
                    else if (!trial) changeTrial({ type: "start" });
                    else changeTrial({ type: trial.preview ? "back" : "preview" });
                  }}
                />
              ) : null}
              {trial ? (
                <SmallButton
                  key={trial.leaving ? "discard" : "cancel"}
                  theme={theme}
                  label={trial.leaving ? pick(locale, "放弃", "Discard") : pick(locale, "取消试排", "Cancel trial")}
                  onPress={trial.leaving
                    ? () => handleExit({ type: "discard", confirmation: trial })
                    : () => requestLeave({ kind: "cancel" })}
                />
              ) : null}
              {normalEdit ? (
                <>
                  <SmallButton theme={theme} active={mode === "edit"} label={mode === "edit" ? pick(locale, "完成", "Done") : pick(locale, "布局 · 自动保存", "Layout · autosave")} onPress={() => setMode(mode === "edit" ? "browse" : "edit")} />
                  {mode === "edit" ? <SmallButton theme={theme} label={pick(locale, "添加图表", "Add chart")} onPress={() => setMode("picker")} /> : null}
                  {mode === "edit" ? <SmallButton theme={theme} label={pick(locale, "页面管理", "Manage pages")} onPress={() => setMode("pages")} /> : null}
                  {mode === "edit" && active.page.builtin ? <SmallButton theme={theme} label={pick(locale, "恢复本页", "Reset page")} onPress={() => persist((current) => resetPage(current, active.page.id))} /> : null}
                </>
              ) : null}
            </View>
          </View>

          {trial ? (
            <Text accessibilityLiveRegion="polite" style={{ fontSize: 13, lineHeight: 18, color: theme.colors.foreground }}>
              {trial.leaving?.kind === "settings" ? pick(locale, "放弃试排并打开设置？试排修改不会保存。", "Discard the trial and open settings? Trial changes won't be saved.")
                : trial.leaving?.kind === "agent" ? pick(locale, `放弃试排并切换到 ${trial.leaving.agentId}？试排修改不会保存。`, `Discard the trial and switch to ${trial.leaving.agentId}? Trial changes won't be saved.`)
                : trial.leaving ? pick(locale, "放弃本页的临时排布？不会保存任何试排修改。", "Discard this temporary layout? Trial changes are never saved.")
                : trial.preview ? pick(locale, "临时预览 · 不保存。返回试排可继续调整。", "Temporary preview · not saved. Go back to keep arranging.")
                : pick(locale, "临时试排 · 仅调整本页可见卡片，不会保存。离开看板或切换 Agent 后失效。", "Trial only · rearrange visible cards on this page. Nothing is saved. Leaving the dashboard or switching agents ends the trial.")}
            </Text>
          ) : mode === "edit" ? (
            <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
              {pick(locale, "编辑中：上移/下移、整行/半宽、隐藏或移除。修改会自动保存。", "Editing: move, resize, hide or remove. Changes save automatically.")}
            </Text>
          ) : null}

          {view.kind !== "ready" ? (
            <Panel theme={theme}>
              {view.kind === "error" ? (
                <CardStatus theme={theme} kind="error" text={t("error.loadFailed")}>
                  <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>{t("error.loadFailedHint")}</Text>
                  <SmallButton theme={theme} label={t("common.retry")} disabled={view.retryDisabled} onPress={view.onRetry} />
                </CardStatus>
              ) : (
                <CardStatus theme={theme} text={view.title}>
                  <Text style={{ fontSize: 13, color: theme.colors.foregroundMuted }}>{view.detail}</Text>
                </CardStatus>
              )}
            </Panel>
          ) : cards.length === 0 ? (
            <Panel theme={theme}>
              <CardStatus theme={theme} text={pick(locale, "这个页面还没有图表。", "This page has no charts yet.")}>
                {normalEdit ? <SmallButton theme={theme} label={pick(locale, "添加第一张图", "Add the first chart")} onPress={() => setMode("picker")} /> : null}
              </CardStatus>
            </Panel>
          ) : (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: CARD_GAP, alignItems: "stretch" }}>
              {displayed.map((instance) => {
                const cardId = instance.card as CardId;
                const Component = CARD_COMPONENTS[cardId];
                if (!Component) return null;
                let ready = Boolean(data);
                const bodyModel: DashboardViewData | null = data ?? reuseModel;
                if (!data) ready = reusableIds?.has(instance.iid) ?? false;
                return (
                  <View key={instance.iid} style={cardSlotStyle(columns, instance.span)}>
                    <CardFrame
                      theme={theme}
                      compact={compact}
                      bare={cardId === "pulse"}
                      title={cardTitle(cardId, locale)}
                      info={cardDescription(cardId, locale)}
                      infoLabel={t("card.info")}
                      highlight={mode === "edit" || !!arranging}
                      fill={!stacked}
                      trailing={arranging ? (
                        <CardEditControls
                          theme={theme}
                          locale={locale}
                          cards={displayed}
                          instance={instance}
                          adjust={(iid, change) => changeTrial({ type: "adjust", iid, change })}
                        />
                      ) : normalEdit && mode === "edit" ? (
                        <CardEditControls theme={theme} locale={locale} page={configPage} instance={instance} persist={persist} />
                      ) : undefined}
                    >
                      {ready ? null : (
                        <CardStatus
                          key="card-status"
                          theme={theme}
                          kind={cardError ? "error" : "loading"}
                          text={cardError ? t("error.loadFailed") : t("common.loading")}
                        >
                          {cardError ? (
                            <SmallButton theme={theme} label={t("common.retry")} disabled={cardError.retryDisabled} onPress={cardError.onRetry} />
                          ) : null}
                        </CardStatus>
                      )}
                      {bodyModel ? (
                        <View
                          key="card-body"
                          pointerEvents={ready ? "auto" : "none"}
                          aria-hidden={!ready}
                          accessibilityElementsHidden={!ready}
                          importantForAccessibility={ready ? "auto" : "no-hide-descendants"}
                          style={ready ? undefined : { display: "none" }}
                        >
                          <CardContent
                            component={Component}
                            data={bodyModel}
                            theme={theme}
                            locale={locale}
                            budgetUsd={prefs?.monthlyBudgetUsd}
                            localAlias={prefs?.localAlias}
                          />
                        </View>
                      ) : null}
                    </CardFrame>
                  </View>
                );
              })}
            </View>
          )}

          {normalEdit && mode === "edit" && configPage.cards.some((instance) => instance.hidden) ? (
            <Panel theme={theme}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>{pick(locale, "已隐藏", "Hidden")}</Text>
              {configPage.cards.filter((instance) => instance.hidden).map((instance) => (
                <View key={instance.iid} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text style={{ flex: 1, fontSize: 12, color: theme.colors.foregroundMuted }}>{cardTitle(instance.card as CardId, locale)}</Text>
                  <SmallButton theme={theme} label={pick(locale, "显示", "Show")} onPress={() => persist((current) => toggleCardHidden(current, configPage.id, instance.iid))} />
                </View>
              ))}
            </Panel>
          ) : null}
        </>
      ) : (
        <Panel theme={theme}>
          <CardStatus theme={theme} text={pick(locale, "没有可见页面。", "No visible pages.")}>
            {normalEdit ? <SmallButton theme={theme} label={pick(locale, "恢复默认页面", "Restore default pages")} onPress={() => persist((current) => resetAll(current))} /> : null}
          </CardStatus>
        </Panel>
      )}
    </View>
  );
}

function SmallButton({ theme, label, onPress, active = false, disabled = false, accessibilityLabel, buttonRef }: { theme: PluginScreenProps["theme"]; label: string; onPress: () => void; active?: boolean; disabled?: boolean; accessibilityLabel?: string; buttonRef?: Ref<View> }) {
  return (
    <DashboardButton
      buttonRef={buttonRef}
      theme={theme}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected: active }}
      disabled={disabled}
      onPress={onPress}
      style={{
        paddingHorizontal: 14,
        borderRadius: RADIUS.pill,
        borderWidth: 1,
        borderColor: active ? theme.colors.accent : theme.colors.border,
        backgroundColor: active ? theme.colors.accent : theme.colors.surface1,
      }}
    >
      <Text style={{ fontSize: 13, fontWeight: "500", color: active ? theme.colors.accentForeground : theme.colors.foreground }}>{label}</Text>
    </DashboardButton>
  );
}

function Panel({ theme, children }: { theme: PluginScreenProps["theme"]; children: ReactNode }) {
  return <View style={{ ...cardSurface(theme), padding: CARD_GAP + 4, gap: CARD_GAP }}>{children}</View>;
}

function CardEditControls(props: {
  theme: PluginScreenProps["theme"];
  locale: "zh" | "en";
  instance: DashboardCard;
} & (
  | { cards: readonly DashboardCard[]; adjust: (iid: string, change: CardAdjustment) => void }
  | { page: DashboardPage; persist: PersistDashboard }
)) {
  const { theme, locale, instance } = props;
  const cards = "adjust" in props ? props.cards : props.page.cards;
  const index = cards.findIndex(({ iid }) => iid === instance.iid);
  const canMoveUp = index > 0;
  const canMoveDown = index >= 0 && index < cards.length - 1;
  const up = useRef<View>(null);
  const down = useRef<View>(null);
  const moving = useRef<View | null>(null);

  useLayoutEffect(() => {
    const source = moving.current;
    moving.current = null;
    if (!source) return;
    const target = !canMoveUp ? down.current : !canMoveDown ? up.current : source;
    focusAfterAction(Platform.OS, target, source);
  });

  function adjust(change: CardAdjustment) {
    if (change !== "span") {
      const source = change === -1 ? up.current : down.current;
      moving.current = hasButtonFocus(Platform.OS, source) ? source : null;
    }
    if ("adjust" in props) {
      props.adjust(instance.iid, change);
      return;
    }
    props.persist((current) => change === "span"
      ? toggleCardSpan(current, props.page.id, instance.iid)
      : moveCard(current, props.page.id, instance.iid, change));
  }

  return (
    <View style={{ flexDirection: "row", gap: 3, flexWrap: "wrap", justifyContent: "flex-end" }}>
      <SmallButton theme={theme} buttonRef={up} label="↑" accessibilityLabel={pick(locale, "上移卡片", "Move card up")} disabled={!canMoveUp} onPress={() => adjust(-1)} />
      <SmallButton theme={theme} buttonRef={down} label="↓" accessibilityLabel={pick(locale, "下移卡片", "Move card down")} disabled={!canMoveDown} onPress={() => adjust(1)} />
      <SmallButton theme={theme} label={instance.span === "full" ? pick(locale, "半宽", "Half") : pick(locale, "整行", "Full")} onPress={() => adjust("span")} />
      {"adjust" in props ? null : props.page.builtin ? (
        <SmallButton theme={theme} label={pick(locale, "隐藏", "Hide")} onPress={() => props.persist((current) => toggleCardHidden(current, props.page.id, instance.iid))} />
      ) : (
        <SmallButton theme={theme} label={pick(locale, "移除", "Remove")} onPress={() => props.persist((current) => removeCard(current, props.page.id, instance.iid))} />
      )}
    </View>
  );
}

function PageManager({
  config,
  theme,
  locale,
  compact,
  activePageId,
  setActivePageId,
  persist,
  getConfig,
  onBack,
}: {
  config: DashboardConfig;
  theme: PluginScreenProps["theme"];
  locale: "zh" | "en";
  compact: boolean;
  activePageId: string | null;
  setActivePageId: (id: string | null) => void;
  persist: PersistDashboard;
  getConfig: () => DashboardConfig;
  onBack: () => void;
}) {
  const [newName, setNewName] = useState("");
  const [confirmReset, setConfirmReset] = useState(false);
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <SmallButton theme={theme} label={pick(locale, "← 返回", "← Back")} onPress={onBack} />
        <Text style={{ flex: 1, fontSize: 16, fontWeight: "700", color: theme.colors.foreground }}>{pick(locale, "页面管理", "Pages")}</Text>
      </View>
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>
        {pick(locale, "预设页可改名、排序、隐藏，但不能删除；自定义页可以删除。恢复全部默认会保留自定义页。", "Preset pages can be renamed, reordered and hidden, not deleted. Custom pages can be deleted. Reset all keeps custom pages.")}
      </Text>
      <Panel theme={theme}>
        <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>{pick(locale, "新建页面", "New page")}</Text>
        <TextInput
          value={newName}
          onChangeText={setNewName}
          placeholder={pick(locale, "页面名称（可选）", "Page name (optional)")}
          placeholderTextColor={theme.colors.foregroundMuted}
          maxLength={40}
          style={{ backgroundColor: theme.colors.surface0, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 5, fontSize: 12, color: theme.colors.foreground }}
        />
        <View style={{ flexDirection: "row", gap: 5, flexWrap: "wrap" }}>
          <SmallButton
            theme={theme}
            disabled={config.pages.length >= DASHBOARD_MAX_PAGES}
            label={pick(locale, "空白页", "Blank page")}
            onPress={() => {
              const next = addPage(getConfig(), newName);
              const created = next.pages[next.pages.length - 1];
              persist(next);
              if (created) setActivePageId(created.id);
              setNewName("");
              onBack();
            }}
          />
          <SmallButton
            theme={theme}
            disabled={config.pages.length >= DASHBOARD_MAX_PAGES}
            label={pick(locale, "复制当前页", "Duplicate current")}
            onPress={() => {
              const next = addPage(getConfig(), newName || pick(locale, "我的看板", "My dashboard"), activePageId ?? undefined);
              const created = next.pages[next.pages.length - 1];
              persist(next);
              if (created) setActivePageId(created.id);
              setNewName("");
              onBack();
            }}
          />
        </View>
      </Panel>
      {config.pages.map((page, index) => (
        <PageRow
          key={page.id}
          page={page}
          index={index}
          total={config.pages.length}
          theme={theme}
          locale={locale}
          persist={persist}
          compact={compact}
          active={page.id === activePageId}
          onOpen={() => {
            setActivePageId(page.id);
            onBack();
          }}
        />
      ))}
      <View style={{ flexDirection: "row", gap: 6, justifyContent: "flex-end" }}>
        <SmallButton
          theme={theme}
          label={confirmReset ? pick(locale, "再点一次确认", "Tap again to confirm") : pick(locale, "恢复全部默认", "Reset all defaults")}
          onPress={() => {
            if (!confirmReset) {
              setConfirmReset(true);
              return;
            }
            persist((current) => resetAll(current));
            setConfirmReset(false);
          }}
        />
      </View>
    </View>
  );
}

function PageRow({
  page,
  index,
  total,
  theme,
  locale,
  persist,
  compact,
  active,
  onOpen,
}: {
  page: DashboardPage;
  index: number;
  total: number;
  theme: PluginScreenProps["theme"];
  locale: "zh" | "en";
  persist: PersistDashboard;
  compact: boolean;
  active: boolean;
  onOpen: () => void;
}) {
  const [name, setName] = useState(page.name || pageTitle(page, locale));
  const [confirmDelete, setConfirmDelete] = useState(false);
  useEffect(() => {
    setName(page.name || pageTitle(page, locale));
  }, [page.name, page.id, locale]);
  return (
    <Panel theme={theme}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <Text style={{ fontSize: 11, color: active ? theme.colors.accent : theme.colors.foregroundMuted }}>{active ? "●" : "○"}</Text>
        <TextInput
          value={name}
          onChangeText={setName}
          onBlur={() => {
            const next = name.trim();
            if (next !== (page.name ?? pageTitle(page, locale))) persist((current) => renamePage(current, page.id, next));
          }}
          maxLength={40}
          style={{ flex: 1, minWidth: compact ? 140 : 220, backgroundColor: theme.colors.surface0, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 5, fontSize: 12, color: theme.colors.foreground }}
        />
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{page.builtin ? pick(locale, "预设", "Preset") : pick(locale, "自定义", "Custom")}{page.hidden ? pick(locale, " · 已隐藏", " · hidden") : ""}</Text>
      </View>
      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{pick(locale, `${page.cards.length} 张卡片`, `${page.cards.length} cards`)}</Text>
      <View style={{ flexDirection: "row", gap: 4, flexWrap: "wrap" }}>
        <SmallButton theme={theme} label="↑" accessibilityLabel={pick(locale, "上移页面", "Move page up")} disabled={index === 0} onPress={() => persist((current) => movePage(current, page.id, -1))} />
        <SmallButton theme={theme} label="↓" accessibilityLabel={pick(locale, "下移页面", "Move page down")} disabled={index === total - 1} onPress={() => persist((current) => movePage(current, page.id, 1))} />
        <SmallButton theme={theme} label={page.hidden ? pick(locale, "显示", "Show") : pick(locale, "隐藏", "Hide")} onPress={() => persist((current) => togglePageHidden(current, page.id))} />
        <SmallButton theme={theme} label={pick(locale, "复制", "Duplicate")} onPress={() => persist((current) => addPage(current, `${name} ${pick(locale, "副本", "copy")}`, page.id))} />
        <SmallButton theme={theme} label={pick(locale, "打开", "Open")} onPress={() => { if (page.hidden) persist((current) => togglePageHidden(current, page.id)); onOpen(); }} />
        {page.builtin ? <SmallButton theme={theme} label={pick(locale, "重置", "Reset")} onPress={() => persist((current) => resetPage(current, page.id))} /> : null}
        {!page.builtin ? (
          <SmallButton
            theme={theme}
            label={confirmDelete ? pick(locale, "再点一次删除", "Tap again to delete") : pick(locale, "删除", "Delete")}
            onPress={() => {
              if (!confirmDelete) {
                setConfirmDelete(true);
                return;
              }
              persist((current) => deletePage(current, page.id));
              setConfirmDelete(false);
            }}
          />
        ) : null}
      </View>
    </Panel>
  );
}

function CardPicker({
  config,
  pageId,
  theme,
  locale,
  persist,
  onBack,
}: {
  config: DashboardConfig;
  pageId: string;
  theme: PluginScreenProps["theme"];
  locale: "zh" | "en";
  persist: PersistDashboard;
  onBack: () => void;
}) {
  const [query, setQuery] = useState("");
  const page = config.pages.find((item) => item.id === pageId);
  if (!page) return null;
  const lower = query.trim().toLowerCase();
  const ids = (Object.keys(CARD_CATALOG) as CardId[])
    .filter((id) => isCardId(id))
    .filter((id) => {
      if (!lower) return true;
      return cardTitle(id, locale).toLowerCase().includes(lower) || cardDescription(id, locale).toLowerCase().includes(lower);
    })
    .sort((a, b) => {
      const left = CARD_CATALOG[a].category;
      const right = CARD_CATALOG[b].category;
      return PAGE_ORDER.indexOf(left) - PAGE_ORDER.indexOf(right) || cardTitle(a, locale).localeCompare(cardTitle(b, locale));
    });
  return (
    <View style={{ gap: 10 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <SmallButton theme={theme} label={pick(locale, "← 返回", "← Back")} onPress={onBack} />
        <Text style={{ flex: 1, fontSize: 16, fontWeight: "700", color: theme.colors.foreground }}>{pick(locale, "添加图表", "Add chart")}</Text>
        <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{page.cards.length}/{DASHBOARD_MAX_CARDS}</Text>
      </View>
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder={pick(locale, "搜索图表", "Search charts")}
        placeholderTextColor={theme.colors.foregroundMuted}
        style={{ backgroundColor: theme.colors.surface0, borderColor: theme.colors.border, borderWidth: 1, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 6, fontSize: 12, color: theme.colors.foreground }}
      />
      {PAGE_ORDER.map((category) => {
        const items = ids.filter((id) => CARD_CATALOG[id].category === category);
        if (items.length === 0) return null;
        return (
          <View key={category} style={{ gap: 5 }}>
            <Text style={{ fontSize: 11, fontWeight: "600", color: theme.colors.foregroundMuted }}>{pageCopy(category as PageId).title[locale]}</Text>
            {items.map((id) => {
              const count = page.cards.filter((instance) => instance.card === id).length;
              return (
                <Panel key={id} theme={theme}>
                  <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
                    <View style={{ flex: 1, gap: 2 }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: theme.colors.foreground }}>{cardTitle(id, locale)}</Text>
                      <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>{cardDescription(id, locale)}</Text>
                    </View>
                    {count > 0 ? <Text style={{ fontSize: 11, color: theme.colors.foregroundMuted }}>×{count}</Text> : null}
                    <SmallButton theme={theme} label={count > 0 ? pick(locale, "再加一份", "Add another") : pick(locale, "添加", "Add")} disabled={page.cards.length >= DASHBOARD_MAX_CARDS} onPress={() => persist((current) => addCard(current, page.id, id))} />
                  </View>
                </Panel>
              );
            })}
          </View>
        );
      })}
      {ids.length === 0 ? <Text style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>{pick(locale, "没有匹配的图表。", "No matching charts.")}</Text> : null}
    </View>
  );
}
