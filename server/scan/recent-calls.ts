export const MAX_RECENT_PER_AGENT = 400;

export function recordRecentCall<Entry extends { id?: string }>(
  recent: Record<string, Entry[]>,
  harness: string,
  record: Entry,
  replaceId?: string,
): void {
  let list = recent[harness];
  if (!list) {
    list = [];
    recent[harness] = list;
  }
  if (replaceId) {
    const floor = Math.max(0, list.length - 32);
    for (let index = list.length - 1; index >= floor; index -= 1) {
      if (list[index]?.id === replaceId) {
        list[index] = record;
        return;
      }
    }
  }
  list.push(record);
  if (list.length > MAX_RECENT_PER_AGENT) list.splice(0, list.length - MAX_RECENT_PER_AGENT);
}
