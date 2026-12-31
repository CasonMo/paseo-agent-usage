import type { UsageOrigin, UsageQueryOutput } from "../../shared/usage";
import type { Locale, Translate } from "../i18n";

function pullDate(timestamp: number | null): Date | null {
  if (!timestamp || !Number.isFinite(timestamp)) return null;
  const date = new Date(timestamp);
  return Number.isFinite(date.getTime()) ? date : null;
}

export function originStatusText(t: Translate, status: unknown, lastPullAt: number | null): string {
  if (status === "pulling") return t("origin.pulling");
  if (status === "error") return t("origin.error");
  if (status === "never") return t("origin.never");
  if (status !== "ok") return "—";
  const date = pullDate(lastPullAt);
  if (!date) return t("origin.ok");
  const hours = String(date.getHours()).padStart(2, "0");
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return t("origin.synced", { time: `${hours}:${minutes}` });
}

export function originStatus(locale: Locale, status: unknown): string {
  if (status === "ok") return locale === "zh" ? "正常" : "OK";
  if (status === "pulling") return locale === "zh" ? "拉取中" : "Pulling";
  if (status === "error") return locale === "zh" ? "失败" : "Error";
  if (status === "never") return locale === "zh" ? "未拉取" : "Never";
  return "—";
}

export function originSync(locale: Locale, origin: Pick<UsageOrigin, "id" | "status" | "lastPullAt">): string {
  const status = originStatus(locale, origin.status);
  const date = pullDate(origin.lastPullAt);
  if (!date) return origin.id === "local" ? `${status} · ${locale === "zh" ? "本机数据" : "Local data"}` : status;
  const time = date.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  return `${status} · ${time}`;
}

export function scanStatus(locale: Locale, { scanError }: { scanError?: string | null }): string {
  if (scanError) return locale === "zh" ? "扫描有错误" : "Scan error";
  if (scanError === null) return locale === "zh" ? "未报告扫描错误" : "No scan error reported";
  return "—";
}

type TodayData = Pick<Extract<UsageQueryOutput, { kind: "today" }>, "totalTokens" | "scanning">;

export function todaySummary(
  locale: Locale,
  { data, isError, isPlaceholderData }: { data: TodayData | undefined; isError: boolean; isPlaceholderData: boolean },
  format: (tokens: number) => string,
) {
  const title = locale === "zh" ? "今日 Token" : "Today's tokens";
  if (isError) {
    const unavailable = locale === "zh" ? "读取失败" : "Unavailable";
    return { text: unavailable, accessibilityLabel: `${title}: ${unavailable}` };
  }
  if (!data || isPlaceholderData) {
    const description = locale === "zh" ? "暂无数据" : "No data";
    return { text: "—", accessibilityLabel: `${title}: ${description}` };
  }
  const value = format(data.totalTokens);
  const status = data.scanning ? (locale === "zh" ? "扫描中" : "Scanning") : null;
  return {
    text: status ? `${value} · ${status}` : value,
    accessibilityLabel: `${title}: ${data.totalTokens}${status ? ` · ${status}` : ""}`,
  };
}
