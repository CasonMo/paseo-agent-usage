import type { ArchivedFileState, FileState, ScanState } from "./state";
import { localHourKey } from "./local-time";
import { addBucketByKey, mergeBuckets, mergeSessionEntry, sanitizeBuckets, sanitizeSessions } from "./usage-aggregates";

export const DEFAULT_ARCHIVE_RETENTION_DAYS = 0;

function dropRecentForFile(state: ScanState, filePath: string | undefined): void {
  if (!filePath) return;
  for (const [harness, list] of Object.entries(state.recent)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const filtered = list.filter((record) => record.f !== filePath);
    if (filtered.length !== list.length) state.recent[harness] = filtered;
  }
}

/** Moves a deleted file's recorded contribution into `state.archive` so future active-file shrinks cannot erase it. */
export function archiveFileContribution(state: ScanState, fileState: FileState, filePath?: string): void {
  const hasBuckets = Boolean(fileState.buckets && Object.keys(fileState.buckets).length > 0);
  const hasSessions = Boolean(fileState.sessions && Object.keys(fileState.sessions).length > 0);
  if (!hasBuckets && !hasSessions) return;
  state.archive ??= { buckets: {}, sessions: {} };
  mergeBuckets(state.archive.buckets, fileState.buckets, 1);
  if (fileState.sessions) {
    for (const [key, entry] of Object.entries(fileState.sessions)) {
      mergeSessionEntry(state.archive.sessions, key, entry, 1);
    }
  }
  if (filePath) {
    state.archive.files ??= {};
    const snapshot: ArchivedFileState = {};
    if (hasBuckets) snapshot.buckets = sanitizeBuckets(fileState.buckets);
    if (hasSessions) snapshot.sessions = sanitizeSessions(fileState.sessions);
    if (fileState.ledgerFrom0) snapshot.ledgerFrom0 = true;
    state.archive.files[filePath] = snapshot;
  }
}

/** Surgically revokes a single shrunk file's contribution from `state` without disturbing any other file or archive. */
export function revokeFileContribution(state: ScanState, fileState: FileState, filePath?: string): void {
  mergeBuckets(state.buckets, fileState.buckets, -1);
  if (fileState.sessions) {
    for (const [key, entry] of Object.entries(fileState.sessions)) {
      mergeSessionEntry(state.sessions, key, entry, -1);
    }
  }
  dropRecentForFile(state, filePath);
}

/**
 * Revokes a previously archived file's contribution when the path reappears on disk
 * (e.g. remounted drive or sync-tool rename-and-replace).
 */
export function revokeArchivedFile(state: ScanState, filePath: string): "none" | "revoked" | "legacy_reset" {
  const archived = state.archive?.files?.[filePath];
  if (!archived || !state.archive) return "none";
  delete state.archive.files![filePath];
  if (state.archive.files && Object.keys(state.archive.files).length === 0) delete state.archive.files;

  mergeBuckets(state.archive.buckets, archived.buckets, -1);
  if (archived.sessions) {
    for (const [key, entry] of Object.entries(archived.sessions)) {
      mergeSessionEntry(state.archive.sessions, key, entry, -1);
    }
  }
  if (Object.keys(state.archive.buckets).length === 0 && Object.keys(state.archive.sessions).length === 0) {
    delete state.archive;
  }

  if (!archived.ledgerFrom0) return "legacy_reset";

  mergeBuckets(state.buckets, archived.buckets, -1);
  if (archived.sessions) {
    for (const [key, entry] of Object.entries(archived.sessions)) {
      mergeSessionEntry(state.sessions, key, entry, -1);
    }
  }
  dropRecentForFile(state, filePath);
  return "revoked";
}

export function pruneArchivedHistoryAt(state: ScanState, retentionDays: number, now: number): void {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return;
  const cutoffMs = now - retentionDays * 86_400_000;
  const cutoffHour = localHourKey(cutoffMs);

  if (state.archive) {
    for (const [key, bucket] of Object.entries(state.archive.buckets)) {
      const hour = key.split("\u0001", 1)[0] ?? "";
      if (hour && hour < cutoffHour) {
        addBucketByKey(state.buckets, key, {
          r: -bucket.r,
          i: -bucket.i,
          o: -bucket.o,
          cr: -bucket.cr,
          cw: -bucket.cw,
          rz: -bucket.rz,
          cost: -bucket.cost,
          credits: -bucket.credits,
          ...(bucket.bt ? { bt: [-bucket.bt[0], -bucket.bt[1], -bucket.bt[2], -bucket.bt[3]] } : {}),
        });
        delete state.archive.buckets[key];
        if (state.archive.files) {
          for (const fileEntry of Object.values(state.archive.files)) {
            if (fileEntry.buckets) delete fileEntry.buckets[key];
          }
        }
      }
    }
    for (const [key, entry] of Object.entries(state.archive.sessions)) {
      if (entry.e > 0 && entry.e < cutoffMs) {
        mergeSessionEntry(state.sessions, key, entry, -1);
        delete state.archive.sessions[key];
        if (state.archive.files) {
          for (const fileEntry of Object.values(state.archive.files)) {
            if (fileEntry.sessions) delete fileEntry.sessions[key];
          }
        }
      }
    }
    if (state.archive.files) {
      for (const [filePath, fileEntry] of Object.entries(state.archive.files)) {
        if (fileEntry.buckets && Object.keys(fileEntry.buckets).length === 0) delete fileEntry.buckets;
        if (fileEntry.sessions && Object.keys(fileEntry.sessions).length === 0) delete fileEntry.sessions;
        if (!fileEntry.buckets && !fileEntry.sessions) delete state.archive.files[filePath];
      }
      if (Object.keys(state.archive.files).length === 0) delete state.archive.files;
    }
    if (Object.keys(state.archive.buckets).length === 0 && Object.keys(state.archive.sessions).length === 0) {
      delete state.archive;
    }
  }

  if (state.agy) {
    for (const [sid, conv] of Object.entries(state.agy)) {
      if (!conv.archived) continue;
      let latestHour = "";
      for (const key of Object.keys(conv.buckets)) {
        const hour = key.split("\u0001", 1)[0] ?? "";
        if (hour > latestHour) latestHour = hour;
      }
      const sessionExpired = conv.session ? conv.session.e > 0 && conv.session.e < cutoffMs : true;
      const bucketsExpired = !latestHour || latestHour < cutoffHour;
      if (sessionExpired && bucketsExpired) {
        mergeBuckets(state.buckets, conv.buckets, -1);
        if (conv.session) mergeSessionEntry(state.sessions, `agy\u0001${sid}`, conv.session, -1);
        delete state.agy[sid];
      }
    }
    if (Object.keys(state.agy).length === 0) delete state.agy;
  }
}
