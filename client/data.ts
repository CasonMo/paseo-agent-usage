import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usageAgentsGetRpc, usageAgentsSetRpc, usagePrefsGetRpc, usagePrefsSetRpc, usageQueryRpc, usageRefreshRpc, usageUpdateCheckRpc, type UsageQueryInput } from "../shared/usage";
import { invalidateUsage, usageTodayOptions, usageUnpricedOptions, usageViewOptions } from "./query";

export const PREFS_QUERY_KEY = ["agent-usage-prefs"] as const;

export interface CustomRange {
  from: string;
  to: string;
}

const hostIds = new WeakMap<object, string>();
let nextHostId = 0;

function useUsageHost() {
  const paseo = usePaseo();
  let hostId = hostIds.get(paseo);
  if (!hostId) {
    hostId = String(++nextHostId);
    hostIds.set(paseo, hostId);
  }
  return hostId;
}

export function useUsageView(input: Extract<UsageQueryInput, { kind: "view" }>, enabled: boolean) {
  return useQuery(usageViewOptions(useQueryClient(), useUsageHost(), useRpc(usageQueryRpc), input, enabled));
}

export function useUsageToday() {
  return useQuery(usageTodayOptions(useQueryClient(), useUsageHost(), useRpc(usageQueryRpc)));
}

export function useUnpricedModels() {
  return useQuery(usageUnpricedOptions(useQueryClient(), useUsageHost(), useRpc(usageQueryRpc)));
}

export function useInvalidateUsage() {
  const client = useQueryClient();
  const hostId = useUsageHost();
  return () => invalidateUsage(client, hostId);
}

export function useAgentsConfig() {
  const call = useRpc(usageAgentsGetRpc);
  return useQuery({
    queryKey: ["agent-usage-agents"],
    queryFn: () => call({}),
    staleTime: 30_000,
  });
}

export function useSetAgentsConfig() {
  const call = useRpc(usageAgentsSetRpc);
  return call;
}

export function useRefreshUsage() {
  const call = useRpc(usageRefreshRpc);
  return call;
}

export function usePrefs(systemLocale?: "zh" | "en") {
  const call = useRpc(usagePrefsGetRpc);
  return useQuery({
    queryKey: PREFS_QUERY_KEY,
    queryFn: () => call(systemLocale ? { locale: systemLocale } : {}),
    staleTime: 30_000,
  });
}

export function useSetPrefs() {
  return useRpc(usagePrefsSetRpc);
}

export function useUpdateCheck() {
  const call = useRpc(usageUpdateCheckRpc);
  return useQuery({
    queryKey: ["agent-usage", "update-check"],
    queryFn: () => call({}),
    staleTime: 3_600_000,
    refetchOnWindowFocus: false,
    retry: 1,
  });
}
