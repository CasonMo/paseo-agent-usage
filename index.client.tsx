import type { PluginClientContext } from "@getpaseo/plugin/client";
import { UsageScreen } from "./client/screen";
import { ConfigScreen } from "./client/config";
import { UsageSidebarItem } from "./client/sidebar";
import { PAGE_ORDER } from "./client/dashboard-model";

export default function contribute(client: PluginClientContext) {
  const cleanups = [
    client.addScreen({ id: "usage", title: "Agent Usage", Component: UsageScreen }),
    client.addSidebarFooterItem({ id: "usage", title: "Agent Usage", Component: UsageSidebarItem }),
    client.addSettingsScreen({ id: "config", title: "Settings", icon: "Settings", Component: ConfigScreen }),
    client.addCommandCenterItem({
      id: "open-usage",
      title: "Open Agent Usage",
      icon: "Activity",
      context: "global",
      keywords: ["usage", "用量", "token", "tokens", "积分", "agent usage"],
      onSelect(context) {
        context.openScreen({ screenId: "usage" });
      },
    }),
    client.addAction({ id: "refresh", title: "刷新用量 · Refresh usage", icon: "RefreshCw", context: "global" }),
    client.addAction({ id: "date-range", title: "选择日期范围 · Date range", icon: "Calendar", context: "global" }),
    client.addAction({ id: "edit-layout", title: "编辑看板布局 · Edit layout", icon: "LayoutGrid", context: "global" }),
    client.addKeybinding({ action: "refresh", combo: "R", when: { scope: "usage" } }),
    client.addKeybinding({ action: "date-range", combo: "D", when: { scope: "usage" } }),
    client.addKeybinding({ action: "edit-layout", combo: "E", when: { scope: "usage" } }),
    ...PAGE_ORDER.map((_, index) => {
      const number = index + 1;
      return [
        client.addAction({ id: `tab-${number}`, title: `切换到第 ${number} 个页面 · Page ${number}`, context: "global" }),
        client.addKeybinding({ action: `tab-${number}`, combo: String(number), when: { scope: "usage" } }),
      ];
    }).flat(),
  ];
  return () => {
    for (const cleanup of cleanups) {
      try {
        cleanup();
      } catch {
        /* the host is tearing down already */
      }
    }
  };
}
