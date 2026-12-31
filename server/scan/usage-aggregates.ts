import type { SessionEntry, SessionModelTokens, TokenTuple, UsageBucket } from "./state";

export function applyModelTuple(
  map: Record<string, SessionModelTokens> | undefined,
  model: string | undefined,
  i: number,
  o: number,
  cr: number,
  cw: number,
): Record<string, SessionModelTokens> | undefined {
  if (!model || (i === 0 && o === 0 && cr === 0 && cw === 0)) return map;
  const nextMap = map ?? {};
  const prev = nextMap[model] ?? [0, 0, 0, 0];
  const next: SessionModelTokens = [prev[0] + i, prev[1] + o, prev[2] + cr, prev[3] + cw];
  if (next[0] <= 0 && next[1] <= 0 && next[2] <= 0 && next[3] <= 0) {
    delete nextMap[model];
    return Object.keys(nextMap).length > 0 ? nextMap : undefined;
  }
  nextMap[model] = next;
  return nextMap;
}

export function seedLegacySessionBilled(entry: SessionEntry): void {
  if (entry.cost <= 0 || entry.bt !== undefined || !entry.models) return;
  const bt: Record<string, SessionModelTokens> = {};
  for (const [model, tuple] of Object.entries(entry.models)) {
    bt[model] = [tuple[0], tuple[1], tuple[2], tuple[3]];
  }
  if (Object.keys(bt).length > 0) entry.bt = bt;
}

function addTokenTuple(target: TokenTuple | undefined, delta: readonly [number, number, number, number]): TokenTuple | undefined {
  const next: TokenTuple = [
    (target?.[0] ?? 0) + delta[0],
    (target?.[1] ?? 0) + delta[1],
    (target?.[2] ?? 0) + delta[2],
    (target?.[3] ?? 0) + delta[3],
  ];
  if (next[0] <= 0 && next[1] <= 0 && next[2] <= 0 && next[3] <= 0) return undefined;
  return next;
}

export function addBucketByKey(
  buckets: Record<string, UsageBucket>,
  key: string,
  delta: Partial<UsageBucket> & { r: number },
): void {
  let bucket = buckets[key];
  const isNew = !bucket;
  if (!bucket) {
    bucket = { r: 0, i: 0, o: 0, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0 };
    buckets[key] = bucket;
  } else if (bucket.bt === undefined && bucket.cost > 0 && ((delta.cost ?? 0) > 0 || delta.bt !== undefined || delta.r > 0)) {
    // Legacy bucket had reported cost without `bt`: seed its prior tokens as billed before mixing.
    bucket.bt = [bucket.i, bucket.o, bucket.cr, bucket.cw];
  }
  const di = delta.i ?? 0;
  const do_ = delta.o ?? 0;
  const dcr = delta.cr ?? 0;
  const dcw = delta.cw ?? 0;
  const dcost = delta.cost ?? 0;
  bucket.r += delta.r;
  bucket.i += di;
  bucket.o += do_;
  bucket.cr += dcr;
  bucket.cw += dcw;
  bucket.rz += delta.rz ?? 0;
  bucket.cost += dcost;
  bucket.credits += delta.credits ?? 0;
  if (delta.bt !== undefined) {
    const nextBt = addTokenTuple(bucket.bt, delta.bt);
    if (nextBt) bucket.bt = nextBt;
    else delete bucket.bt;
  } else if (dcost > 0) {
    const nextBt = addTokenTuple(bucket.bt, [di, do_, dcr, dcw]);
    if (nextBt) bucket.bt = nextBt;
    else delete bucket.bt;
  } else if (isNew && bucket.bt) {
    delete bucket.bt;
  }
  if (bucket.cost <= 0 && bucket.bt) delete bucket.bt;
  if (
    bucket.r <= 0 &&
    bucket.i <= 0 &&
    bucket.o <= 0 &&
    bucket.cr <= 0 &&
    bucket.cw <= 0 &&
    bucket.rz <= 0 &&
    bucket.cost <= 0 &&
    bucket.credits <= 0
  ) {
    delete buckets[key];
  }
}

