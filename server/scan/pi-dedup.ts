/**
 * Cross-file dedup ledger cap. Every counted message leaves an
 * "entryId@timestamp" key behind so that copies in other files are skipped.
 * 400k entries is decades of headroom; if the cap is ever reached the oldest
 * keys are dropped first (a much-older message newly copied into a fork could
 * then be counted again, which is acceptable at that scale).
 */
export const PI_SEEN_LIMIT = 400_000;

export interface PiDedup {
  /** Whether a message should be counted; identifiers are recorded only when complete. */
  claim(id: unknown, timestamp: unknown): boolean;
  /** Drops the oldest keys above the cap once a file scan finishes. */
  trim(): void;
}

interface PiDedupState {
  pi: { seen: string[] };
}

interface CachedLedger {
  keys: string[];
  seen: Set<string>;
}

/** Reuse the dedup lookup across files in one scan; rebuilt if the ledger array is replaced. */
const seenCache = new WeakMap<PiDedupState, CachedLedger>();

function currentLedgerOf(state: PiDedupState): CachedLedger {
  const cached = seenCache.get(state);
  if (cached?.keys === state.pi.seen) return cached;
  const keys = state.pi.seen;
  const seen = new Set(keys);
  const ledger = { keys, seen };
  seenCache.set(state, ledger);
  return ledger;
}

export function piDedupOf(state: PiDedupState): PiDedup {
  currentLedgerOf(state);
  return {
    claim(id, timestamp) {
      const ledger = currentLedgerOf(state);
      if (typeof id !== "string" || !id || typeof timestamp !== "string" || !timestamp) return true;
      const key = `${id}@${timestamp}`;
      if (ledger.seen.has(key)) return false;
      ledger.seen.add(key);
      ledger.keys.push(key);
      return true;
    },
    trim() {
      const ledger = currentLedgerOf(state);
      if (ledger.keys.length > PI_SEEN_LIMIT) {
        const removed = ledger.keys.splice(0, ledger.keys.length - PI_SEEN_LIMIT);
        for (const key of removed) ledger.seen.delete(key);
      }
    },
  };
}
