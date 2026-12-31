import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { ViewStyle } from "react-native";

export type Theme = PluginScreenProps["theme"];

export const RADIUS = { card: 16, panel: 12, control: 12, pill: 999 } as const;
export const GAP = 16;
export const CARD_PAD = 22;
export const CARD_PAD_COMPACT = 14;

export function cardShadow(theme: Theme): ViewStyle {
  const dark = theme.appearance === "dark";
  return {
    shadowColor: dark ? theme.colors.surface0 : theme.colors.foreground,
    shadowOpacity: dark ? 0.4 : 0.06,
    shadowRadius: 18,
    shadowOffset: { width: 0, height: 8 },
    elevation: 2,
  };
}

export function cardSurface(theme: Theme, highlight = false): ViewStyle {
  return {
    backgroundColor: theme.colors.surface1,
    borderColor: highlight ? theme.colors.accent : theme.colors.border,
    borderWidth: 1,
    borderRadius: RADIUS.card,
    ...cardShadow(theme),
  };
}

export function pillSurface(theme: Theme, active = false): ViewStyle {
  return {
    borderRadius: RADIUS.pill,
    borderWidth: 1,
    borderColor: active ? theme.colors.accent : theme.colors.border,
    backgroundColor: active ? theme.colors.surface2 : theme.colors.surface1,
  };
}

/** Round a peak value up to a 1/2/4/5/10-step axis so labels stay whole numbers in every unit. */
export function niceScale(maxValue: number, steps = 4): { max: number; ticks: number[] } {
  const raw = Math.max(1e-9, maxValue);
  const rough = raw / steps;
  const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
  const normalized = rough / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 4 ? 4 : normalized <= 5 ? 5 : 10) * magnitude;
  return { max: step * steps, ticks: Array.from({ length: steps + 1 }, (_, index) => step * index) };
}
