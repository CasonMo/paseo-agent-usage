import type { UsagePart, UsageViewData } from "../../shared/usage";
import type { UsageBucket } from "../scan/state";
import { group } from "./aggregates";
import { round0 } from "./pricing";
import { calendarWindow, dateKeyOf, dayIndex } from "./window";

export function createActivity(now: Date, parts: ReadonlySet<UsagePart>) {
  if (!parts.has("calendar") && !parts.has("activeDays")) return;
  const { start, startMs, days } = calendarWindow(now);
  const last = dateKeyOf(now);
  const entries = new Map<string, { tokens: number; requests: number; sessions: number }>();

  function day(key: string) {
    return group(entries, key, () => ({ tokens: 0, requests: 0, sessions: 0 }));
  }

  function includes(date: string): boolean {
    return date >= start && date <= last;
  }

  function addBucket(date: string, bucket: UsageBucket): void {
    const entry = day(date);
    entry.tokens += round0(bucket.i + bucket.o + bucket.cr + bucket.cw);
    entry.requests += round0(bucket.r);
  }

  function addSession(timestamp: number): void {
    if (timestamp < startMs || timestamp > now.getTime()) return;
    day(dateKeyOf(new Date(round0(timestamp)))).sessions += 1;
  }

  function finish(data: UsageViewData): void {
    const calendar = parts.has("calendar") ? {
      start,
      tokens: Array<number>(days).fill(0),
      requests: Array<number>(days).fill(0),
      sessions: Array<number>(days).fill(0),
    } : undefined;
    let active = 0;
    for (const [date, entry] of entries) {
      const index = dayIndex(start, date);
      if (!(index >= 0 && index < days)) continue;
      if (entry.tokens > 0 || entry.requests > 0 || entry.sessions > 0) active += 1;
      if (calendar) {
        calendar.tokens[index] = entry.tokens;
        calendar.requests[index] = entry.requests;
        calendar.sessions[index] = entry.sessions;
      }
    }
    if (calendar) data.calendar = calendar;
    if (parts.has("activeDays")) data.activeDays = { active, days };
  }

  return { includes, addBucket, addSession, finish };
}
