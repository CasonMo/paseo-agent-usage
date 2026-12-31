import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import type { DashboardConfig, DashboardPage, UsagePart } from "../shared/usage";
import type { DashboardCard } from "../shared/usage";
import { PREFS_QUERY_KEY, usePrefs, useSetPrefs } from "./data";
import { partsForCards, resolveDashboardPage, sanitizeDashboard, visiblePageCards, visiblePages, type DashboardScope } from "./dashboard-model";
import { detectSystemLocale, useI18n } from "./i18n";

export type DashboardMode = "browse" | "edit" | "pages" | "picker";
export type PersistDashboard = (next: DashboardConfig | ((current: DashboardConfig) => DashboardConfig)) => void;

export interface DashboardPageEntry {
  page: DashboardPage;
  cards: DashboardCard[];
}

export function useDashboardState(scope: DashboardScope) {
  const { locale } = useI18n();
  const prefsQuery = usePrefs(detectSystemLocale());
  const setPrefs = useSetPrefs();
  const queryClient = useQueryClient();
  const prefs = prefsQuery.data;
  const prefsRef = useRef(prefs);
  useEffect(() => {
    prefsRef.current = prefs;
  }, [prefs]);
  const saveRef = useRef<Promise<void>>(Promise.resolve());
  const [draft, setDraft] = useState<DashboardConfig | null>(null);
  const [activePageId, setActivePageId] = useState<string | null>(null);
  const [mode, setMode] = useState<DashboardMode>("browse");
  const [error, setError] = useState<string | null>(null);
  const serverConfig = useMemo(() => sanitizeDashboard(prefs?.dashboard), [prefs?.dashboard]);
  const config = draft ?? serverConfig;
  const configRef = useRef(config);
  useEffect(() => {
    configRef.current = config;
  }, [config]);
  const canEdit = scope === "aggregate" && Boolean(prefs);

  const pages = useMemo<DashboardPageEntry[]>(() => {
    return visiblePages(config)
      .filter((page) => scope === "aggregate" || page.builtin)
      .map((page) => ({ page, cards: visiblePageCards(page, scope) }))
      .filter((item) => (scope === "agent" ? item.cards.length > 0 : true));
  }, [config, scope]);

  const active = resolveDashboardPage(pages, activePageId);
  const configPage = active ? config.pages.find((page) => page.id === active.page.id) ?? active.page : null;
  const cards = active ? active.cards : [];
  const parts = useMemo<UsagePart[]>(() => partsForCards(cards, scope), [cards, scope]);
  const effectiveMode: DashboardMode = canEdit ? mode : "browse";
  const enterAgentScope = () => {
    setMode("browse");
    setActivePageId(null);
  };

  const persist: PersistDashboard = (nextOrUpdater) => {
    const next = typeof nextOrUpdater === "function" ? nextOrUpdater(configRef.current) : nextOrUpdater;
    configRef.current = next;
    setDraft(next);
    setError(null);
    if (!prefsRef.current) return;
    saveRef.current = saveRef.current.then(async () => {
      const latest = prefsRef.current;
      if (!latest) return;
      const payload = { ...latest, dashboard: next };
      try {
        const result = await setPrefs(payload);
        if (!result.saved) {
          setError(result.error ?? (locale === "zh" ? "保存布局失败。" : "Failed to save layout."));
          return;
        }
        queryClient.setQueryData(PREFS_QUERY_KEY, payload);
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : String(cause));
      }
    });
  };

  return {
    prefsQuery,
    prefs,
    prefsReady: !prefsQuery.isPending,
    locale,
    config,
    configRef,
    pages,
    active,
    configPage,
    cards,
    parts,
    activePageId,
    setActivePageId,
    mode: effectiveMode,
    setMode,
    enterAgentScope,
    error,
    canEdit,
    persist,
  };
}

export type DashboardState = ReturnType<typeof useDashboardState>;