export function mergeSessionEntry(
  sessions: Record<string, SessionEntry>,
  key: string,
  entry: SessionEntry,
  sign: 1 | -1 = 1,
): void {
  let target = sessions[key];
  if (!target) {
    if (sign < 0 || entry.r <= 0) return;
    target = { s: entry.s, e: entry.e, r: 0, i: 0, o: 0, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0, p: entry.p };
    sessions[key] = target;
  } else if (sign > 0 && target.cost > 0 && target.bt === undefined && entry.bt !== undefined) {
    seedLegacySessionBilled(target);
  }
  target.r += sign * entry.r;
  target.i += sign * entry.i;
  target.o += sign * entry.o;
  target.cr += sign * entry.cr;
  target.cw += sign * entry.cw;
  target.rz += sign * entry.rz;
  target.cost += sign * entry.cost;
  target.credits += sign * entry.credits;
  if (entry.models) {
    for (const [model, tuple] of Object.entries(entry.models)) {
      target.models = applyModelTuple(target.models, model, sign * tuple[0], sign * tuple[1], sign * tuple[2], sign * tuple[3]);
    }
  }
  if (entry.bt) {
    for (const [model, tuple] of Object.entries(entry.bt)) {
      target.bt = applyModelTuple(target.bt, model, sign * tuple[0], sign * tuple[1], sign * tuple[2], sign * tuple[3]);
    }
  } else if (sign > 0 && entry.cost > 0 && entry.models && target.bt !== undefined) {
    for (const [model, tuple] of Object.entries(entry.models)) {
      target.bt = applyModelTuple(target.bt, model, tuple[0], tuple[1], tuple[2], tuple[3]);
    }
  }
  if (target.cost <= 0 && target.bt) delete target.bt;
  if (sign > 0) {
    if (entry.p && !target.p) target.p = entry.p;
    if (entry.title && !target.title) target.title = entry.title;
    if (entry.s > 0 && (target.s === 0 || entry.s < target.s)) target.s = entry.s;
    if (entry.e > target.e) target.e = entry.e;
  }
  if (target.r <= 0 && target.i <= 0 && target.o <= 0 && target.cr <= 0 && target.cw <= 0) {
    delete sessions[key];
  }
}

export function mergeBuckets(
  target: Record<string, UsageBucket>,
  source: Record<string, UsageBucket> | undefined,
  sign: 1 | -1 = 1,
): void {
  if (!source) return;
  for (const [key, bucket] of Object.entries(source)) {
    const existing = target[key];
    const bt: TokenTuple | undefined = bucket.bt
      ? [sign * bucket.bt[0], sign * bucket.bt[1], sign * bucket.bt[2], sign * bucket.bt[3]]
      : sign > 0 && bucket.cost > 0 && existing?.bt !== undefined
        ? [bucket.i, bucket.o, bucket.cr, bucket.cw]
        : undefined;
    addBucketByKey(target, key, {
      r: sign * bucket.r,
      i: sign * bucket.i,
      o: sign * bucket.o,
      cr: sign * bucket.cr,
      cw: sign * bucket.cw,
      rz: sign * bucket.rz,
      cost: sign * bucket.cost,
      credits: sign * bucket.credits,
      ...(bt !== undefined ? { bt } : {}),
    });
  }
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function sanitizeTokenTuple(raw: unknown): TokenTuple | undefined {
  if (!Array.isArray(raw) || raw.length < 4) return undefined;
  const entry: TokenTuple = [finite(raw[0]), finite(raw[1]), finite(raw[2]), finite(raw[3])];
  return entry[0] > 0 || entry[1] > 0 || entry[2] > 0 || entry[3] > 0 ? entry : undefined;
}

export function sanitizeBuckets(raw: unknown): Record<string, UsageBucket> {
  const buckets: Record<string, UsageBucket> = {};
  if (!raw || typeof raw !== "object") return buckets;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const bucket: UsageBucket = {
      r: finite(record.r),
      i: finite(record.i),
      o: finite(record.o),
      cr: finite(record.cr),
      cw: finite(record.cw),
      rz: finite(record.rz),
      cost: finite(record.cost),
      credits: finite(record.credits),
    };
    const bt = sanitizeTokenTuple(record.bt);
    if (bt && bucket.cost > 0) bucket.bt = bt;
    buckets[key] = bucket;
  }
  return buckets;
}

function sanitizeSessionModels(raw: unknown): Record<string, SessionModelTokens> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const models: Record<string, SessionModelTokens> = {};
  for (const [model, tuple] of Object.entries(raw as Record<string, unknown>)) {
    if (!model) continue;
    const entry = sanitizeTokenTuple(tuple);
    if (entry) models[model] = entry;
  }
  return Object.keys(models).length > 0 ? models : undefined;
}

export function sanitizeSessions(raw: unknown): Record<string, SessionEntry> {
  const sessions: Record<string, SessionEntry> = {};
  if (!raw || typeof raw !== "object") return sessions;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const models = sanitizeSessionModels(record.models);
    const bt = sanitizeSessionModels(record.bt);
    const entry: SessionEntry = {
      s: finite(record.s),
      e: finite(record.e),
      r: finite(record.r),
      i: finite(record.i),
      o: finite(record.o),
      cr: finite(record.cr),
      cw: finite(record.cw),
      rz: finite(record.rz),
      cost: finite(record.cost),
      credits: finite(record.credits),
      p: typeof record.p === "string" ? record.p : "",
    };
    if (typeof record.title === "string") entry.title = record.title;
    if (models) entry.models = models;
    if (bt && entry.cost > 0) entry.bt = bt;
    sessions[key] = entry;
  }
  return sessions;
}
