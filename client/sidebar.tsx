import type { PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { useUsageToday } from "./data";
import { formatTokens } from "./format";
import { getLocale } from "./i18n";
import { AGENT_USAGE_ICON } from "./icons";
import { todaySummary } from "./views/status";

export function UsageSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const { data, isError, isPlaceholderData } = useUsageToday();
  const summary = todaySummary(getLocale(), { data, isError, isPlaceholderData }, formatTokens);
  return (
    <SidebarRow
      icon={{ svg: AGENT_USAGE_ICON }}
      label="Agent Usage"
      active={currentScreen?.screenId === "usage"}
      trailing={
        <Text accessibilityLabel={summary.accessibilityLabel} style={{ fontSize: 12, color: theme.colors.foregroundMuted }}>
          {summary.text}
        </Text>
      }
      onPress={() => openScreen({ screenId: "usage" })}
    />
  );
}
