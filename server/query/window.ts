import type { UsageGranularity, UsageRangeKey } from "../../shared/usage";

const CALENDAR_DAYS = 365;
const DAY_MS = 86_400_000;

interface RangePlan {
  periodKeys: string[];
  periodKeyOf(bucketKey: string): string;
  label(key: string): string;
  full(key: string): string;
}

export interface RangeWindow {
  start: Date;
  end: Date;
}

export function dateKeyOf(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

function hourKeyOf(date: Date): string {
  return `${dateKeyOf(date)}T${String(date.getHours()).padStart(2, "0")}`;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days);
}

function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate());
}

function alignHour(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours());
}

function startOfWeek(date: Date): Date {
  return addDays(startOfDay(date), -((date.getDay() + 6) % 7));
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function parseDateKey(key: string): { year: number; month: number; day: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
  return match ? { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) } : null;
}

export function dateOfKey(key: string): Date | null {
  const parsed = parseDateKey(key.slice(0, 10));
  return parsed ? new Date(parsed.year, parsed.month - 1, parsed.day) : null;
}

function shortDay(key: string): string {
  const parsed = parseDateKey(key);
  return parsed ? `${parsed.month}/${parsed.day}` : key;
}

function weekKeyOf(dateKey: string): string {
  const parsed = parseDateKey(dateKey);
  if (!parsed) return dateKey;
  const date = new Date(parsed.year, parsed.month - 1, parsed.day);
  const offset = (date.getDay() + 6) % 7;
  return dateKeyOf(addDays(date, -offset));
}

export function dayIndex(start: string, day: string): number {
  return Math.round((Date.parse(`${day}T00:00:00.000Z`) - Date.parse(`${start}T00:00:00.000Z`)) / DAY_MS);
}

const HOUR_KEY_LIMIT = 2400;
const DAY_KEY_LIMIT = 400;
const WEEK_KEY_LIMIT = 480;
const MONTH_KEY_LIMIT = 480;

export function rangeWindow(range: UsageRangeKey, now: Date, custom?: { from?: string; to?: string } | null): RangeWindow {
  if (range === "custom") {
    const fromParsed = custom?.from ? parseDateKey(custom.from) : null;
    const toParsed = custom?.to ? parseDateKey(custom.to) : null;
    if (!fromParsed || !toParsed) return rangeWindow("30d", now, null);
    const left = new Date(fromParsed.year, fromParsed.month - 1, fromParsed.day);
    const right = new Date(toParsed.year, toParsed.month - 1, toParsed.day);
    const first = left <= right ? left : right;
    const last = left <= right ? right : left;
    return { start: first, end: new Date(last.getFullYear(), last.getMonth(), last.getDate(), 23, 59, 59, 999) };
  }
  if (range === "24h") return { start: alignHour(new Date(now.getTime() - 23 * 3_600_000)), end: now };
  if (range === "today") return { start: startOfDay(now), end: now };
  if (range === "7d") return { start: addDays(startOfDay(now), -6), end: now };
  if (range === "30d") return { start: addDays(startOfDay(now), -29), end: now };
  if (range === "12w") return { start: addDays(startOfWeek(now), -77), end: now };
  return { start: new Date(now.getFullYear(), now.getMonth() - 11, 1), end: now };
}

export function previousWindow(range: UsageRangeKey, win: RangeWindow): RangeWindow {
  if (range === "today") {
    const end = new Date(win.start.getTime() - 1);
    return { start: startOfDay(addDays(win.start, -1)), end };
  }
  const span = Math.max(1, win.end.getTime() - win.start.getTime());
  return { start: new Date(win.start.getTime() - span - 1), end: new Date(win.start.getTime() - 1) };
}

function hourKeysIn(win: RangeWindow): string[] {
  const end = alignHour(win.end);
  let start = alignHour(win.start);
  const earliest = new Date(end.getTime() - (HOUR_KEY_LIMIT - 1) * 3_600_000);
  if (start < earliest) start = earliest;
  const keys: string[] = [];
  for (let cursor = start; cursor <= end; cursor = new Date(cursor.getTime() + 3_600_000)) {
    const key = hourKeyOf(cursor);
    if (keys[keys.length - 1] !== key) keys.push(key);
  }
  return keys;
}

function dayKeysIn(win: RangeWindow): string[] {
  const keys: string[] = [];
  const last = startOfDay(win.end);
  for (let cursor = startOfDay(win.start), guard = 0; cursor <= last && guard < DAY_KEY_LIMIT; cursor = addDays(cursor, 1), guard += 1) {
    keys.push(dateKeyOf(cursor));
  }
  return keys;
}

function weekKeysIn(win: RangeWindow): string[] {
  const keys: string[] = [];
  const last = startOfWeek(win.end);
  for (let cursor = startOfWeek(win.start), guard = 0; cursor <= last && guard < WEEK_KEY_LIMIT; cursor = addDays(cursor, 7), guard += 1) {
    keys.push(dateKeyOf(cursor));
  }
  return keys;
}

function monthKeysIn(win: RangeWindow): string[] {
  const keys: string[] = [];
  const last = startOfMonth(win.end);
  for (let cursor = startOfMonth(win.start), guard = 0; cursor <= last && guard < MONTH_KEY_LIMIT; cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1), guard += 1) {
    const month = String(cursor.getMonth() + 1).padStart(2, "0");
    keys.push(`${cursor.getFullYear()}-${month}`);
  }
  return keys;
}

export function buildPlan(win: RangeWindow, granularity: UsageGranularity): RangePlan {
  if (granularity === "hour") {
    return {
      periodKeys: hourKeysIn(win),
      periodKeyOf: (key) => key.slice(0, 13),
      label: (key) => `${key.slice(11, 13)}:00`,
      full: (key) => `${key.slice(0, 10)} ${key.slice(11, 13)}:00`,
    };
  }
  if (granularity === "week") {
    return {
      periodKeys: weekKeysIn(win),
      periodKeyOf: (key) => weekKeyOf(key.slice(0, 10)),
      label: (key) => shortDay(key),
      full: (key) => {
        const monday = dateOfKey(key);
        return monday ? `${shortDay(key)}\u2013${shortDay(dateKeyOf(addDays(monday, 6)))}` : key;
      },
    };
  }
  if (granularity === "month") {
    return {
      periodKeys: monthKeysIn(win),
      periodKeyOf: (key) => key.slice(0, 7),
      label: (key) => {
        const [year, month] = key.split("-");
        return `${year}/${Number(month)}`;
      },
      full: (key) => key,
    };
  }
  return {
    periodKeys: dayKeysIn(win),
    periodKeyOf: (key) => key.slice(0, 10),
    label: (key) => shortDay(key.slice(0, 10)),
    full: (key) => key.slice(0, 10),
  };
}

export function hourBounds(win: RangeWindow) {
  return { startKey: hourKeyOf(win.start), endKey: hourKeyOf(win.end) };
}

export function calendarWindow(now: Date) {
  const end = startOfDay(now);
  const rawStart = addDays(end, -(CALENDAR_DAYS - 1));
  const startDate = addDays(rawStart, -((rawStart.getDay() + 6) % 7));
  const days = Math.round((end.getTime() - startDate.getTime()) / DAY_MS) + 1;
  return { start: dateKeyOf(startDate), startMs: startDate.getTime(), days };
}
