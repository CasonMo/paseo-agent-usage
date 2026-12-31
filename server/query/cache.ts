import type { UsageGranularity, UsagePart, UsageRangeKey } from "../../shared/usage";

export const QUERY_CACHE_MAX_ENTRIES = 128;

const TREND_PARTS: ReadonlySet<UsagePart> = new Set<UsagePart>(["series"]);

export interface QueryScopeKey {
  range: UsageRangeKey;
  origin?: string;
  agent?: string;
  from?: string;
  to?: string;
  enabled: string;
  prices: string;
}

export interface QueryCacheOptions {
  maxEntries?: number;
  now?: () => number;
}

interface CacheEntry {
  value: unknown;
  createdAt: number;
  expiresAt: number;
}

export function queryFreshnessDeadline(now: number): number {
  const date = new Date(now);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate(), date.getHours() + 1).getTime();
}

export class UsageQueryCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly maxEntries: number;
  private readonly clock: () => number;
  private currentGeneration = 0;

  constructor(options: QueryCacheOptions = {}) {
    this.maxEntries = Math.max(1, Math.floor(options.maxEntries ?? QUERY_CACHE_MAX_ENTRIES));
    this.clock = options.now ?? Date.now;
  }

  get generation(): number {
    return this.currentGeneration;
  }

  now(): number {
    return this.clock();
  }

  invalidate(): void {
    this.currentGeneration += 1;
    this.entries.clear();
  }

  clear(): void {
    this.entries.clear();
  }

  baseKey(scope: QueryScopeKey): string {
    return JSON.stringify([
      this.currentGeneration,
      scope.range,
      scope.origin ?? null,
      scope.agent ?? null,
      scope.from ?? null,
      scope.to ?? null,
      scope.enabled,
      scope.prices,
    ]);
  }

  partKey(base: string, part: UsagePart, granularity: UsageGranularity): string {
    return JSON.stringify([base, part, TREND_PARTS.has(part) ? granularity : "*"]);
  }

  private slotKey(base: string, slot: string): string {
    return JSON.stringify([base, "@", slot]);
  }

  private readKey(key: string): { value: unknown; expiresAt: number } | undefined {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    const now = this.clock();
    if (now < entry.createdAt || now >= entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return { value: entry.value, expiresAt: entry.expiresAt };
  }

  private writeKey(key: string, value: unknown, deadline: number): void {
    const now = this.clock();
    if (now >= deadline) return;
    this.entries.delete(key);
    this.entries.set(key, { value, createdAt: now, expiresAt: deadline });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
  }

  read(base: string, part: UsagePart, granularity: UsageGranularity): { value: unknown; expiresAt: number } | undefined {
    return this.readKey(this.partKey(base, part, granularity));
  }

  write(base: string, part: UsagePart, granularity: UsageGranularity, value: unknown, deadline: number): void {
    this.writeKey(this.partKey(base, part, granularity), value, deadline);
  }

  readToolbar(base: string): unknown | undefined {
    return this.readSlot(base, "toolbar");
  }

  writeToolbar(base: string, value: unknown, deadline: number): void {
    this.writeSlot(base, "toolbar", value, deadline);
  }

  readSlot(base: string, slot: string): unknown | undefined {
    return this.readKey(this.slotKey(base, slot))?.value;
  }

  writeSlot(base: string, slot: string, value: unknown, deadline: number): void {
    this.writeKey(this.slotKey(base, slot), value, deadline);
  }

  size(): number {
    return this.entries.size;
  }
}
