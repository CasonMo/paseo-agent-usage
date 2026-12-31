"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// server/remote/collector.ts
var import_node_os7 = require("os");
var import_node_path10 = require("path");

// server/scan/scanner.ts
var import_promises3 = require("fs/promises");

// server/scan/claude.ts
var import_node_os = require("os");
var import_node_path4 = require("path");

// server/scan/local-time.ts
function localDateKey(ms) {
  const date = new Date(ms);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}
function localHourKey(ms) {
  const date = new Date(ms);
  return `${localDateKey(ms)}T${String(date.getHours()).padStart(2, "0")}`;
}

// server/scan/usage-aggregates.ts
function applyModelTuple(map, model, i, o, cr, cw) {
  if (!model || i === 0 && o === 0 && cr === 0 && cw === 0) return map;
  const nextMap = map ?? {};
  const prev = nextMap[model] ?? [0, 0, 0, 0];
  const next = [prev[0] + i, prev[1] + o, prev[2] + cr, prev[3] + cw];
  if (next[0] <= 0 && next[1] <= 0 && next[2] <= 0 && next[3] <= 0) {
    delete nextMap[model];
    return Object.keys(nextMap).length > 0 ? nextMap : void 0;
  }
  nextMap[model] = next;
  return nextMap;
}
function seedLegacySessionBilled(entry) {
  if (entry.cost <= 0 || entry.bt !== void 0 || !entry.models) return;
  const bt = {};
  for (const [model, tuple] of Object.entries(entry.models)) {
    bt[model] = [tuple[0], tuple[1], tuple[2], tuple[3]];
  }
  if (Object.keys(bt).length > 0) entry.bt = bt;
}
function addTokenTuple(target, delta) {
  const next = [
    ((target == null ? void 0 : target[0]) ?? 0) + delta[0],
    ((target == null ? void 0 : target[1]) ?? 0) + delta[1],
    ((target == null ? void 0 : target[2]) ?? 0) + delta[2],
    ((target == null ? void 0 : target[3]) ?? 0) + delta[3]
  ];
  if (next[0] <= 0 && next[1] <= 0 && next[2] <= 0 && next[3] <= 0) return void 0;
  return next;
}
function addBucketByKey(buckets, key, delta) {
  let bucket = buckets[key];
  const isNew = !bucket;
  if (!bucket) {
    bucket = { r: 0, i: 0, o: 0, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0 };
    buckets[key] = bucket;
  } else if (bucket.bt === void 0 && bucket.cost > 0 && ((delta.cost ?? 0) > 0 || delta.bt !== void 0 || delta.r > 0)) {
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
  if (delta.bt !== void 0) {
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
  if (bucket.r <= 0 && bucket.i <= 0 && bucket.o <= 0 && bucket.cr <= 0 && bucket.cw <= 0 && bucket.rz <= 0 && bucket.cost <= 0 && bucket.credits <= 0) {
    delete buckets[key];
  }
}
function mergeSessionEntry(sessions, key, entry, sign = 1) {
  let target = sessions[key];
  if (!target) {
    if (sign < 0 || entry.r <= 0) return;
    target = { s: entry.s, e: entry.e, r: 0, i: 0, o: 0, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0, p: entry.p };
    sessions[key] = target;
  } else if (sign > 0 && target.cost > 0 && target.bt === void 0 && entry.bt !== void 0) {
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
  } else if (sign > 0 && entry.cost > 0 && entry.models && target.bt !== void 0) {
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
function mergeBuckets(target, source, sign = 1) {
  if (!source) return;
  for (const [key, bucket] of Object.entries(source)) {
    const existing = target[key];
    const bt = bucket.bt ? [sign * bucket.bt[0], sign * bucket.bt[1], sign * bucket.bt[2], sign * bucket.bt[3]] : sign > 0 && bucket.cost > 0 && (existing == null ? void 0 : existing.bt) !== void 0 ? [bucket.i, bucket.o, bucket.cr, bucket.cw] : void 0;
    addBucketByKey(target, key, {
      r: sign * bucket.r,
      i: sign * bucket.i,
      o: sign * bucket.o,
      cr: sign * bucket.cr,
      cw: sign * bucket.cw,
      rz: sign * bucket.rz,
      cost: sign * bucket.cost,
      credits: sign * bucket.credits,
      ...bt !== void 0 ? { bt } : {}
    });
  }
}
function finite(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function sanitizeTokenTuple(raw) {
  if (!Array.isArray(raw) || raw.length < 4) return void 0;
  const entry = [finite(raw[0]), finite(raw[1]), finite(raw[2]), finite(raw[3])];
  return entry[0] > 0 || entry[1] > 0 || entry[2] > 0 || entry[3] > 0 ? entry : void 0;
}
function sanitizeBuckets(raw) {
  const buckets = {};
  if (!raw || typeof raw !== "object") return buckets;
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const record = value;
    const bucket = {
      r: finite(record.r),
      i: finite(record.i),
      o: finite(record.o),
      cr: finite(record.cr),
      cw: finite(record.cw),
      rz: finite(record.rz),
      cost: finite(record.cost),
      credits: finite(record.credits)
    };
    const bt = sanitizeTokenTuple(record.bt);
    if (bt && bucket.cost > 0) bucket.bt = bt;
    buckets[key] = bucket;
  }
  return buckets;
}
function sanitizeSessionModels(raw) {
  if (!raw || typeof raw !== "object") return void 0;
  const models = {};
  for (const [model, tuple] of Object.entries(raw)) {
    if (!model) continue;
    const entry = sanitizeTokenTuple(tuple);
    if (entry) models[model] = entry;
  }
  return Object.keys(models).length > 0 ? models : void 0;
}
function sanitizeSessions(raw) {
  const sessions = {};
  if (!raw || typeof raw !== "object") return sessions;
  for (const [key, value] of Object.entries(raw)) {
    if (!value || typeof value !== "object") continue;
    const record = value;
    const models = sanitizeSessionModels(record.models);
    const bt = sanitizeSessionModels(record.bt);
    const entry = {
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
      p: typeof record.p === "string" ? record.p : ""
    };
    if (typeof record.title === "string") entry.title = record.title;
    if (models) entry.models = models;
    if (bt && entry.cost > 0) entry.bt = bt;
    sessions[key] = entry;
  }
  return sessions;
}

// server/scan/archive-memory.ts
var DEFAULT_ARCHIVE_RETENTION_DAYS = 0;
function dropRecentForFile(state, filePath) {
  if (!filePath) return;
  for (const [harness, list] of Object.entries(state.recent)) {
    if (!Array.isArray(list) || list.length === 0) continue;
    const filtered = list.filter((record) => record.f !== filePath);
    if (filtered.length !== list.length) state.recent[harness] = filtered;
  }
}
function archiveFileContribution(state, fileState, filePath) {
  var _a;
  const hasBuckets = Boolean(fileState.buckets && Object.keys(fileState.buckets).length > 0);
  const hasSessions = Boolean(fileState.sessions && Object.keys(fileState.sessions).length > 0);
  if (!hasBuckets && !hasSessions) return;
  state.archive ?? (state.archive = { buckets: {}, sessions: {} });
  mergeBuckets(state.archive.buckets, fileState.buckets, 1);
  if (fileState.sessions) {
    for (const [key, entry] of Object.entries(fileState.sessions)) {
      mergeSessionEntry(state.archive.sessions, key, entry, 1);
    }
  }
  if (filePath) {
    (_a = state.archive).files ?? (_a.files = {});
    const snapshot = {};
    if (hasBuckets) snapshot.buckets = sanitizeBuckets(fileState.buckets);
    if (hasSessions) snapshot.sessions = sanitizeSessions(fileState.sessions);
    if (fileState.ledgerFrom0) snapshot.ledgerFrom0 = true;
    state.archive.files[filePath] = snapshot;
  }
}
function revokeFileContribution(state, fileState, filePath) {
  mergeBuckets(state.buckets, fileState.buckets, -1);
  if (fileState.sessions) {
    for (const [key, entry] of Object.entries(fileState.sessions)) {
      mergeSessionEntry(state.sessions, key, entry, -1);
    }
  }
  dropRecentForFile(state, filePath);
}
function revokeArchivedFile(state, filePath) {
  var _a, _b;
  const archived = (_b = (_a = state.archive) == null ? void 0 : _a.files) == null ? void 0 : _b[filePath];
  if (!archived || !state.archive) return "none";
  delete state.archive.files[filePath];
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
function pruneArchivedHistoryAt(state, retentionDays, now) {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return;
  const cutoffMs = now - retentionDays * 864e5;
  const cutoffHour = localHourKey(cutoffMs);
  if (state.archive) {
    for (const [key, bucket] of Object.entries(state.archive.buckets)) {
      const hour = key.split("", 1)[0] ?? "";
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
          ...bucket.bt ? { bt: [-bucket.bt[0], -bucket.bt[1], -bucket.bt[2], -bucket.bt[3]] } : {}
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
        const hour = key.split("", 1)[0] ?? "";
        if (hour > latestHour) latestHour = hour;
      }
      const sessionExpired = conv.session ? conv.session.e > 0 && conv.session.e < cutoffMs : true;
      const bucketsExpired = !latestHour || latestHour < cutoffHour;
      if (sessionExpired && bucketsExpired) {
        mergeBuckets(state.buckets, conv.buckets, -1);
        if (conv.session) mergeSessionEntry(state.sessions, `agy${sid}`, conv.session, -1);
        delete state.agy[sid];
      }
    }
    if (Object.keys(state.agy).length === 0) delete state.agy;
  }
}

// server/scan/storage.ts
var import_node_crypto2 = require("crypto");
var import_node_fs = __toESM(require("fs"));
var import_node_path2 = require("path");

// server/scan/validate-v13.ts
var DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
var USAGE_BUCKET_REQUIRED = ["r", "i", "o", "cr", "cw", "rz", "cost", "credits"];
var USAGE_BUCKET_OPTIONAL = ["bt"];
var SESSION_REQUIRED = ["s", "e", "r", "i", "o", "cr", "cw", "rz", "cost", "credits", "p"];
var SESSION_OPTIONAL = ["title", "models", "bt"];
var CALL_RECORD_REQUIRED = ["t", "m", "p", "s", "i", "o", "cr", "cw", "rz", "cost", "credits"];
var CALL_RECORD_OPTIONAL = ["id", "f"];
var RECENT_CONTRIBUTION_REQUIRED = ["id", "d", "m", "p", "i", "o", "cr", "cw", "rz"];
var FILE_REQUIRED = ["offset", "size", "mtimeMs"];
var FILE_OPTIONAL = [
  "project",
  "model",
  "session",
  "sessionTitle",
  "codexFork",
  "totals",
  "recent",
  "buckets",
  "sessions",
  "ledgerFrom0"
];
var CODEX_FORK_REQUIRED = ["forked", "point", "baselineDone", "firstTs"];
var ARCHIVE_FILE_OPTIONAL = ["buckets", "sessions", "ledgerFrom0"];
var AGY_REQUIRED = ["buckets"];
var AGY_OPTIONAL = ["session", "keys", "archived"];
var HOST_REQUIRED = [
  "target",
  "buckets",
  "recent",
  "sessions",
  "lastPullAt",
  "lastAttemptAt",
  "lastError",
  "node",
  "generatedAt"
];
var OPENCODE_REQUIRED = ["watermark", "lastId"];
var OPENCODE_OPTIONAL = ["legacyWatermark", "legacyLastId", "seen"];
var META_REQUIRED = ["lastScanAt", "scanError"];
var STATE_REQUIRED = [
  "version",
  "buckets",
  "sessions",
  "files",
  "recent",
  "opencode",
  "pi",
  "hosts",
  "meta"
];
var STATE_OPTIONAL = ["archive", "agy"];
function invalid(where) {
  throw new Error(`invalid v13 state: ${where}`);
}
function isPlainObject(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}
function requireObject(value, where) {
  if (!isPlainObject(value)) invalid(where);
  return value;
}
function hasField(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key) && object[key] !== void 0;
}
function checkKeys(object, required, optional, where) {
  for (const key of Object.keys(object)) {
    if (object[key] === void 0) continue;
    if (!required.includes(key) && !optional.includes(key)) invalid(`${where} has unexpected field`);
  }
  for (const key of required) {
    if (!hasField(object, key)) invalid(`${where}.${key} is missing`);
  }
}
function requireNumber(value, where) {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(where);
}
function requireNonNegativeSafeInteger(value, where) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(where);
  return value;
}
function requireString(value, where) {
  if (typeof value !== "string") invalid(where);
}
function requireBoolean(value, where) {
  if (typeof value !== "boolean") invalid(where);
}
function requireNullableNumber(value, where) {
  if (value !== null) requireNumber(value, where);
}
function requireNullableString(value, where) {
  if (value !== null) requireString(value, where);
}
function requireStringArray(value, where) {
  if (!Array.isArray(value)) invalid(where);
  for (const item of value) requireString(item, where);
}
function checkBucketKey(key, where) {
  const parts = key.split("");
  if (parts.length !== 4 || !isValidHourKey(parts[0] ?? "") || !parts[1]) invalid(`${where} has invalid key`);
}
function isValidHourKey(value) {
  if (value.length !== 13) return false;
  if (value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45 || value.charCodeAt(10) !== 84) return false;
  const year = digits(value, 0, 4);
  const month = digits(value, 5, 2);
  const day = digits(value, 8, 2);
  const hour = digits(value, 11, 2);
  if (year < 0 || month < 1 || month > 12 || day < 1 || hour < 0 || hour > 23) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1];
  return day <= daysInMonth;
}
function digits(value, start, length) {
  let parsed = 0;
  for (let index = start; index < start + length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return -1;
    parsed = parsed * 10 + code - 48;
  }
  return parsed;
}
function checkSessionKey(key, where) {
  const separator = key.indexOf("");
  if (separator <= 0 || separator === key.length - 1) invalid(`${where} has invalid key`);
}
function checkNonEmptyKey(key, where) {
  if (!key) invalid(`${where} has invalid key`);
}
function checkTokenTuple(value, where) {
  if (!Array.isArray(value) || value.length !== 4) invalid(where);
  for (const item of value) requireNumber(item, where);
}
function checkBucketMap(value, where) {
  const buckets = requireObject(value, where);
  for (const key of Object.keys(buckets)) {
    checkBucketKey(key, where);
    const bucket = requireObject(buckets[key], `${where} entry`);
    checkKeys(bucket, USAGE_BUCKET_REQUIRED, USAGE_BUCKET_OPTIONAL, `${where} entry`);
    for (const field of USAGE_BUCKET_REQUIRED) requireNumber(bucket[field], `${where} entry.${field}`);
    if (hasField(bucket, "bt")) checkTokenTuple(bucket.bt, `${where} entry.bt`);
  }
}
function checkSessionModels(value, where) {
  const models = requireObject(value, where);
  for (const key of Object.keys(models)) {
    checkNonEmptyKey(key, where);
    checkTokenTuple(models[key], `${where} entry`);
  }
}
function checkSessionEntry(value, where) {
  const entry = requireObject(value, where);
  checkKeys(entry, SESSION_REQUIRED, SESSION_OPTIONAL, where);
  for (const field of SESSION_REQUIRED) {
    if (field === "p") requireString(entry.p, `${where}.p`);
    else requireNumber(entry[field], `${where}.${field}`);
  }
  if (hasField(entry, "title")) requireString(entry.title, `${where}.title`);
  if (hasField(entry, "models")) checkSessionModels(entry.models, `${where}.models`);
  if (hasField(entry, "bt")) checkSessionModels(entry.bt, `${where}.bt`);
}
function checkSessionMap(value, where) {
  const sessions = requireObject(value, where);
  for (const key of Object.keys(sessions)) {
    checkSessionKey(key, where);
    checkSessionEntry(sessions[key], `${where} entry`);
  }
}
function checkRecentContribution(value, where) {
  const entry = requireObject(value, where);
  checkKeys(entry, RECENT_CONTRIBUTION_REQUIRED, [], where);
  for (const field of ["id", "d", "m", "p"]) requireString(entry[field], `${where}.${field}`);
  for (const field of ["i", "o", "cr", "cw", "rz"]) requireNumber(entry[field], `${where}.${field}`);
}
function checkCallRecord(value, where) {
  const record = requireObject(value, where);
  checkKeys(record, CALL_RECORD_REQUIRED, CALL_RECORD_OPTIONAL, where);
  for (const field of ["m", "p", "s"]) requireString(record[field], `${where}.${field}`);
  for (const field of ["t", "i", "o", "cr", "cw", "rz", "cost", "credits"]) {
    requireNumber(record[field], `${where}.${field}`);
  }
  if (hasField(record, "id")) requireString(record.id, `${where}.id`);
  if (hasField(record, "f")) requireString(record.f, `${where}.f`);
}
function checkRecentMap(value, where) {
  const recent = requireObject(value, where);
  for (const harness of Object.keys(recent)) {
    checkNonEmptyKey(harness, where);
    const list = recent[harness];
    if (!Array.isArray(list)) invalid(`${where} entry`);
    for (const record of list) checkCallRecord(record, `${where} entry`);
  }
}
function checkCodexFork(value, where) {
  const fork = requireObject(value, where);
  checkKeys(fork, CODEX_FORK_REQUIRED, [], where);
  requireBoolean(fork.forked, `${where}.forked`);
  requireNullableNumber(fork.point, `${where}.point`);
  requireBoolean(fork.baselineDone, `${where}.baselineDone`);
  requireNullableNumber(fork.firstTs, `${where}.firstTs`);
}
function checkFileState(value, where) {
  const file = requireObject(value, where);
  checkKeys(file, FILE_REQUIRED, FILE_OPTIONAL, where);
  const offset = requireNonNegativeSafeInteger(file.offset, `${where}.offset`);
  const size = requireNonNegativeSafeInteger(file.size, `${where}.size`);
  if (offset > size) invalid(`${where}.offset`);
  requireNumber(file.mtimeMs, `${where}.mtimeMs`);
  for (const field of ["project", "model", "session", "sessionTitle"]) {
    if (hasField(file, field)) requireString(file[field], `${where}.${field}`);
  }
  if (hasField(file, "codexFork")) checkCodexFork(file.codexFork, `${where}.codexFork`);
  if (hasField(file, "totals")) {
    const totals = file.totals;
    if (!Array.isArray(totals) || totals.length !== 6) invalid(`${where}.totals`);
    for (const item of totals) requireNumber(item, `${where}.totals`);
  }
  if (hasField(file, "recent")) {
    if (!Array.isArray(file.recent)) invalid(`${where}.recent`);
    for (const item of file.recent) checkRecentContribution(item, `${where}.recent`);
  }
  if (hasField(file, "buckets")) checkBucketMap(file.buckets, `${where}.buckets`);
  if (hasField(file, "sessions")) checkSessionMap(file.sessions, `${where}.sessions`);
  if (hasField(file, "ledgerFrom0")) requireBoolean(file.ledgerFrom0, `${where}.ledgerFrom0`);
}
function checkFilesMap(value, where) {
  const files = requireObject(value, where);
  for (const path of Object.keys(files)) {
    checkNonEmptyKey(path, where);
    checkFileState(files[path], `${where} entry`);
  }
}
function checkArchiveFile(value, where) {
  const entry = requireObject(value, where);
  checkKeys(entry, [], ARCHIVE_FILE_OPTIONAL, where);
  if (!hasField(entry, "buckets") && !hasField(entry, "sessions")) invalid(`${where} is empty`);
  if (hasField(entry, "buckets")) checkBucketMap(entry.buckets, `${where}.buckets`);
  if (hasField(entry, "sessions")) checkSessionMap(entry.sessions, `${where}.sessions`);
  if (hasField(entry, "ledgerFrom0")) requireBoolean(entry.ledgerFrom0, `${where}.ledgerFrom0`);
}
function checkArchive(value) {
  const archive = requireObject(value, "archive");
  checkKeys(archive, ["buckets", "sessions"], ["files"], "archive");
  checkBucketMap(archive.buckets, "archive.buckets");
  checkSessionMap(archive.sessions, "archive.sessions");
  if (hasField(archive, "files")) {
    const files = requireObject(archive.files, "archive.files");
    for (const path of Object.keys(files)) {
      checkNonEmptyKey(path, "archive.files");
      checkArchiveFile(files[path], "archive.files entry");
    }
  }
}
function checkAgy(value) {
  const agy = requireObject(value, "agy");
  for (const sid of Object.keys(agy)) {
    checkNonEmptyKey(sid, "agy");
    const conversation = requireObject(agy[sid], "agy entry");
    checkKeys(conversation, AGY_REQUIRED, AGY_OPTIONAL, "agy entry");
    checkBucketMap(conversation.buckets, "agy entry.buckets");
    if (hasField(conversation, "session")) checkSessionEntry(conversation.session, "agy entry.session");
    if (hasField(conversation, "keys")) requireStringArray(conversation.keys, "agy entry.keys");
    if (hasField(conversation, "archived") && conversation.archived !== true) invalid("agy entry.archived");
  }
}
function checkHost(value) {
  const host = requireObject(value, "hosts entry");
  checkKeys(host, HOST_REQUIRED, [], "hosts entry");
  requireString(host.target, "hosts entry.target");
  checkBucketMap(host.buckets, "hosts entry.buckets");
  checkRecentMap(host.recent, "hosts entry.recent");
  checkSessionMap(host.sessions, "hosts entry.sessions");
  requireNullableNumber(host.lastPullAt, "hosts entry.lastPullAt");
  requireNullableNumber(host.lastAttemptAt, "hosts entry.lastAttemptAt");
  requireNullableString(host.lastError, "hosts entry.lastError");
  requireNullableString(host.node, "hosts entry.node");
  requireNullableNumber(host.generatedAt, "hosts entry.generatedAt");
}
function checkHosts(value) {
  const hosts = requireObject(value, "hosts");
  for (const name of Object.keys(hosts)) {
    checkNonEmptyKey(name, "hosts");
    checkHost(hosts[name]);
  }
}
function checkOpencode(value) {
  const opencode = requireObject(value, "opencode");
  checkKeys(opencode, OPENCODE_REQUIRED, OPENCODE_OPTIONAL, "opencode");
  requireNumber(opencode.watermark, "opencode.watermark");
  requireString(opencode.lastId, "opencode.lastId");
  if (hasField(opencode, "legacyWatermark")) requireNumber(opencode.legacyWatermark, "opencode.legacyWatermark");
  if (hasField(opencode, "legacyLastId")) requireString(opencode.legacyLastId, "opencode.legacyLastId");
  if (hasField(opencode, "seen")) requireStringArray(opencode.seen, "opencode.seen");
}
function checkPi(value) {
  const pi = requireObject(value, "pi");
  checkKeys(pi, ["seen"], [], "pi");
  requireStringArray(pi.seen, "pi.seen");
}
function checkMeta(value) {
  const meta = requireObject(value, "meta");
  checkKeys(meta, META_REQUIRED, [], "meta");
  requireNullableNumber(meta.lastScanAt, "meta.lastScanAt");
  requireNullableString(meta.scanError, "meta.scanError");
}
function validateV13(raw) {
  const state = requireObject(raw, "state");
  checkKeys(state, STATE_REQUIRED, STATE_OPTIONAL, "state");
  if (state.version !== 13) invalid("state.version");
  checkBucketMap(state.buckets, "buckets");
  checkSessionMap(state.sessions, "sessions");
  checkFilesMap(state.files, "files");
  checkRecentMap(state.recent, "recent");
  checkOpencode(state.opencode);
  checkPi(state.pi);
  checkHosts(state.hosts);
  checkMeta(state.meta);
  if (hasField(state, "archive")) checkArchive(state.archive);
  if (hasField(state, "agy")) checkAgy(state.agy);
}

// server/scan/remote-ledger.ts
var import_node_crypto = require("crypto");
var import_node_path = require("path");
var HEX64 = /^[0-9a-f]{64}$/;
var OP_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/;
var ID_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
var BATCH_PATTERN = /^[A-Za-z0-9_.-]{1,120}$/;
var DEFAULT_CACHE_DIR = "~/.cache/agent-usage-plugin";
var CONTROL = /[\u0000-\u001f\u007f]/;
function isPlainObject2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function validText(value, max = 200) {
  return typeof value === "string" && value.length > 0 && value.length <= max && !CONTROL.test(value);
}
function validHex(value) {
  return typeof value === "string" && HEX64.test(value);
}
function validOp(value) {
  return typeof value === "string" && OP_PATTERN.test(value);
}
function validId(value) {
  return typeof value === "string" && ID_PATTERN.test(value);
}
function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}
function normalizeCacheDir(raw) {
  if (raw === null || raw === void 0) return DEFAULT_CACHE_DIR;
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (!value) return DEFAULT_CACHE_DIR;
  if (CONTROL.test(value)) return null;
  if (value === "~" || value === "~/") return "~";
  if (value.startsWith("~/")) {
    const marker = "/__agent_usage_home__";
    const normalized2 = import_node_path.posix.normalize(`${marker}/${value.slice(2)}`);
    if (normalized2 !== marker && !normalized2.startsWith(`${marker}/`)) return null;
    return normalized2 === marker ? "~" : `~${normalized2.slice(marker.length)}`;
  }
  if (value.startsWith("~") || !value.startsWith("/")) return null;
  const normalized = import_node_path.posix.normalize(value);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : "/";
}
function normalizeRemoteIdentity(identity) {
  if (!isPlainObject2(identity)) return null;
  if (typeof identity.target !== "string") return null;
  const rawTarget = identity.target.trim();
  if (!rawTarget || rawTarget.startsWith("-") || /\s/.test(rawTarget) || CONTROL.test(rawTarget)) return null;
  const at = rawTarget.lastIndexOf("@");
  if (at === 0) return null;
  const target = at > 0 ? `${rawTarget.slice(0, at)}@${rawTarget.slice(at + 1).toLowerCase()}` : rawTarget.toLowerCase();
  const rawPort = identity.port ?? null;
  let port = 22;
  if (rawPort !== null) {
    if (typeof rawPort !== "number" || !Number.isSafeInteger(rawPort) || rawPort < 1 || rawPort > 65535) return null;
    port = rawPort;
  }
  const cacheDir = normalizeCacheDir(identity.cacheDir);
  if (!cacheDir) return null;
  return { target, port, cacheDir };
}
function identityIdOf(identity) {
  return (0, import_node_crypto.createHash)("sha256").update(JSON.stringify(["agent-usage-remote-v2", identity.target, identity.port, identity.cacheDir])).digest("hex");
}
function parseEntry(key, raw) {
  if (!isPlainObject2(raw)) return null;
  if (!validHex(key) || raw.identityId !== key) return null;
  if (!validText(raw.hostName)) return null;
  if (!validText(raw.target, 255) || /\s/.test(raw.target) || raw.target.startsWith("-")) return null;
  if (!Number.isSafeInteger(raw.port) || raw.port < 1 || raw.port > 65535) return null;
  if (raw.remoteTargetId !== null && !validHex(raw.remoteTargetId)) return null;
  if (raw.generation !== null && !validId(raw.generation)) return null;
  if (!validCount(raw.lastSeq) || !validCount(raw.lastBytes)) return null;
  if (raw.lastSha256 !== null && !validHex(raw.lastSha256)) return null;
  if (raw.lastOp !== null && !validOp(raw.lastOp)) return null;
  if (raw.state !== "idle" && raw.state !== "unknown") return null;
  const pendingRaw = raw.pending;
  let pending = null;
  if (pendingRaw !== null) {
    if (!isPlainObject2(pendingRaw)) return null;
    if (!validOp(pendingRaw.op) || !validCount(pendingRaw.baseSeq) || !validCount(pendingRaw.baseBytes)) return null;
    if (!Number.isSafeInteger(pendingRaw.startedAt) || pendingRaw.startedAt < 0) return null;
    if (pendingRaw.baseGeneration !== null && !validId(pendingRaw.baseGeneration)) return null;
    if (pendingRaw.baseSha256 !== null && !validHex(pendingRaw.baseSha256)) return null;
    pending = {
      op: pendingRaw.op,
      baseSeq: pendingRaw.baseSeq,
      baseGeneration: pendingRaw.baseGeneration,
      baseSha256: pendingRaw.baseSha256,
      baseBytes: pendingRaw.baseBytes,
      startedAt: pendingRaw.startedAt
    };
  }
  const lastSeq = raw.lastSeq;
  const lastBytes = raw.lastBytes;
  const bound = lastSeq > 0;
  if (raw.generation !== null !== bound) return null;
  if (raw.lastSha256 !== null !== bound) return null;
  if (bound ? lastBytes <= 0 || raw.remoteTargetId === null : lastBytes !== 0) return null;
  if (raw.state === "idle" ? pending !== null : pending === null) return null;
  if (pending) {
    if (pending.baseSeq !== lastSeq || pending.baseGeneration !== raw.generation || pending.baseSha256 !== raw.lastSha256 || pending.baseBytes !== lastBytes) {
      return null;
    }
    if (!bound && raw.lastOp !== null) return null;
  }
  return {
    identityId: key,
    hostName: raw.hostName,
    target: raw.target,
    port: raw.port,
    remoteTargetId: raw.remoteTargetId,
    generation: raw.generation,
    lastSeq,
    lastBytes,
    lastSha256: raw.lastSha256,
    lastOp: raw.lastOp,
    state: raw.state,
    pending
  };
}
function parseRemoteLedger(raw) {
  if (!isPlainObject2(raw) || raw.v !== 1 || !isPlainObject2(raw.entries)) return null;
  const entries = {};
  for (const [key, value] of Object.entries(raw.entries)) {
    const entry = parseEntry(key, value);
    if (!entry) return null;
    entries[key] = entry;
  }
  return { v: 1, entries };
}
function parseRemoteVerify(verify) {
  if (!isPlainObject2(verify)) return null;
  const raw = verify;
  if (!validHex(raw.targetId) || !validHex(raw.remoteTargetId) || raw.targetId !== raw.remoteTargetId) return null;
  if (typeof raw.verified !== "boolean" || typeof raw.hasState !== "boolean" || typeof raw.fresh !== "boolean" || typeof raw.pending !== "boolean") {
    return null;
  }
  if (raw.errorCode !== null && typeof raw.errorCode !== "string") return null;
  if (raw.generation !== null && !validId(raw.generation)) return null;
  if (!validCount(raw.seq) || !validCount(raw.stateBytes)) return null;
  if (raw.lastOp !== null && !validOp(raw.lastOp)) return null;
  if (raw.stateSha256 !== null && !validHex(raw.stateSha256)) return null;
  if (raw.hasState) {
    if (raw.fresh || raw.verified !== true) return null;
    if (raw.generation === null || raw.seq < 1 || raw.stateBytes < 1 || raw.stateSha256 === null) return null;
  } else {
    if (!raw.fresh) return null;
    if (raw.generation !== null || raw.seq !== 0 || raw.stateBytes !== 0 || raw.stateSha256 !== null || raw.lastOp !== null) {
      return null;
    }
  }
  return {
    targetId: raw.targetId,
    remoteTargetId: raw.remoteTargetId,
    verified: raw.verified,
    hasState: raw.hasState,
    fresh: raw.fresh,
    generation: raw.generation,
    seq: raw.seq,
    lastOp: raw.lastOp,
    stateBytes: raw.stateBytes,
    stateSha256: raw.stateSha256,
    pending: raw.pending,
    errorCode: raw.errorCode
  };
}
function parseRemoteCommit(raw) {
  if (!isPlainObject2(raw)) return null;
  if (!validId(raw.generation)) return null;
  if (!Number.isSafeInteger(raw.seq) || raw.seq < 1) return null;
  if (typeof raw.batchId !== "string" || !BATCH_PATTERN.test(raw.batchId)) return null;
  if (raw.op !== null && !validOp(raw.op)) return null;
  if (!Number.isSafeInteger(raw.stateBytes) || raw.stateBytes < 1) return null;
  if (!validHex(raw.stateSha256) || !validHex(raw.targetId)) return null;
  return {
    generation: raw.generation,
    seq: raw.seq,
    batchId: raw.batchId,
    op: raw.op,
    stateBytes: raw.stateBytes,
    stateSha256: raw.stateSha256,
    targetId: raw.targetId
  };
}
function applyRemoteOutcome(entry, outcome, live) {
  const pending = entry.pending;
  if (!pending || entry.state !== "unknown") return { outcome: "unknown", entry, clearLive: false };
  if (!isPlainObject2(outcome)) return { outcome: "unknown", entry, clearLive: true };
  const raw = outcome;
  if (typeof raw.op !== "string" || raw.op !== pending.op) return { outcome: "unknown", entry, clearLive: false };
  if (raw.ok !== true || raw.commit === null || raw.commit === void 0) return { outcome: "unknown", entry, clearLive: true };
  const commit = parseRemoteCommit(raw.commit);
  if (!commit || commit.op !== pending.op) return { outcome: "unknown", entry, clearLive: true };
  if (entry.generation !== null && commit.generation !== entry.generation) return { outcome: "unknown", entry, clearLive: true };
  if (entry.remoteTargetId !== null && commit.targetId !== entry.remoteTargetId) {
    return { outcome: "unknown", entry, clearLive: true };
  }
  if (commit.seq < pending.baseSeq) return { outcome: "unknown", entry, clearLive: true };
  if (commit.seq === pending.baseSeq) {
    if (commit.generation !== pending.baseGeneration || commit.stateSha256 !== pending.baseSha256 || commit.stateBytes !== pending.baseBytes) {
      return { outcome: "unknown", entry, clearLive: true };
    }
    if (!live) return { outcome: "unknown", entry, clearLive: true };
    return {
      outcome: "no-new",
      entry: { ...entry, remoteTargetId: entry.remoteTargetId ?? commit.targetId, pending: null, state: "idle" },
      clearLive: true
    };
  }
  if (!live) return { outcome: "unknown", entry, clearLive: true };
  return {
    outcome: "has-new",
    entry: {
      ...entry,
      remoteTargetId: entry.remoteTargetId ?? commit.targetId,
      generation: commit.generation,
      lastSeq: commit.seq,
      lastBytes: commit.stateBytes,
      lastSha256: commit.stateSha256,
      lastOp: commit.op,
      pending: null,
      state: "idle"
    },
    clearLive: true
  };
}
function applyRemoteVerify(entry, verify) {
  const pending = entry.pending;
  if (!pending || entry.state !== "unknown") return { outcome: "unknown", entry, clearLive: false };
  if (verify.pending || verify.errorCode !== null) return { outcome: "unknown", entry, clearLive: false };
  if (entry.remoteTargetId !== null && verify.remoteTargetId !== entry.remoteTargetId) {
    return { outcome: "unknown", entry, clearLive: false };
  }
  if (verify.seq < pending.baseSeq) return { outcome: "unknown", entry, clearLive: false };
  const baseEmpty = pending.baseSeq === 0 && pending.baseGeneration === null && pending.baseSha256 === null && pending.baseBytes === 0;
  if (!verify.hasState) {
    if (!verify.fresh || !baseEmpty) return { outcome: "unknown", entry, clearLive: false };
    return {
      outcome: "no-new",
      entry: {
        ...entry,
        remoteTargetId: entry.remoteTargetId ?? verify.remoteTargetId,
        generation: null,
        lastSeq: 0,
        lastBytes: 0,
        lastSha256: null,
        lastOp: null,
        pending: null,
        state: "idle"
      },
      clearLive: true
    };
  }
  if (verify.fresh) return { outcome: "unknown", entry, clearLive: false };
  if (verify.seq === pending.baseSeq) {
    if (verify.generation === null || verify.generation !== pending.baseGeneration || verify.stateSha256 !== pending.baseSha256 || verify.stateBytes !== pending.baseBytes || verify.lastOp !== entry.lastOp) {
      return { outcome: "unknown", entry, clearLive: false };
    }
    return {
      outcome: "no-new",
      entry: {
        ...entry,
        remoteTargetId: entry.remoteTargetId ?? verify.remoteTargetId,
        lastSeq: verify.seq,
        lastBytes: verify.stateBytes,
        lastSha256: verify.stateSha256,
        lastOp: verify.lastOp,
        pending: null,
        state: "idle"
      },
      clearLive: true
    };
  }
  if (entry.generation !== null && verify.generation !== entry.generation) {
    return { outcome: "unknown", entry, clearLive: false };
  }
  if (pending.baseGeneration !== null && verify.generation !== pending.baseGeneration) {
    return { outcome: "unknown", entry, clearLive: false };
  }
  return {
    outcome: "has-new",
    entry: {
      ...entry,
      remoteTargetId: entry.remoteTargetId ?? verify.remoteTargetId,
      generation: verify.generation,
      lastSeq: verify.seq,
      lastBytes: verify.stateBytes,
      lastSha256: verify.stateSha256,
      lastOp: verify.lastOp,
      pending: null,
      state: "idle"
    },
    clearLive: true
  };
}
function hasUnresolvedRemoteFor(entries, identityId, identity) {
  for (const [key, entry] of Object.entries(entries)) {
    if (key === identityId) continue;
    if (entry.state !== "unknown" || entry.pending === null) continue;
    if (entry.target === identity.target && entry.port === identity.port) return true;
  }
  return false;
}
function findRemoteEntryByTarget(entries, identity, remoteTargetId) {
  const matches = Object.values(entries).filter(
    (entry) => entry.state === "unknown" && entry.pending !== null && entry.target === identity.target && entry.port === identity.port && entry.remoteTargetId === remoteTargetId
  );
  return matches.length === 1 ? matches[0] : null;
}
var liveOps = /* @__PURE__ */ new WeakMap();
function liveKey(identityId, op) {
  return `${identityId}:${op}`;
}
function markRemoteOpLive(rt, identityId, op) {
  let set = liveOps.get(rt);
  if (!set) {
    set = /* @__PURE__ */ new Set();
    liveOps.set(rt, set);
  }
  set.add(liveKey(identityId, op));
}
function isRemoteOpLive(rt, identityId, op) {
  var _a;
  return ((_a = liveOps.get(rt)) == null ? void 0 : _a.has(liveKey(identityId, op))) === true;
}
function clearRemoteOpLive(rt, identityId, op) {
  var _a;
  (_a = liveOps.get(rt)) == null ? void 0 : _a.delete(liveKey(identityId, op));
}

// server/scan/storage.ts
var LOCK_FILE = ".agent-usage.lock";
var MANIFEST_FILE = ".agent-usage-manifest.json";
var PENDING_FILE = ".agent-usage-pending.json";
var REMOTE_FILE = ".agent-usage-remote.json";
var BACKUP_DIR = ".agent-usage-backups";
var FILES = { prefs: "prefs.json", hosts: "hosts.json", agents: "agents.json", state: "state.json" };
var REPLACE_ORDER = ["prefs", "hosts", "agents", "state"];
var LOCAL_FILES = ["prefs", "hosts", "agents", "state"];
var REMOTE_FILES = ["state"];
var ERROR_TEXT = {
  path: "Storage path is not an unambiguous directory",
  symlink: "Storage path or file is a symbolic link",
  permission: "Storage path permissions are not private",
  locked: "Storage directory is locked by another writer",
  fresh: "Existing storage history prevents opening as a fresh install",
  version: "State version is not supported",
  corrupt: "State file is corrupt or unreadable",
  schema: "State structure is invalid",
  read: "Storage read failed",
  write: "Storage write failed",
  batch: "Config and state do not form one committed batch",
  pending: "Storage has an unfinished commit that needs controlled recovery",
  recovery: "Storage recovery was rejected",
  fence: "External write isolation is not established",
  remote: "Remote write state is unknown",
  unavailable: "Storage is unavailable"
};
var StorageError = class extends Error {
  constructor(code, detail) {
    super(detail ? `${ERROR_TEXT[code]} (${detail})` : ERROR_TEXT[code]);
    this.name = "StorageError";
    this.code = code;
  }
};
var sha256 = (data) => (0, import_node_crypto2.createHash)("sha256").update(data).digest("hex");
var randomId = () => (0, import_node_crypto2.randomBytes)(12).toString("hex");
var nowMs = () => Date.now();
function stampOf(data) {
  if (data === null) return { exists: false, bytes: 0, sha256: "" };
  return { exists: true, bytes: data.length, sha256: sha256(data) };
}
function sameStamp(a, b) {
  return a.exists === b.exists && a.bytes === b.bytes && a.sha256 === b.sha256;
}
var FENCE_BRAND = /* @__PURE__ */ Symbol("agent-usage.write-fence");
function acquireWriteFence(targetDir, guardPath) {
  if (!(0, import_node_path2.isAbsolute)(targetDir) || !(0, import_node_path2.isAbsolute)(guardPath)) throw new StorageError("path");
  const target = canonicalTargetSync(targetDir);
  const targetStat = lstatOrNull(target);
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) throw new StorageError("fence");
  const guardEntry = lstatOrNull(guardPath);
  if (!guardEntry || guardEntry.isSymbolicLink() || !guardEntry.isFile()) throw new StorageError("fence");
  const guardReal = canonicalExistingSync(guardPath);
  if (!guardReal) throw new StorageError("fence");
  if (guardReal === target || guardReal.startsWith(target.endsWith("/") ? target : `${target}/`)) {
    throw new StorageError("fence");
  }
  const uid = currentEuid();
  if (uid === null) throw new StorageError("fence");
  const dirIsWritableByUs = (dir, guardOwner) => {
    if (dir.uid === uid) return (dir.mode & 128) !== 0;
    const groups = typeof process.getgroups === "function" ? process.getgroups() : [];
    const gid = typeof process.getgid === "function" ? process.getgid() : -1;
    const groupWritable = (dir.mode & 16) !== 0 && (dir.gid === gid || groups.includes(dir.gid));
    const stickyProtects = (dir.mode & 512) !== 0 && dir.uid !== uid && guardOwner !== uid;
    if (groupWritable) return !stickyProtects;
    if ((dir.mode & 2) !== 0) return !stickyProtects;
    return false;
  };
  const guardDirectoryIsSafe = (owner) => {
    let cursor = (0, import_node_path2.dirname)(guardReal);
    while (true) {
      const stat3 = lstatOrNull(cursor);
      if (!stat3 || stat3.isSymbolicLink() || !stat3.isDirectory()) return false;
      if (dirIsWritableByUs(stat3, owner)) return false;
      const parent = (0, import_node_path2.dirname)(cursor);
      if (parent === cursor) return true;
      cursor = parent;
    }
  };
  const readGuard = () => {
    try {
      const stat3 = import_node_fs.default.lstatSync(guardReal);
      if (!stat3.isFile() || stat3.isSymbolicLink()) return null;
      if ((stat3.mode & 18) !== 0) return null;
      if (stat3.uid === uid) return null;
      if (!guardDirectoryIsSafe(stat3.uid)) return null;
      const fd = import_node_fs.default.openSync(guardReal, import_node_fs.default.constants.O_RDONLY | (import_node_fs.default.constants.O_NOFOLLOW ?? 0));
      try {
        const current = import_node_fs.default.fstatSync(fd);
        if (!current.isFile() || current.dev !== stat3.dev || current.ino !== stat3.ino) return null;
        if (current.uid !== stat3.uid || current.mode !== stat3.mode) return null;
        const parsed = JSON.parse(import_node_fs.default.readFileSync(fd, "utf8"));
        if (!parsed || parsed.v !== 1 || typeof parsed.target !== "string" || typeof parsed.token !== "string" || parsed.token.length < 16) {
          return null;
        }
        return {
          data: { v: 1, target: parsed.target, token: parsed.token, acquiredAt: Number(parsed.acquiredAt) || 0 },
          stat: current
        };
      } finally {
        import_node_fs.default.closeSync(fd);
      }
    } catch {
      return null;
    }
  };
  const initial = readGuard();
  if (!initial || initial.data.target !== target) throw new StorageError("fence");
  const tokenBytes = Buffer.from(initial.data.token, "utf8");
  const inode = { dev: initial.stat.dev, ino: initial.stat.ino };
  const targetInode = { dev: targetStat.dev, ino: targetStat.ino };
  let failed = false;
  const fence = {
    brand: FENCE_BRAND,
    check() {
      if (failed) return false;
      try {
        if (canonicalTargetSync(targetDir) !== target) {
          failed = true;
          return false;
        }
        const currentTarget = lstatOrNull(target);
        if (!currentTarget || currentTarget.isSymbolicLink() || !currentTarget.isDirectory() || currentTarget.dev !== targetInode.dev || currentTarget.ino !== targetInode.ino) {
          failed = true;
          return false;
        }
        const current = readGuard();
        if (!current || current.data.target !== target) {
          failed = true;
          return false;
        }
        if (current.stat.dev !== inode.dev || current.stat.ino !== inode.ino) {
          failed = true;
          return false;
        }
        const token = Buffer.from(current.data.token, "utf8");
        if (token.length !== tokenBytes.length || !(0, import_node_crypto2.timingSafeEqual)(token, tokenBytes)) {
          failed = true;
          return false;
        }
        return true;
      } catch {
        failed = true;
        return false;
      }
    }
  };
  return fence;
}
function assertFence(fence) {
  if (!fence) return false;
  if (fence.brand !== FENCE_BRAND) throw new StorageError("fence");
  return fence.check();
}
function canonicalExistingSync(path) {
  try {
    return import_node_fs.default.realpathSync(path);
  } catch {
    return null;
  }
}
function canonicalTargetSync(dir) {
  const absolute = (0, import_node_path2.resolve)(dir);
  const existing = canonicalExistingSync(absolute);
  if (existing) {
    const stat3 = import_node_fs.default.lstatSync(absolute);
    if (stat3.isSymbolicLink()) throw new StorageError("symlink");
    if (!stat3.isDirectory()) throw new StorageError("path");
    return existing;
  }
  const missing = [];
  let cursor = absolute;
  while (true) {
    const stat3 = import_node_fs.default.lstatSync(cursor, { throwIfNoEntry: false });
    if (stat3) {
      if (stat3.isSymbolicLink()) {
        const real = canonicalExistingSync(cursor);
        if (!real) throw new StorageError("path");
        return (0, import_node_path2.join)(real, ...missing.reverse());
      }
      if (!stat3.isDirectory()) throw new StorageError("path");
      return (0, import_node_path2.join)(canonicalExistingSync(cursor) ?? cursor, ...missing.reverse());
    }
    const parent = (0, import_node_path2.dirname)(cursor);
    if (parent === cursor) throw new StorageError("path");
    missing.push(cursor.slice(parent.length + (parent.endsWith("/") ? 0 : 1)));
    cursor = parent;
  }
}
function targetIdOf(dir, kind) {
  return sha256(JSON.stringify(["agent-usage-store", kind, dir]));
}
function lstatOrNull(path) {
  return import_node_fs.default.lstatSync(path, { throwIfNoEntry: false }) ?? null;
}
function readRegularSync(path) {
  const stat3 = lstatOrNull(path);
  if (!stat3) return null;
  if (stat3.isSymbolicLink()) throw new StorageError("symlink");
  if (!stat3.isFile()) throw new StorageError("corrupt");
  const fd = import_node_fs.default.openSync(path, import_node_fs.default.constants.O_RDONLY | (import_node_fs.default.constants.O_NOFOLLOW ?? 0));
  try {
    const current = import_node_fs.default.fstatSync(fd);
    if (!current.isFile()) throw new StorageError("corrupt");
    return import_node_fs.default.readFileSync(fd);
  } finally {
    import_node_fs.default.closeSync(fd);
  }
}
function currentEuid() {
  return typeof process.geteuid === "function" ? process.geteuid() : null;
}
function writeNewFileSync(path, data, mode = 384) {
  const flags = import_node_fs.default.constants.O_WRONLY | import_node_fs.default.constants.O_CREAT | import_node_fs.default.constants.O_EXCL | (import_node_fs.default.constants.O_NOFOLLOW ?? 0);
  const fd = import_node_fs.default.openSync(path, flags, mode);
  try {
    import_node_fs.default.writeFileSync(fd, data);
    import_node_fs.default.fsyncSync(fd);
    import_node_fs.default.fchmodSync(fd, mode);
    return import_node_fs.default.fstatSync(fd);
  } finally {
    import_node_fs.default.closeSync(fd);
  }
}
function fsyncDirSync(dir) {
  try {
    const fd = import_node_fs.default.openSync(dir, "r");
    try {
      import_node_fs.default.fsyncSync(fd);
    } finally {
      import_node_fs.default.closeSync(fd);
    }
  } catch {
  }
}
function atomicWriteSync(path, data) {
  const dir = (0, import_node_path2.dirname)(path);
  const temp = (0, import_node_path2.join)(dir, `.${path.slice(dir.length + 1)}.${process.pid}.${randomId()}.tmp`);
  try {
    writeNewFileSync(temp, data, 384);
    import_node_fs.default.renameSync(temp, path);
    fsyncDirSync(dir);
  } catch (error) {
    try {
      import_node_fs.default.unlinkSync(temp);
    } catch {
    }
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
}
function sameToken(a, b) {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && (0, import_node_crypto2.timingSafeEqual)(left, right);
}
function acquireLockSync(dir) {
  const dirStat = assertRealPrivateDir(dir, false, false);
  const path = (0, import_node_path2.join)(dir, LOCK_FILE);
  const token = randomId();
  const payload = JSON.stringify({
    v: 1,
    pid: process.pid,
    token,
    startedAt: nowMs(),
    dirDev: dirStat.dev,
    dirIno: dirStat.ino
  });
  let fileStat;
  try {
    fileStat = writeNewFileSync(path, payload, 384);
  } catch (error) {
    const code = error.code;
    if (code === "EEXIST") throw new StorageError("locked");
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
  return {
    token,
    path,
    dir,
    dirDev: dirStat.dev,
    dirIno: dirStat.ino,
    fileDev: fileStat.dev,
    fileIno: fileStat.ino
  };
}
function verifyLockSync(lock) {
  try {
    const dirStat = lstatOrNull(lock.dir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return false;
    if (dirStat.dev !== lock.dirDev || dirStat.ino !== lock.dirIno) return false;
    const fileStat = lstatOrNull(lock.path);
    if (!fileStat || fileStat.isSymbolicLink() || !fileStat.isFile()) return false;
    if (fileStat.dev !== lock.fileDev || fileStat.ino !== lock.fileIno) return false;
    if ((fileStat.mode & 63) !== 0 || fileStat.nlink !== 1) return false;
    const raw = readRegularSync(lock.path);
    if (!raw) return false;
    const parsed = JSON.parse(raw.toString("utf8"));
    if (!parsed || parsed.v !== 1 || typeof parsed.token !== "string") return false;
    return sameToken(parsed.token, lock.token);
  } catch {
    return false;
  }
}
function releaseLockSync(lock) {
  if (!lock) return;
  if (!verifyLockSync(lock)) return;
  try {
    import_node_fs.default.unlinkSync(lock.path);
    fsyncDirSync(lock.dir);
  } catch {
  }
}
function assertRealPrivateDir(dir, fixMode, requirePrivate = true) {
  const stat3 = lstatOrNull(dir);
  if (!stat3) throw new StorageError("path");
  if (stat3.isSymbolicLink()) throw new StorageError("symlink");
  if (!stat3.isDirectory()) throw new StorageError("path");
  const uid = currentEuid();
  if (uid !== null && stat3.uid !== uid) throw new StorageError("permission");
  const flags = import_node_fs.default.constants.O_RDONLY | (import_node_fs.default.constants.O_NOFOLLOW ?? 0);
  const fd = import_node_fs.default.openSync(dir, flags);
  try {
    const current = import_node_fs.default.fstatSync(fd);
    if (!current.isDirectory() || current.dev !== stat3.dev || current.ino !== stat3.ino) throw new StorageError("path");
    if ((current.mode & 63) !== 0) {
      if (fixMode) import_node_fs.default.fchmodSync(fd, 448);
      else if (requirePrivate) throw new StorageError("permission");
    }
    return current;
  } finally {
    import_node_fs.default.closeSync(fd);
  }
}
function ensurePrivateDirSync(dir) {
  if (!lstatOrNull(dir)) {
    const missing = [];
    let cursor = dir;
    while (!lstatOrNull(cursor)) {
      missing.push(cursor);
      const parent = (0, import_node_path2.dirname)(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
    for (const candidate of missing.reverse()) {
      try {
        import_node_fs.default.mkdirSync(candidate, { mode: 448 });
        assertRealPrivateDir(candidate, true);
      } catch (error) {
        if (error.code === "EEXIST") continue;
        throw error instanceof StorageError ? error : new StorageError("write");
      }
    }
    return;
  }
  assertRealPrivateDir(dir, true);
}
function hasFreshBlockingHistory(dir) {
  const entries = import_node_fs.default.readdirSync(dir);
  for (const entry of entries) {
    if (entry === LOCK_FILE) continue;
    return true;
  }
  return false;
}
function parseStateBytes(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("corrupt");
  }
  try {
    validateV13(parsed);
  } catch {
    if (parsed && typeof parsed === "object" && parsed.version !== 13) {
      throw new StorageError("version");
    }
    throw new StorageError("schema");
  }
  return parsed;
}
function readManifest(dir) {
  const raw = readRegularSync((0, import_node_path2.join)(dir, MANIFEST_FILE));
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("batch");
  }
  if (!parsed || typeof parsed !== "object") throw new StorageError("batch");
  const manifest = parsed;
  if (manifest.v !== 1 || typeof manifest.generation !== "string" || typeof manifest.seq !== "number" || manifest.parentSeq !== null && typeof manifest.parentSeq !== "number" || typeof manifest.batchId !== "string" || manifest.op !== null && typeof manifest.op !== "string" || manifest.origin !== "fresh" && manifest.origin !== "adopted" || manifest.phase !== "committed" || !manifest.files || typeof manifest.files !== "object") {
    throw new StorageError("batch");
  }
  return manifest;
}
function readPending(dir) {
  const raw = readRegularSync((0, import_node_path2.join)(dir, PENDING_FILE));
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("pending");
  }
  const pending = parsed;
  if (!pending || pending.v !== 1 || typeof pending.generation !== "string" || typeof pending.batchId !== "string" || typeof pending.seq !== "number" || typeof pending.parentSeq !== "number" || pending.phase !== "prepared" || !Array.isArray(pending.files) || !pending.manifestAfter) {
    throw new StorageError("pending");
  }
  return pending;
}
function verifyPendingShape(pending, kind) {
  const allowed = kind === "local" ? LOCAL_FILES : REMOTE_FILES;
  for (const item of pending.files) {
    if (!allowed.includes(item.name)) throw new StorageError("pending");
    if (!item.temp || item.temp.includes("/") || item.temp.includes("\\")) throw new StorageError("pending");
    if (item.prev !== null && (typeof item.prev !== "string" || item.prev.includes("/") || item.prev.includes("\\"))) {
      throw new StorageError("pending");
    }
  }
  if (!pending.manifestAfter.files || pending.manifestAfter.seq !== pending.seq) throw new StorageError("pending");
}
function pendingTempPath(dir, name) {
  return (0, import_node_path2.join)(dir, name);
}
function cleanupPendingFiles(dir, pending) {
  for (const item of pending.files) {
    for (const name of [item.temp, item.prev].filter((value) => Boolean(value))) {
      try {
        import_node_fs.default.unlinkSync(pendingTempPath(dir, name));
      } catch {
      }
    }
  }
}
async function ensureBackup(dir, stateBytes, batchId, kind) {
  if (stateBytes.length === 0) return;
  const stateSha = sha256(stateBytes);
  const backupRoot = (0, import_node_path2.join)(dir, BACKUP_DIR);
  if (!lstatOrNull(backupRoot)) import_node_fs.default.mkdirSync(backupRoot, { recursive: true, mode: 448 });
  import_node_fs.default.chmodSync(backupRoot, 448);
  const existing = import_node_fs.default.readdirSync(backupRoot);
  for (const entry of existing) {
    try {
      const manifestRaw = readRegularSync((0, import_node_path2.join)(backupRoot, entry, "manifest.json"));
      if (!manifestRaw) continue;
      const manifest = JSON.parse(manifestRaw.toString("utf8"));
      if (manifest.stateSha256 === stateSha && manifest.stateBytes === stateBytes.length) return;
    } catch {
    }
  }
  const name = `${nowMs()}-${randomId()}`;
  const target = (0, import_node_path2.join)(backupRoot, name);
  import_node_fs.default.mkdirSync(target, { mode: 448 });
  import_node_fs.default.chmodSync(target, 448);
  try {
    const statePath = (0, import_node_path2.join)(target, "state.json");
    writeNewFileSync(statePath, stateBytes, 384);
    const verifyCopy = readRegularSync(statePath);
    if (!verifyCopy || !verifyCopy.equals(stateBytes)) throw new StorageError("write");
    const verifyDir = (0, import_node_path2.join)(target, ".verify");
    import_node_fs.default.mkdirSync(verifyDir, { mode: 448 });
    try {
      writeNewFileSync((0, import_node_path2.join)(verifyDir, "state.json"), verifyCopy, 384);
      const reopened = parseStateBytes(readRegularSync((0, import_node_path2.join)(verifyDir, "state.json")));
      const original = parseStateBytes(stateBytes);
      if (JSON.stringify(reopened) !== JSON.stringify(original)) throw new StorageError("recovery");
    } finally {
      import_node_fs.default.rmSync(verifyDir, { recursive: true, force: true });
    }
    const manifest = {
      v: 1,
      kind,
      batchId,
      stateVersion: 13,
      createdAt: nowMs(),
      stateBytes: verifyCopy.length,
      stateSha256: stateSha
    };
    writeNewFileSync((0, import_node_path2.join)(target, "manifest.json"), JSON.stringify(manifest, null, 2), 384);
    fsyncDirSync(target);
    fsyncDirSync(backupRoot);
  } catch (error) {
    import_node_fs.default.rmSync(target, { recursive: true, force: true });
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
}
function listStoreFiles(kind) {
  return kind === "local" ? LOCAL_FILES : REMOTE_FILES;
}
function readAllFiles(dir, kind) {
  const out = {};
  for (const name of listStoreFiles(kind)) {
    out[name] = readRegularSync((0, import_node_path2.join)(dir, FILES[name]));
  }
  return out;
}
function stampsOfFiles(files) {
  const out = {};
  for (const [name, buffer] of Object.entries(files)) {
    out[name] = stampOf(buffer ?? null);
  }
  return out;
}
function manifestMatchesFiles(manifest, dir, kind) {
  const files = readAllFiles(dir, kind);
  const stamps = stampsOfFiles(files);
  for (const name of listStoreFiles(kind)) {
    const expected = manifest.files[name];
    if (!expected) return { ok: false, files };
    if (!sameStamp(expected, stamps[name])) return { ok: false, files };
  }
  return { ok: true, files };
}
function inspectSync(dir, kind) {
  var _a;
  const targetId = targetIdOf(dir, kind);
  const base = {
    targetId,
    kind,
    dirExists: false,
    fresh: false,
    hasState: false,
    version: null,
    stateBytes: 0,
    stateSha256: null,
    verified: false,
    generation: null,
    seq: 0,
    lastOp: null,
    origin: null,
    pending: false,
    pendingBatchId: null,
    errorCode: null
  };
  const stat3 = lstatOrNull(dir);
  if (!stat3) {
    return { ...base, fresh: true };
  }
  if (stat3.isSymbolicLink()) return { ...base, errorCode: "symlink" };
  if (!stat3.isDirectory()) return { ...base, errorCode: "path" };
  base.dirExists = true;
  try {
    const pending = readPending(dir);
    const manifest = readManifest(dir);
    const stateRaw = readRegularSync((0, import_node_path2.join)(dir, FILES.state));
    if (pending) {
      base.pending = true;
      base.pendingBatchId = pending.batchId;
    }
    if (manifest) {
      base.generation = manifest.generation;
      base.seq = manifest.seq;
      base.lastOp = manifest.op;
      base.origin = manifest.origin;
    }
    if (!stateRaw) {
      if (!manifest && !pending && !hasFreshBlockingHistory(dir)) return { ...base, fresh: true };
      return { ...base, errorCode: "fresh" };
    }
    base.hasState = true;
    base.stateBytes = stateRaw.length;
    base.stateSha256 = sha256(stateRaw);
    let parsedVersion = null;
    try {
      parsedVersion = (_a = JSON.parse(stateRaw.toString("utf8"))) == null ? void 0 : _a.version;
    } catch {
      parsedVersion = null;
    }
    base.version = typeof parsedVersion === "number" ? parsedVersion : null;
    parseStateBytes(stateRaw);
    if (manifest) {
      const expected = manifest.files.state;
      if (!expected || !sameStamp(expected, stampOf(stateRaw))) return { ...base, verified: false, errorCode: "batch" };
      const match = manifestMatchesFiles(manifest, dir, kind);
      if (!match.ok) return { ...base, verified: false, errorCode: "batch" };
      if (pending) return { ...base, verified: false, errorCode: "pending" };
      base.verified = true;
      return base;
    }
    if (pending) return { ...base, verified: false, errorCode: "pending" };
    base.verified = true;
    return base;
  } catch (error) {
    const code = error instanceof StorageError ? error.code : "read";
    return { ...base, errorCode: code };
  }
}
function inspectStore(dir, kind = "local") {
  if (!(0, import_node_path2.isAbsolute)(dir)) {
    return {
      targetId: "",
      kind,
      dirExists: false,
      fresh: false,
      hasState: false,
      version: null,
      stateBytes: 0,
      stateSha256: null,
      verified: false,
      generation: null,
      seq: 0,
      lastOp: null,
      origin: null,
      pending: false,
      pendingBatchId: null,
      errorCode: "path"
    };
  }
  let canonical;
  try {
    canonical = canonicalTargetSync(dir);
  } catch (error) {
    const code = error instanceof StorageError ? error.code : "path";
    return {
      targetId: "",
      kind,
      dirExists: false,
      fresh: false,
      hasState: false,
      version: null,
      stateBytes: 0,
      stateSha256: null,
      verified: false,
      generation: null,
      seq: 0,
      lastOp: null,
      origin: null,
      pending: false,
      pendingBatchId: null,
      errorCode: code
    };
  }
  return inspectSync(canonical, kind);
}
function remoteIdentityId(identity) {
  const normalized = normalizeRemoteIdentity(identity);
  if (!normalized) throw new StorageError("path");
  return identityIdOf(normalized);
}
function metaOf(rt) {
  const stateRaw = rt.files.state ?? null;
  return {
    targetId: rt.targetId,
    dir: rt.dir,
    kind: rt.kind,
    generation: rt.generation,
    seq: rt.seq,
    batchId: rt.batchId,
    op: rt.op,
    origin: rt.origin,
    stateBytes: stateRaw ? stateRaw.length : 0,
    stateSha256: stateRaw ? sha256(stateRaw) : null,
    fresh: rt.fresh,
    pending: false,
    fenceRequired: rt.fenceRequired
  };
}
function pendingStamps(dir, pending) {
  let allAfter = true;
  let allBefore = true;
  const current = [];
  for (const item of pending.files) {
    const stamp = stampOf(readRegularSync((0, import_node_path2.join)(dir, FILES[item.name])));
    current.push(stamp);
    if (!sameStamp(stamp, item.after)) allAfter = false;
    if (!sameStamp(stamp, item.before)) allBefore = false;
  }
  return { current, allAfter, allBefore };
}
function resolvePendingSync(dir, kind, manifest) {
  const pending = readPending(dir);
  if (!pending) return { action: "blocked", pending: null, manifest };
  verifyPendingShape(pending, kind);
  const classification = pendingStamps(dir, pending);
  const manifestIsParent = manifest === null ? pending.parentSeq === 0 : manifest.generation === pending.generation && manifest.seq === pending.parentSeq && manifest.batchId === pending.parentBatchId;
  const manifestIsAfter = manifest !== null && manifest.generation === pending.generation && manifest.seq === pending.seq && manifest.batchId === pending.batchId;
  if (manifestIsAfter && classification.allAfter) return { action: "confirm-clean", pending, manifest };
  if (manifestIsAfter) return { action: "blocked", pending, manifest, error: new StorageError("batch") };
  if (manifestIsParent && classification.allBefore) return { action: "clear-before", pending, manifest };
  if (manifestIsParent && classification.allAfter) {
    return { action: "complete-only", pending, manifest, error: new StorageError("pending") };
  }
  return { action: "blocked", pending, manifest, error: new StorageError("batch") };
}
function clearPendingSync(dir, pending) {
  cleanupPendingFiles(dir, pending);
  try {
    import_node_fs.default.unlinkSync((0, import_node_path2.join)(dir, PENDING_FILE));
  } catch {
  }
  fsyncDirSync(dir);
}
function publishManifestSync(dir, manifest) {
  atomicWriteSync((0, import_node_path2.join)(dir, MANIFEST_FILE), JSON.stringify(manifest, null, 2));
}
function fenceAllows(rt) {
  return rt.fence ? assertFence(rt.fence) : rt.adoptWithoutFence;
}
function loadRuntimeState(dir, kind, fence, readOnlyRequested, adoptWithoutFence = false) {
  const targetId = targetIdOf(dir, kind);
  const rt = {
    dir,
    kind,
    targetId,
    lock: null,
    mode: "unavailable",
    fresh: false,
    generation: null,
    seq: 0,
    batchId: null,
    op: null,
    origin: null,
    manifest: null,
    files: {},
    stamps: {},
    state: null,
    error: null,
    fence: fence ?? null,
    fenceRequired: false,
    adoptWithoutFence,
    frozen: false,
    committed: 0,
    queue: Promise.resolve()
  };
  const stat3 = lstatOrNull(dir);
  let dirExists = Boolean(stat3);
  if (stat3) {
    if (stat3.isSymbolicLink()) {
      rt.error = new StorageError("symlink");
      return rt;
    }
    if (!stat3.isDirectory()) {
      rt.error = new StorageError("path");
      return rt;
    }
  }
  if (!dirExists) {
    rt.fresh = true;
    if (readOnlyRequested) {
      rt.mode = "read-only";
      rt.state = emptyState();
      return rt;
    }
    try {
      ensurePrivateDirSync(dir);
      rt.lock = acquireLockSync(dir);
    } catch (error) {
      rt.error = error instanceof StorageError ? error : new StorageError("write");
      return rt;
    }
    dirExists = true;
  }
  if (dirExists && !rt.lock && !readOnlyRequested) {
    const empty = import_node_fs.default.readdirSync(dir).length === 0;
    if (!empty) {
      try {
        ensurePrivateDirSync(dir);
        rt.lock = acquireLockSync(dir);
      } catch (error) {
        if (error instanceof StorageError && error.code === "locked") {
          rt.mode = "read-only";
        } else {
          rt.error = error instanceof StorageError ? error : new StorageError("write");
          return rt;
        }
      }
    } else {
      try {
        ensurePrivateDirSync(dir);
        rt.lock = acquireLockSync(dir);
      } catch (error) {
        rt.error = error instanceof StorageError ? error : new StorageError("write");
        return rt;
      }
    }
  }
  let manifest = null;
  let pending = null;
  try {
    manifest = readManifest(dir);
    pending = readPending(dir);
  } catch (error) {
    rt.error = error instanceof StorageError ? error : new StorageError("batch");
    rt.mode = "unavailable";
    return rt;
  }
  if (!manifest && !pending) {
    const stateRaw = readRegularSync((0, import_node_path2.join)(dir, FILES.state));
    if (!stateRaw) {
      if (hasFreshBlockingHistory(dir)) {
        rt.error = new StorageError("fresh");
        rt.mode = "unavailable";
        return rt;
      }
      rt.fresh = true;
      if (readOnlyRequested || !rt.lock) {
        rt.mode = "read-only";
        if (!rt.lock) rt.error = new StorageError("locked");
      } else {
        rt.mode = "read-write";
      }
      rt.state = emptyState();
      rt.files = readAllFiles(dir, kind);
      rt.stamps = stampsOfFiles(rt.files);
      return rt;
    }
  }
  if (pending) {
    let resolution;
    try {
      resolution = resolvePendingSync(dir, kind, manifest);
    } catch (error) {
      rt.error = error instanceof StorageError ? error : new StorageError("pending");
      rt.mode = "unavailable";
      return rt;
    }
    if (resolution.action === "clear-before") {
      if (rt.lock && !rt.frozen) {
        clearPendingSync(dir, resolution.pending);
        pending = null;
      } else {
        rt.error = new StorageError("pending");
        rt.mode = "unavailable";
        return rt;
      }
    } else if (resolution.action === "confirm-clean") {
      if (rt.lock && !rt.frozen) {
        clearPendingSync(dir, resolution.pending);
        pending = null;
      } else {
        rt.error = new StorageError("pending");
        rt.mode = "read-only";
      }
    } else if (resolution.action === "complete-only") {
      rt.error = new StorageError("pending");
      rt.fenceRequired = true;
      rt.generation = pending.generation;
      rt.seq = (manifest == null ? void 0 : manifest.seq) ?? pending.parentSeq;
      rt.batchId = (manifest == null ? void 0 : manifest.batchId) ?? pending.parentBatchId;
      rt.manifest = manifest;
      try {
        const stateRaw = readRegularSync((0, import_node_path2.join)(dir, FILES.state));
        rt.state = stateRaw ? parseStateBytes(stateRaw) : null;
      } catch {
        rt.state = null;
      }
      rt.files = readAllFiles(dir, kind);
      rt.stamps = stampsOfFiles(rt.files);
      rt.mode = rt.state ? "read-only" : "unavailable";
      if (!rt.state) rt.error = new StorageError("pending");
      return rt;
    } else {
      rt.error = resolution.error ?? new StorageError("batch");
      rt.mode = "read-only";
      rt.fenceRequired = true;
      rt.generation = (manifest == null ? void 0 : manifest.generation) ?? pending.generation;
      rt.seq = (manifest == null ? void 0 : manifest.seq) ?? 0;
      rt.batchId = (manifest == null ? void 0 : manifest.batchId) ?? null;
      rt.origin = (manifest == null ? void 0 : manifest.origin) ?? null;
      rt.manifest = manifest;
      try {
        const stateRaw = readRegularSync((0, import_node_path2.join)(dir, FILES.state));
        if (stateRaw && manifest) {
          const stateStamp = stampOf(stateRaw);
          const expected = manifest.files.state;
          if (expected && sameStamp(expected, stateStamp)) rt.state = parseStateBytes(stateRaw);
        }
      } catch {
        rt.state = null;
      }
      if (!rt.state) rt.error = new StorageError("batch");
      return rt;
    }
  }
  if (manifest) {
    rt.fenceRequired = manifest.origin === "adopted" || rt.fenceRequired;
    const match = manifestMatchesFiles(manifest, dir, kind);
    rt.files = match.files;
    rt.stamps = stampsOfFiles(match.files);
    rt.manifest = manifest;
    rt.generation = manifest.generation;
    rt.seq = manifest.seq;
    rt.batchId = manifest.batchId;
    rt.op = manifest.op;
    rt.origin = manifest.origin;
    if (!match.ok) {
      rt.error = new StorageError("batch");
      rt.mode = "unavailable";
      try {
        const stateRaw = match.files.state;
        const expected = manifest.files.state;
        if (stateRaw && expected && sameStamp(stampOf(stateRaw), expected)) {
          rt.state = parseStateBytes(stateRaw);
          rt.mode = "read-only";
        }
      } catch {
      }
      return rt;
    }
    try {
      const stateRaw = match.files.state;
      if (!stateRaw) throw new StorageError("corrupt");
      rt.state = parseStateBytes(stateRaw);
    } catch (error) {
      rt.error = error instanceof StorageError ? error : new StorageError("corrupt");
      rt.mode = "unavailable";
      return rt;
    }
    if (readOnlyRequested) {
      rt.mode = "read-only";
      return rt;
    }
    if (!rt.lock) {
      rt.mode = "read-only";
      rt.error = rt.error ?? new StorageError("locked");
      return rt;
    }
    if (rt.fenceRequired && !fenceAllows(rt)) {
      rt.mode = "read-only";
      rt.error = new StorageError("fence");
      return rt;
    }
    rt.mode = "read-write";
    return rt;
  }
  try {
    const stateRaw = readRegularSync((0, import_node_path2.join)(dir, FILES.state));
    if (!stateRaw) {
      rt.error = new StorageError("fresh");
      rt.mode = "unavailable";
      return rt;
    }
    rt.files = readAllFiles(dir, kind);
    rt.stamps = stampsOfFiles(rt.files);
    rt.state = parseStateBytes(rt.files.state);
  } catch (error) {
    rt.error = error instanceof StorageError ? error : new StorageError("read");
    rt.mode = "unavailable";
    return rt;
  }
  rt.fenceRequired = true;
  if (readOnlyRequested) {
    rt.mode = "read-only";
    return rt;
  }
  if (!rt.lock) {
    rt.mode = "read-only";
    rt.error = new StorageError("locked");
    return rt;
  }
  if (!fenceAllows(rt)) {
    rt.mode = "read-only";
    rt.error = new StorageError("fence");
    return rt;
  }
  try {
    const stateBytes = rt.files.state;
    const batchId = `adopt-${randomId()}`;
    ensurePrivateDirSync(dir);
    ensureBackupSyncSafe(dir, stateBytes, batchId, kind);
    const files = stampsOfFiles(rt.files);
    const manifest2 = {
      v: 1,
      generation: randomId(),
      seq: 1,
      parentSeq: null,
      batchId,
      op: null,
      origin: "adopted",
      phase: "committed",
      createdAt: nowMs(),
      updatedAt: nowMs(),
      files
    };
    publishManifestSync(dir, manifest2);
    if (remoteLedgerHistory(rt) && !lstatOrNull((0, import_node_path2.join)(dir, REMOTE_FILE))) {
      writeRemoteLedger(dir, { v: 1, entries: {}, preLedger: true });
    }
    rt.manifest = manifest2;
    rt.generation = manifest2.generation;
    rt.seq = manifest2.seq;
    rt.batchId = manifest2.batchId;
    rt.origin = manifest2.origin;
    rt.mode = "read-write";
    return rt;
  } catch (error) {
    rt.error = error instanceof StorageError ? error : new StorageError("write");
    rt.mode = "read-only";
    rt.state = null;
    return rt;
  }
}
function ensureBackupSyncSafe(dir, bytes, batchId, kind) {
  const stateSha = sha256(bytes);
  const backupRoot = (0, import_node_path2.join)(dir, BACKUP_DIR);
  if (!lstatOrNull(backupRoot)) import_node_fs.default.mkdirSync(backupRoot, { recursive: true, mode: 448 });
  import_node_fs.default.chmodSync(backupRoot, 448);
  for (const entry of import_node_fs.default.readdirSync(backupRoot)) {
    try {
      const manifestRaw = readRegularSync((0, import_node_path2.join)(backupRoot, entry, "manifest.json"));
      if (!manifestRaw) continue;
      const manifest = JSON.parse(manifestRaw.toString("utf8"));
      if (manifest.stateSha256 === stateSha && manifest.stateBytes === bytes.length) return;
    } catch {
    }
  }
  const target = (0, import_node_path2.join)(backupRoot, `${nowMs()}-${randomId()}`);
  import_node_fs.default.mkdirSync(target, { mode: 448 });
  import_node_fs.default.chmodSync(target, 448);
  try {
    const statePath = (0, import_node_path2.join)(target, "state.json");
    writeNewFileSync(statePath, bytes, 384);
    const verifyCopy = readRegularSync(statePath);
    if (!verifyCopy || !verifyCopy.equals(bytes)) throw new StorageError("write");
    const verifyDir = (0, import_node_path2.join)(target, ".verify");
    import_node_fs.default.mkdirSync(verifyDir, { mode: 448 });
    try {
      writeNewFileSync((0, import_node_path2.join)(verifyDir, "state.json"), verifyCopy, 384);
      const reopened = parseStateBytes(readRegularSync((0, import_node_path2.join)(verifyDir, "state.json")));
      const original = parseStateBytes(bytes);
      if (JSON.stringify(reopened) !== JSON.stringify(original)) throw new StorageError("recovery");
    } finally {
      import_node_fs.default.rmSync(verifyDir, { recursive: true, force: true });
    }
    const backupManifest = {
      v: 1,
      kind,
      batchId,
      stateVersion: 13,
      createdAt: nowMs(),
      stateBytes: verifyCopy.length,
      stateSha256: stateSha
    };
    writeNewFileSync((0, import_node_path2.join)(target, "manifest.json"), JSON.stringify(backupManifest, null, 2), 384);
    fsyncDirSync(target);
    fsyncDirSync(backupRoot);
  } catch (error) {
    import_node_fs.default.rmSync(target, { recursive: true, force: true });
    if (error instanceof StorageError) throw error;
    throw new StorageError("write");
  }
}
async function openStateStore(dir, options = {}) {
  var _a;
  const kind = options.kind ?? "local";
  if (!(0, import_node_path2.isAbsolute)(dir)) {
    throw new StorageError("path");
  }
  const canonical = canonicalTargetSync(dir);
  const rt = loadRuntimeState(canonical, kind, options.fence, options.readOnly === true, options.adoptWithoutFence === true);
  const mode = rt.mode;
  const store = createStore(rt);
  return {
    store,
    mode,
    fresh: rt.fresh,
    state: rt.state,
    stateBytes: ((_a = rt.files.state) == null ? void 0 : _a.length) ?? 0,
    stateSha256: rt.files.state ? sha256(rt.files.state) : null,
    meta: metaOf(rt),
    error: rt.error
  };
}
function createStore(rt) {
  let closed = false;
  const store = {
    dir: rt.dir,
    kind: rt.kind,
    get mode() {
      return rt.mode;
    },
    get fresh() {
      return rt.fresh;
    },
    get state() {
      return rt.state;
    },
    get meta() {
      return metaOf(rt);
    },
    get error() {
      return rt.error;
    },
    writable() {
      return !closed && !rt.frozen && (rt.mode === "read-write" || rt.mode === "unavailable" && rt.fresh);
    },
    async commit(batch) {
      if (closed) throw new StorageError("write");
      if (rt.frozen) throw rt.error ?? new StorageError("batch");
      if (rt.mode !== "read-write") throw rt.error ?? new StorageError(rt.mode === "read-only" ? "fence" : "unavailable");
      if (rt.fenceRequired && !fenceAllows(rt)) {
        rt.frozen = true;
        rt.mode = "read-only";
        rt.error = new StorageError("fence");
        throw rt.error;
      }
      if (rt.fence && !assertFence(rt.fence)) {
        rt.frozen = true;
        rt.mode = "read-only";
        rt.error = new StorageError("fence");
        throw rt.error;
      }
      const run = async () => {
        if (rt.frozen) throw rt.error ?? new StorageError("batch");
        if (rt.mode !== "read-write") throw rt.error ?? new StorageError("unavailable");
        return performCommit(rt, batch);
      };
      const next = rt.queue.then(run, run);
      rt.queue = next.then(
        () => void 0,
        () => void 0
      );
      return next;
    },
    async saveState(state, op) {
      return await store.commit({ state, op });
    },
    async remoteState(identity) {
      const id = remoteIdentityId(identity);
      const ledger = readRemoteLedger(rt);
      return ledger.entries[id] ?? null;
    },
    async beginRemote(identity, op, hostName) {
      if (!op || !/^[A-Za-z0-9_.-]{1,80}$/.test(op)) throw new StorageError("remote");
      if (closed || rt.mode !== "read-write" || rt.frozen) throw rt.error ?? new StorageError("unavailable");
      const normalized = normalizeRemoteIdentity(identity);
      if (!normalized) throw new StorageError("path");
      if (!rt.lock) throw new StorageError("locked");
      const id = identityIdOf(normalized);
      const rawHost = typeof hostName === "string" ? hostName.trim() : "";
      const label = rawHost && rawHost.length <= 200 && !/[\u0000-\u001f\u007f]/.test(rawHost) ? rawHost : normalized.target;
      return await enqueue(rt, () => {
        if (closed || rt.frozen || rt.mode !== "read-write") throw rt.error ?? new StorageError("unavailable");
        if (!rt.lock) throw new StorageError("locked");
        const ledger = readRemoteLedger(rt);
        const existing = ledger.entries[id];
        if (existing && (existing.state !== "idle" || existing.pending !== null)) throw new StorageError("remote");
        if (hasUnresolvedRemoteFor(ledger.entries, id, normalized)) throw new StorageError("remote");
        const entry = existing ? { ...existing, hostName: label } : {
          identityId: id,
          hostName: label,
          target: normalized.target,
          port: normalized.port,
          remoteTargetId: null,
          generation: null,
          lastSeq: 0,
          lastBytes: 0,
          lastSha256: null,
          lastOp: null,
          state: "idle",
          pending: null
        };
        entry.state = "unknown";
        entry.pending = {
          op,
          baseSeq: entry.lastSeq,
          baseGeneration: entry.generation,
          baseSha256: entry.lastSha256,
          baseBytes: entry.lastBytes,
          startedAt: nowMs()
        };
        writeRemoteLedger(rt.dir, { ...ledger, entries: { ...ledger.entries, [id]: entry } });
        markRemoteOpLive(rt, id, op);
        return entry;
      });
    },
    async completeRemote(identity, outcome) {
      const id = remoteIdentityId(identity);
      return await enqueue(rt, () => {
        const ledger = readRemoteLedger(rt);
        const entry = ledger.entries[id];
        if (!entry) throw new StorageError("remote");
        if (!entry.pending || entry.state !== "unknown") return { outcome: "unknown", entry };
        const pendingOp = entry.pending.op;
        const live = isRemoteOpLive(rt, id, pendingOp);
        const result = applyRemoteOutcome(entry, outcome, live);
        if (result.clearLive) clearRemoteOpLive(rt, id, pendingOp);
        if (result.outcome === "unknown") return { outcome: "unknown", entry };
        if (closed || rt.frozen || rt.mode !== "read-write" || !rt.lock) return { outcome: "unknown", entry };
        writeRemoteLedger(rt.dir, { ...ledger, entries: { ...ledger.entries, [id]: result.entry } });
        return { outcome: result.outcome, entry: result.entry };
      });
    },
    async settleRemote(identity, verify) {
      const normalized = normalizeRemoteIdentity(identity);
      if (!normalized) throw new StorageError("path");
      const id = identityIdOf(normalized);
      return await enqueue(rt, () => {
        const ledger = readRemoteLedger(rt);
        const clean = parseRemoteVerify(verify);
        const exact = ledger.entries[id] ?? null;
        const entry = exact ?? (clean ? findRemoteEntryByTarget(ledger.entries, normalized, clean.remoteTargetId) : null);
        if (!entry) throw new StorageError("remote");
        if (!clean || !entry.pending || entry.state !== "unknown") return { outcome: "unknown", entry };
        const pendingOp = entry.pending.op;
        const result = applyRemoteVerify(entry, clean);
        if (result.clearLive) clearRemoteOpLive(rt, entry.identityId, pendingOp);
        if (result.outcome === "unknown") return { outcome: "unknown", entry };
        if (closed || rt.frozen || rt.mode !== "read-write" || !rt.lock) return { outcome: "unknown", entry };
        writeRemoteLedger(rt.dir, { ...ledger, entries: { ...ledger.entries, [entry.identityId]: result.entry } });
        return { outcome: result.outcome, entry: result.entry };
      });
    },
    async drain() {
      try {
        await rt.queue;
      } catch {
      }
      return { drained: !rt.frozen && !closed, commits: rt.committed, lastSeq: rt.seq };
    },
    async close() {
      if (closed) return;
      try {
        await rt.queue;
      } catch {
      }
      closed = true;
      releaseLockSync(rt.lock);
      rt.lock = null;
    }
  };
  return store;
}
async function enqueue(rt, task) {
  const run = async () => task();
  const next = rt.queue.then(run, run);
  rt.queue = next.then(
    () => void 0,
    () => void 0
  );
  return next;
}
function remoteLedgerHistory(rt) {
  var _a;
  const hosts = (_a = rt.state) == null ? void 0 : _a.hosts;
  return Boolean(hosts && Object.keys(hosts).length > 0);
}
function readRemoteLedger(rt) {
  const raw = readRegularSync((0, import_node_path2.join)(rt.dir, REMOTE_FILE));
  if (!raw) {
    const emptyOk = rt.fresh && rt.manifest === null || rt.state !== null && !remoteLedgerHistory(rt);
    if (emptyOk) return { v: 1, entries: {} };
    throw new StorageError("remote");
  }
  let parsed;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch {
    throw new StorageError("remote");
  }
  const ledger = parseRemoteLedger(parsed);
  if (!ledger) throw new StorageError("remote");
  const seeded = typeof parsed === "object" && parsed !== null && parsed.preLedger === true;
  if (Object.keys(ledger.entries).length === 0 && remoteLedgerHistory(rt) && !seeded) throw new StorageError("remote");
  return ledger;
}
function writeRemoteLedger(dir, ledger) {
  atomicWriteSync((0, import_node_path2.join)(dir, REMOTE_FILE), JSON.stringify(ledger, null, 2));
}
async function performCommit(rt, batch) {
  var _a, _b;
  if (rt.fence && !assertFence(rt.fence)) {
    rt.frozen = true;
    rt.mode = "read-only";
    rt.error = new StorageError("fence");
    throw rt.error;
  }
  const filesToWrite = listStoreFiles(rt.kind);
  const current = rt.manifest ? manifestMatchesFiles(rt.manifest, rt.dir, rt.kind) : null;
  if (rt.manifest) {
    if (!current || !current.ok) {
      rt.frozen = true;
      rt.mode = "read-only";
      rt.error = new StorageError("batch");
      throw rt.error;
    }
  } else if (!rt.fresh) {
    rt.frozen = true;
    rt.mode = "read-only";
    rt.error = new StorageError("batch");
    throw rt.error;
  }
  const beforeFiles = {};
  for (const name of filesToWrite) {
    beforeFiles[name] = rt.manifest ? readRegularSync((0, import_node_path2.join)(rt.dir, FILES[name])) : rt.files[name] ?? null;
  }
  const beforeStamps = stampsOfFiles(beforeFiles);
  const afterFiles = { ...beforeFiles };
  if (batch.stateJson !== void 0) {
    if (rt.kind !== "local" && rt.kind !== "remote") throw new StorageError("batch");
    afterFiles.state = Buffer.from(batch.stateJson, "utf8");
  } else if (batch.state !== void 0) {
    if (batch.prune !== false) {
      pruneSessions(batch.state.sessions);
      for (const host of Object.values(batch.state.hosts ?? {})) if (host == null ? void 0 : host.sessions) pruneSessions(host.sessions);
    }
    afterFiles.state = Buffer.from(JSON.stringify(batch.state), "utf8");
  }
  if (batch.prefs !== void 0) afterFiles.prefs = Buffer.from(JSON.stringify(batch.prefs, null, 2), "utf8");
  if (batch.hostsText !== void 0) afterFiles.hosts = Buffer.from(batch.hostsText, "utf8");
  if (batch.agents !== void 0) afterFiles.agents = Buffer.from(JSON.stringify(batch.agents, null, 2), "utf8");
  if (rt.kind === "remote") {
    delete afterFiles.prefs;
    delete afterFiles.hosts;
    delete afterFiles.agents;
  }
  if (!afterFiles.state) throw new StorageError("write");
  for (const name of filesToWrite) {
    if (afterFiles[name] === void 0) afterFiles[name] = null;
  }
  const afterStamps = stampsOfFiles(afterFiles);
  const changed = filesToWrite.filter((name) => !sameStamp(beforeStamps[name], afterStamps[name]));
  const seq = rt.seq + 1;
  const batchId = `b-${nowMs().toString(36)}-${randomId()}`;
  const op = batch.op ?? null;
  const manifestBase = rt.manifest ?? {
    v: 1,
    generation: randomId(),
    seq: 0,
    parentSeq: null,
    batchId: "",
    op: null,
    origin: "fresh",
    phase: "committed",
    createdAt: nowMs(),
    updatedAt: nowMs(),
    files: {}
  };
  const manifestAfter = {
    ...manifestBase,
    seq,
    parentSeq: rt.manifest ? rt.manifest.seq : null,
    batchId,
    op,
    updatedAt: nowMs(),
    files: { ...((_a = rt.manifest) == null ? void 0 : _a.files) ?? {}, ...afterStamps }
  };
  if (batch.backup && beforeFiles.state) {
    await ensureBackup(rt.dir, beforeFiles.state, batchId, rt.kind);
  }
  const pendingFiles = [];
  const temps = [];
  for (const name of changed) {
    const after = afterFiles[name];
    const before = beforeFiles[name] ?? null;
    const temp = `.commit-${batchId}-${name}.tmp`;
    let prev = null;
    if (before) {
      prev = `.prev-${batchId}-${name}.tmp`;
      writeNewFileSync((0, import_node_path2.join)(rt.dir, prev), before, 384);
    }
    writeNewFileSync((0, import_node_path2.join)(rt.dir, temp), after, 384);
    temps.push(temp, ...prev ? [prev] : []);
    pendingFiles.push({
      name,
      before: beforeStamps[name],
      after: afterStamps[name],
      temp,
      prev
    });
  }
  const pending = {
    v: 1,
    generation: manifestAfter.generation,
    batchId,
    op,
    seq,
    parentSeq: rt.manifest ? rt.manifest.seq : 0,
    parentBatchId: ((_b = rt.manifest) == null ? void 0 : _b.batchId) ?? null,
    phase: "prepared",
    createdAt: nowMs(),
    files: pendingFiles,
    manifestAfter
  };
  let pendingWritten = false;
  try {
    atomicWriteSync((0, import_node_path2.join)(rt.dir, PENDING_FILE), JSON.stringify(pending));
    pendingWritten = true;
    for (const name of REPLACE_ORDER) {
      const item = pendingFiles.find((entry) => entry.name === name);
      if (!item) continue;
      import_node_fs.default.renameSync((0, import_node_path2.join)(rt.dir, item.temp), (0, import_node_path2.join)(rt.dir, FILES[name]));
      import_node_fs.default.chmodSync((0, import_node_path2.join)(rt.dir, FILES[name]), 384);
      fsyncDirSync(rt.dir);
    }
    const verifyFiles = readAllFiles(rt.dir, rt.kind);
    const verifyStamps = stampsOfFiles(verifyFiles);
    for (const name of filesToWrite) {
      if (!sameStamp(verifyStamps[name], afterStamps[name])) throw new StorageError("write");
    }
    publishManifestSync(rt.dir, manifestAfter);
    cleanupPendingFiles(rt.dir, pending);
    try {
      import_node_fs.default.unlinkSync((0, import_node_path2.join)(rt.dir, PENDING_FILE));
    } catch {
    }
    fsyncDirSync(rt.dir);
    rt.manifest = manifestAfter;
    rt.generation = manifestAfter.generation;
    rt.seq = manifestAfter.seq;
    rt.batchId = manifestAfter.batchId;
    rt.op = manifestAfter.op;
    rt.origin = manifestAfter.origin;
    rt.files = verifyFiles;
    rt.stamps = verifyStamps;
    rt.state = batch.state ?? (batch.stateJson !== void 0 ? parseStateBytes(afterFiles.state) : rt.state);
    rt.fresh = false;
    rt.committed += 1;
    return {
      generation: manifestAfter.generation,
      seq: manifestAfter.seq,
      parentSeq: manifestAfter.parentSeq,
      batchId: manifestAfter.batchId,
      op: manifestAfter.op,
      stateBytes: afterFiles.state.length,
      stateSha256: afterStamps.state.sha256,
      files: afterStamps
    };
  } catch (error) {
    if (!pendingWritten) {
      for (const temp of temps) {
        try {
          import_node_fs.default.unlinkSync((0, import_node_path2.join)(rt.dir, temp));
        } catch {
        }
      }
    }
    rt.frozen = true;
    rt.mode = "read-only";
    rt.error = error instanceof StorageError ? error : new StorageError("write");
    throw rt.error;
  }
}
function remoteTargetIdOf(dir) {
  return targetIdOf(dir, "remote");
}
function verifyInfoFromInspection(inspection) {
  return {
    targetId: inspection.targetId,
    remoteTargetId: inspection.targetId,
    verified: inspection.verified,
    hasState: inspection.hasState,
    fresh: inspection.fresh,
    generation: inspection.generation,
    seq: inspection.seq,
    lastOp: inspection.lastOp,
    stateBytes: inspection.stateBytes,
    stateSha256: inspection.stateSha256,
    pending: inspection.pending,
    errorCode: inspection.errorCode
  };
}

// server/scan/recent-calls.ts
var MAX_RECENT_PER_AGENT = 400;
function recordRecentCall(recent, harness, record, replaceId) {
  var _a;
  let list = recent[harness];
  if (!list) {
    list = [];
    recent[harness] = list;
  }
  if (replaceId) {
    const floor = Math.max(0, list.length - 32);
    for (let index = list.length - 1; index >= floor; index -= 1) {
      if (((_a = list[index]) == null ? void 0 : _a.id) === replaceId) {
        list[index] = record;
        return;
      }
    }
  }
  list.push(record);
  if (list.length > MAX_RECENT_PER_AGENT) list.splice(0, list.length - MAX_RECENT_PER_AGENT);
}

// server/scan/state.ts
var STATE_VERSION = 13;
var SESSION_KEEP_LIMIT = 8e3;
function pruneSessions(sessions) {
  for (const key of Object.keys(sessions)) {
    const entry = sessions[key];
    if (!entry || entry.r <= 0) delete sessions[key];
  }
  const keys = Object.keys(sessions);
  if (keys.length <= SESSION_KEEP_LIMIT) return;
  keys.sort((a, b) => {
    var _a, _b;
    return (((_a = sessions[b]) == null ? void 0 : _a.e) ?? 0) - (((_b = sessions[a]) == null ? void 0 : _b.e) ?? 0);
  });
  for (const key of keys.slice(SESSION_KEEP_LIMIT)) delete sessions[key];
}
function applySession(sessions, harness, sid, delta) {
  if (!sid) return;
  const key = `${harness}${sid}`;
  let entry = sessions[key];
  const isNew = !entry;
  if (!entry) {
    if (delta.r <= 0) return;
    entry = { s: delta.t ?? 0, e: delta.t ?? 0, r: 0, i: 0, o: 0, cr: 0, cw: 0, rz: 0, cost: 0, credits: 0, p: delta.p ?? "" };
    sessions[key] = entry;
  } else if (delta.r > 0 && entry.cost > 0 && entry.bt === void 0) {
    seedLegacySessionBilled(entry);
  }
  const di = delta.i ?? 0;
  const do_ = delta.o ?? 0;
  const dcr = delta.cr ?? 0;
  const dcw = delta.cw ?? 0;
  const dcost = delta.cost ?? 0;
  entry.r += delta.r;
  entry.i += di;
  entry.o += do_;
  entry.cr += dcr;
  entry.cw += dcw;
  entry.rz += delta.rz ?? 0;
  entry.cost += dcost;
  entry.credits += delta.credits ?? 0;
  entry.models = applyModelTuple(entry.models, delta.model, di, do_, dcr, dcw);
  if (!isNew && entry.bt !== void 0) {
    if (dcost > 0) entry.bt = applyModelTuple(entry.bt, delta.model, di, do_, dcr, dcw);
  } else if (dcost > 0) {
    entry.bt = applyModelTuple(entry.bt, delta.model, di, do_, dcr, dcw);
  }
  if (entry.cost <= 0 && entry.bt) delete entry.bt;
  if (delta.p) entry.p = delta.p;
  if (delta.title && !entry.title) entry.title = delta.title;
  if (typeof delta.t === "number" && Number.isFinite(delta.t)) {
    if (entry.s === 0 || delta.t < entry.s) entry.s = delta.t;
    if (delta.t > entry.e) entry.e = delta.t;
  }
}
function emptyState() {
  return {
    version: STATE_VERSION,
    buckets: {},
    sessions: {},
    files: {},
    recent: {},
    opencode: { watermark: 0, lastId: "" },
    pi: { seen: [] },
    hosts: {},
    meta: { lastScanAt: null, scanError: null }
  };
}
function bucketKey(hourKey, harness, model, project) {
  return [hourKey, harness, model, project].join("");
}
function addBucket(buckets, hourKey, harness, model, project, delta) {
  addBucketByKey(buckets, bucketKey(hourKey, harness, model, project), delta);
}
function recordFileBucket(state, fileBuckets, hourKey, harness, model, project, delta) {
  addBucket(state.buckets, hourKey, harness, model, project, delta);
  addBucket(fileBuckets, hourKey, harness, model, project, delta);
}
function recordFileSession(state, fileSessions, harness, sid, delta) {
  applySession(state.sessions, harness, sid, delta);
  applySession(fileSessions, harness, sid, delta);
}
function pruneArchivedHistory(state, retentionDays = DEFAULT_ARCHIVE_RETENTION_DAYS, now = Date.now()) {
  pruneArchivedHistoryAt(state, retentionDays, now);
}
function recordCall(state, harness, record, replaceId) {
  recordRecentCall(state.recent, harness, record, replaceId);
}

// server/scan/util.ts
var import_promises = require("fs/promises");
var import_node_path3 = require("path");
function num(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function clipTitle(text) {
  if (typeof text !== "string") return "";
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const chars = [...clean];
  return chars.length > 60 ? `${chars.slice(0, 60).join("")}\u2026` : clean;
}
var MACHINE_LABEL = /^(# AGENTS\.md|<environment_context|<user_instructions|<permissions|<chat-history-summary|<paseo-system|<paseo-agent|this session is being continued|caveat: the messages below)/i;
function firstMessageText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  for (const block of content) {
    if (block && typeof block === "object" && typeof block.text === "string") {
      const kind = block.type;
      if (kind === "text" || kind === "input_text") return block.text;
    }
  }
  return "";
}
async function listJsonlFiles(root) {
  const files = [];
  const queue = [root];
  while (queue.length > 0) {
    const dir = queue.pop();
    let entries;
    try {
      entries = await (0, import_promises.readdir)(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isDirectory()) queue.push((0, import_node_path3.join)(dir, entry.name));
      else if (entry.name.endsWith(".jsonl")) files.push((0, import_node_path3.join)(dir, entry.name));
    }
  }
  return files;
}
var CHUNK = 4 * 1024 * 1024;
async function forEachNewLine(path, fromOffset, onLine) {
  let handle;
  try {
    handle = await (0, import_promises.open)(path, "r");
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return null;
    let pos = fromOffset > info.size ? 0 : fromOffset;
    let carry = Buffer.alloc(0);
    const buffer = Buffer.allocUnsafe(CHUNK);
    while (pos < info.size) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(CHUNK, info.size - pos), pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const view = carry.length > 0 ? Buffer.concat([carry, buffer.subarray(0, bytesRead)]) : buffer.subarray(0, bytesRead);
      let start = 0;
      let newline = -1;
      while ((newline = view.indexOf(10, start)) !== -1) {
        onLine(view.subarray(start, newline).toString("utf8"));
        start = newline + 1;
      }
      carry = Buffer.from(view.subarray(start));
    }
    return { offset: pos - carry.length, size: info.size, mtimeMs: info.mtimeMs };
  } finally {
    await handle.close();
  }
}

// server/scan/claude.ts
var CLAUDE = "claude";
function claudeRoots(env = process.env) {
  var _a;
  const home = (0, import_node_os.homedir)();
  const base = ((_a = env.CLAUDE_CONFIG_DIR) == null ? void 0 : _a.trim()) || (0, import_node_path4.join)(home, ".claude");
  return [.../* @__PURE__ */ new Set([(0, import_node_path4.join)(base, "projects"), (0, import_node_path4.join)(home, ".config", "claude", "projects")])];
}
async function scanClaudeFile(state, path) {
  const previousState = state.files[path];
  const recent = /* @__PURE__ */ new Map();
  const fileBuckets = (previousState == null ? void 0 : previousState.buckets) ? { ...previousState.buckets } : {};
  const fileSessions = (previousState == null ? void 0 : previousState.sessions) ? { ...previousState.sessions } : {};
  let sessionTitle = (previousState == null ? void 0 : previousState.sessionTitle) ?? "";
  if (previousState == null ? void 0 : previousState.recent) {
    for (const contribution of previousState.recent) recent.set(contribution.id, contribution);
  }
  const result = await forEachNewLine(path, (previousState == null ? void 0 : previousState.offset) ?? 0, (line) => {
    var _a, _b;
    if (!line.includes('"sessionId"')) return;
    if (line.includes('"type":"user"')) {
      try {
        const entry2 = JSON.parse(line);
        if ((entry2 == null ? void 0 : entry2.type) === "user") {
          const raw = firstMessageText((_a = entry2.message) == null ? void 0 : _a.content);
          const text = raw && !MACHINE_LABEL.test(raw.trim()) ? clipTitle(raw) : "";
          if (text && !sessionTitle) sessionTitle = text;
          return;
        }
      } catch {
      }
    }
    if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if ((entry == null ? void 0 : entry.type) !== "assistant") return;
    const message = entry.message;
    if (!message || typeof message !== "object") return;
    const usage = message.usage;
    if (!usage || typeof usage !== "object") return;
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) return;
    const id = typeof message.id === "string" && message.id ? message.id : null;
    const sid = typeof entry.sessionId === "string" ? entry.sessionId : "";
    const contribution = {
      id: id ?? "",
      d: localHourKey(ts),
      m: typeof message.model === "string" && message.model ? message.model : "unknown",
      p: typeof entry.cwd === "string" ? entry.cwd : "",
      i: num(usage.input_tokens),
      o: num(usage.output_tokens),
      cr: num(usage.cache_read_input_tokens),
      cw: num(usage.cache_creation_input_tokens),
      rz: num((_b = usage.output_tokens_details) == null ? void 0 : _b.thinking_tokens)
    };
    if (id && recent.has(id)) {
      const before = recent.get(id);
      recordFileBucket(state, fileBuckets, before.d, CLAUDE, before.m, before.p, {
        r: -1,
        i: -before.i,
        o: -before.o,
        cr: -before.cr,
        cw: -before.cw,
        rz: -before.rz
      });
      recordFileSession(state, fileSessions, CLAUDE, sid, {
        r: -1,
        i: -before.i,
        o: -before.o,
        cr: -before.cr,
        cw: -before.cw,
        rz: -before.rz,
        model: before.m
      });
    }
    if (id) {
      recent.set(id, contribution);
      if (recent.size > 96) {
        const oldest = recent.keys().next().value;
        if (typeof oldest === "string" && oldest !== id) recent.delete(oldest);
      }
    }
    recordFileBucket(state, fileBuckets, contribution.d, CLAUDE, contribution.m, contribution.p, {
      r: 1,
      i: contribution.i,
      o: contribution.o,
      cr: contribution.cr,
      cw: contribution.cw,
      rz: contribution.rz
    });
    recordFileSession(state, fileSessions, CLAUDE, sid, {
      t: ts,
      r: 1,
      p: contribution.p,
      i: contribution.i,
      o: contribution.o,
      cr: contribution.cr,
      cw: contribution.cw,
      rz: contribution.rz,
      model: contribution.m,
      title: sessionTitle || void 0
    });
    recordCall(
      state,
      CLAUDE,
      {
        t: ts,
        m: contribution.m,
        p: contribution.p,
        s: sid,
        i: contribution.i,
        o: contribution.o,
        cr: contribution.cr,
        cw: contribution.cw,
        rz: contribution.rz,
        cost: 0,
        credits: 0,
        id: id ?? void 0,
        f: path
      },
      id ?? void 0
    );
  });
  if (!result) return;
  const ledgerFrom0 = !previousState || previousState.offset === 0 || Boolean(previousState.ledgerFrom0);
  const fileState = { offset: result.offset, size: result.size, mtimeMs: result.mtimeMs };
  if (ledgerFrom0) fileState.ledgerFrom0 = true;
  if (sessionTitle) fileState.sessionTitle = sessionTitle;
  if (recent.size > 0) fileState.recent = [...recent.values()].slice(-96);
  if (Object.keys(fileBuckets).length > 0) fileState.buckets = fileBuckets;
  if (Object.keys(fileSessions).length > 0) fileState.sessions = fileSessions;
  state.files[path] = fileState;
}

// server/scan/codebuddy.ts
var import_node_os2 = require("os");
var import_node_path5 = require("path");
var CODEBUDDY = "codebuddy";
var CODEBUDDY_MACHINE = /^generate a title and a git branch name for a coding agent/i;
function codebuddyRoots(env = process.env) {
  var _a;
  const home = (0, import_node_os2.homedir)();
  const base = ((_a = env.CODEBUDDY_CONFIG_DIR) == null ? void 0 : _a.trim()) || (0, import_node_path5.join)(home, ".codebuddy");
  return [.../* @__PURE__ */ new Set([(0, import_node_path5.join)(base, "projects"), (0, import_node_path5.join)(home, ".config", "codebuddy", "projects")])];
}
function toMillis(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return NaN;
    return value < 1e12 ? value * 1e3 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      const numeric = Number(trimmed);
      return numeric < 1e12 ? numeric * 1e3 : numeric;
    }
    return Date.parse(trimmed);
  }
  return NaN;
}
function sumDetail(value, field) {
  if (Array.isArray(value)) {
    let total = 0;
    for (const item of value) {
      if (item && typeof item === "object") total += num(item[field]);
    }
    return total;
  }
  if (value && typeof value === "object") return num(value[field]);
  return 0;
}
function sessionLabel(entry) {
  const nested = entry.message;
  const role = entry.role ?? (nested == null ? void 0 : nested.role);
  if (role !== "user") return "";
  const content = entry.content ?? (nested == null ? void 0 : nested.content);
  const raw = firstMessageText(content);
  if (!raw) return "";
  const text = raw.trim();
  if (MACHINE_LABEL.test(text) || CODEBUDDY_MACHINE.test(text)) return "";
  return clipTitle(raw);
}
async function scanCodebuddyFile(state, path) {
  const previousState = state.files[path];
  const fileBuckets = (previousState == null ? void 0 : previousState.buckets) ? { ...previousState.buckets } : {};
  const fileSessions = (previousState == null ? void 0 : previousState.sessions) ? { ...previousState.sessions } : {};
  let sessionTitle = (previousState == null ? void 0 : previousState.sessionTitle) ?? "";
  const result = await forEachNewLine(path, (previousState == null ? void 0 : previousState.offset) ?? 0, (line) => {
    if (!line.includes('"usage"') && (sessionTitle || !line.includes('"role"'))) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if (!sessionTitle) {
      const label = sessionLabel(entry);
      if (label) sessionTitle = label;
    }
    const provider = entry == null ? void 0 : entry.providerData;
    if (!provider || typeof provider !== "object") return;
    const usage = provider.usage;
    if (!usage || typeof usage !== "object") return;
    const ts = toMillis(entry.timestamp);
    if (!Number.isFinite(ts) || ts <= 0) return;
    const sid = typeof entry.sessionId === "string" ? entry.sessionId : "";
    const project = typeof entry.cwd === "string" ? entry.cwd : "";
    const model = typeof provider.model === "string" && provider.model ? provider.model : typeof provider.requestModelId === "string" && provider.requestModelId ? provider.requestModelId : "unknown";
    const inputTotal = num(usage.inputTokens);
    const cacheRead = Math.min(sumDetail(usage.inputTokensDetails, "cached_tokens"), inputTotal);
    const input = inputTotal - cacheRead;
    const output = num(usage.outputTokens);
    const reasoning = sumDetail(usage.outputTokensDetails, "reasoning_tokens");
    recordFileBucket(state, fileBuckets, localHourKey(ts), CODEBUDDY, model, project, {
      r: 1,
      i: input,
      o: output,
      cr: cacheRead,
      cw: 0,
      rz: reasoning
    });
    recordFileSession(state, fileSessions, CODEBUDDY, sid, {
      t: ts,
      r: 1,
      p: project,
      model,
      i: input,
      o: output,
      cr: cacheRead,
      cw: 0,
      rz: reasoning,
      title: sessionTitle || void 0
    });
    recordCall(state, CODEBUDDY, {
      t: ts,
      m: model,
      p: project,
      s: sid,
      i: input,
      o: output,
      cr: cacheRead,
      cw: 0,
      rz: reasoning,
      cost: 0,
      credits: 0,
      f: path
    });
  });
  if (!result) return;
  const ledgerFrom0 = !previousState || previousState.offset === 0 || Boolean(previousState.ledgerFrom0);
  const fileState = { offset: result.offset, size: result.size, mtimeMs: result.mtimeMs };
  if (ledgerFrom0) fileState.ledgerFrom0 = true;
  if (sessionTitle) fileState.sessionTitle = sessionTitle;
  if (Object.keys(fileBuckets).length > 0) fileState.buckets = fileBuckets;
  if (Object.keys(fileSessions).length > 0) fileState.sessions = fileSessions;
  state.files[path] = fileState;
}

// server/scan/codex.ts
var import_node_os3 = require("os");
var import_node_path6 = require("path");
var CODEX = "codex";
function codexRoots(env = process.env) {
  var _a;
  const home = ((_a = env.CODEX_HOME) == null ? void 0 : _a.trim()) || (0, import_node_path6.join)((0, import_node_os3.homedir)(), ".codex");
  return [(0, import_node_path6.join)(home, "sessions"), (0, import_node_path6.join)(home, "archived_sessions")];
}
var BURST_WINDOW_MS = 2e3;
async function scanCodexFile(state, path) {
  const previousState = state.files[path];
  const fileBuckets = (previousState == null ? void 0 : previousState.buckets) ? { ...previousState.buckets } : {};
  const fileSessions = (previousState == null ? void 0 : previousState.sessions) ? { ...previousState.sessions } : {};
  let project = (previousState == null ? void 0 : previousState.project) ?? "";
  let model = (previousState == null ? void 0 : previousState.model) ?? "";
  let session = (previousState == null ? void 0 : previousState.session) ?? "";
  let title = (previousState == null ? void 0 : previousState.sessionTitle) ?? "";
  let totals = (previousState == null ? void 0 : previousState.totals) ?? null;
  let fork = (previousState == null ? void 0 : previousState.codexFork) ?? { forked: false, point: null, baselineDone: false, firstTs: null };
  const result = await forEachNewLine(path, (previousState == null ? void 0 : previousState.offset) ?? 0, (line) => {
    var _a, _b;
    if (!title && (line.includes('"response_item"') || line.includes('"user_message"'))) {
      try {
        const entry2 = JSON.parse(line);
        const payload = entry2 == null ? void 0 : entry2.payload;
        if ((payload == null ? void 0 : payload.type) === "user_message") {
          const text = clipTitle(payload.message);
          if (text) title = text;
        } else if ((payload == null ? void 0 : payload.type) === "message" && payload.role === "user") {
          const text = firstMessageText(payload.content);
          if (text && !MACHINE_LABEL.test(text)) {
            const label = clipTitle(text);
            if (label) title = label;
          }
        }
      } catch {
      }
    }
    if (line.includes('"session_meta"')) {
      try {
        const entry2 = JSON.parse(line);
        const payload = (entry2 == null ? void 0 : entry2.payload) ?? {};
        if (!project && typeof payload.cwd === "string") project = payload.cwd;
        const metaSession = payload.id ?? payload.session_id;
        if (!session && typeof metaSession === "string") session = metaSession;
        if (typeof payload.forked_from_id === "string" && payload.forked_from_id) {
          fork = {
            forked: true,
            point: typeof payload.forked_from_ordinal_exclusive === "number" ? payload.forked_from_ordinal_exclusive : null,
            baselineDone: false,
            firstTs: null
          };
        }
      } catch {
      }
      return;
    }
    if (line.includes('"turn_context"')) {
      try {
        const entry2 = JSON.parse(line);
        const value = (_a = entry2 == null ? void 0 : entry2.payload) == null ? void 0 : _a.model;
        if (typeof value === "string" && value) model = value;
      } catch {
      }
      return;
    }
    if (!line.includes('"token_count"')) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const info = (_b = entry == null ? void 0 : entry.payload) == null ? void 0 : _b.info;
    if (!info) return;
    const total = info.total_token_usage;
    if (!total || typeof total !== "object") return;
    const current = [
      num(total.input_tokens),
      num(total.cached_input_tokens),
      num(total.cache_write_input_tokens),
      num(total.output_tokens),
      num(total.reasoning_output_tokens),
      num(total.total_tokens)
    ];
    const ts = Date.parse(entry.timestamp);
    const ordinal = num(entry.ordinal);
    if (fork.forked && !fork.baselineDone) {
      if (fork.point !== null) {
        if (!(ordinal > 0 && ordinal > fork.point)) {
          totals = current;
          return;
        }
        const last = info.last_token_usage;
        if (last && typeof last === "object" && Number.isFinite(ts)) {
          const lCached = num(last.cached_input_tokens);
          const lInput = num(last.input_tokens);
          const lOutput = num(last.output_tokens);
          if (lInput + lCached + lOutput > 0) {
            const input2 = Math.max(0, lInput - lCached);
            const activeModel2 = model || "codex";
            recordFileBucket(state, fileBuckets, localHourKey(ts), CODEX, activeModel2, project, {
              r: 1,
              i: input2,
              o: lOutput,
              cr: lCached,
              cw: num(last.cache_write_input_tokens),
              rz: num(last.reasoning_output_tokens)
            });
            recordFileSession(state, fileSessions, CODEX, session, {
              t: ts,
              r: 1,
              p: project,
              model: activeModel2,
              title: title || void 0,
              i: input2,
              o: lOutput,
              cr: lCached,
              cw: num(last.cache_write_input_tokens),
              rz: num(last.reasoning_output_tokens)
            });
            recordCall(state, CODEX, {
              t: ts,
              m: activeModel2,
              p: project,
              s: session,
              i: input2,
              o: lOutput,
              cr: lCached,
              cw: num(last.cache_write_input_tokens),
              rz: num(last.reasoning_output_tokens),
              cost: 0,
              credits: 0,
              f: path
            });
          }
        }
        fork.baselineDone = true;
        totals = current;
        return;
      }
      if (fork.firstTs === null && Number.isFinite(ts)) fork.firstTs = ts;
      if (!Number.isFinite(ts) || fork.firstTs === null || ts - fork.firstTs <= BURST_WINDOW_MS) {
        totals = current;
        return;
      }
      fork.baselineDone = true;
    }
    if (fork.forked && fork.baselineDone && fork.point !== null && ordinal > 0 && ordinal <= fork.point) {
      totals = current;
      return;
    }
    const before = totals;
    totals = current;
    const delta = before ? current.map((value, index) => Math.max(0, value - (before[index] ?? 0))) : current.slice();
    const dInput = delta[0] ?? 0;
    const dCached = delta[1] ?? 0;
    const dCacheWrite = delta[2] ?? 0;
    const dOutput = delta[3] ?? 0;
    const dReasoning = delta[4] ?? 0;
    const dTotal = delta[5] ?? 0;
    if (dTotal <= 0) return;
    if (!Number.isFinite(ts)) return;
    const input = Math.max(0, dInput - dCached);
    const activeModel = model || "codex";
    recordFileBucket(state, fileBuckets, localHourKey(ts), CODEX, activeModel, project, {
      r: 1,
      i: input,
      o: dOutput,
      cr: dCached,
      cw: dCacheWrite,
      rz: dReasoning
    });
    recordFileSession(state, fileSessions, CODEX, session, {
      t: ts,
      r: 1,
      p: project,
      model: activeModel,
      title: title || void 0,
      i: input,
      o: dOutput,
      cr: dCached,
      cw: dCacheWrite,
      rz: dReasoning
    });
    recordCall(state, CODEX, {
      t: ts,
      m: activeModel,
      p: project,
      s: session,
      i: input,
      o: dOutput,
      cr: dCached,
      cw: dCacheWrite,
      rz: dReasoning,
      cost: 0,
      credits: 0,
      f: path
    });
  });
  if (!result) return;
  const ledgerFrom0 = !previousState || previousState.offset === 0 || Boolean(previousState.ledgerFrom0);
  const fileState = { offset: result.offset, size: result.size, mtimeMs: result.mtimeMs, project, model, session };
  if (ledgerFrom0) fileState.ledgerFrom0 = true;
  if (title) fileState.sessionTitle = title;
  if (totals) fileState.totals = totals;
  if (fork.forked) fileState.codexFork = fork;
  if (Object.keys(fileBuckets).length > 0) fileState.buckets = fileBuckets;
  if (Object.keys(fileSessions).length > 0) fileState.sessions = fileSessions;
  state.files[path] = fileState;
}

// server/scan/opencode.ts
var import_node_fs2 = require("fs");
var import_node_module = require("module");
var import_node_os4 = require("os");
var import_node_path7 = require("path");
var OPENCODE = "opencode";
var SEEN_LIMIT = 1e4;
var INCOMPLETE_GRACE_MS = 60 * 60 * 1e3;
var BATCH_SIZE = 4e3;
var MAX_BATCHES = 500;
var sqliteModule;
async function loadSqlite() {
  if (sqliteModule !== void 0) return sqliteModule;
  try {
    const requireFn = (0, import_node_module.createRequire)((0, import_node_path7.join)(process.cwd(), "agent-usage-sqlite.cjs"));
    sqliteModule = requireFn("node:sqlite");
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}
function opencodeDbPath(env = process.env) {
  var _a;
  const dataHome = ((_a = env.XDG_DATA_HOME) == null ? void 0 : _a.trim()) || (0, import_node_path7.join)((0, import_node_os4.homedir)(), ".local", "share");
  return (0, import_node_path7.join)(dataHome, "opencode", "opencode.db");
}
function hasTable(db, name) {
  try {
    return db.prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1").all(name).length > 0;
  } catch {
    return false;
  }
}
function parseData(value) {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}
function modelId(data, fallback) {
  const direct = data.modelID;
  if (typeof direct === "string" && direct) return direct;
  const model = data.model;
  if (typeof model === "string" && model) return model;
  if (model && typeof model === "object") {
    if (typeof model.id === "string" && model.id) return model.id;
    if (typeof model.modelID === "string" && model.modelID) return model.modelID;
    if (typeof model.providerID === "string" && model.providerID) return model.providerID;
  }
  if (typeof fallback === "string" && fallback) {
    try {
      const parsed = JSON.parse(fallback);
      if (parsed && typeof parsed === "object" && typeof parsed.id === "string" && parsed.id) return parsed.id;
    } catch {
    }
  }
  return "unknown";
}
function projectPath(data, ...fallbacks) {
  const path = data.path;
  if (path && typeof path === "object") {
    if (typeof path.cwd === "string" && path.cwd) return path.cwd;
    if (typeof path.root === "string" && path.root) return path.root;
  }
  for (const value of fallbacks) if (typeof value === "string" && value) return value;
  return "";
}
function parseCall(row, data, v2, now) {
  var _a, _b;
  if (!v2 && data.role !== "assistant") return null;
  const tokens = data.tokens;
  if (!tokens || typeof tokens !== "object") return null;
  const cache = tokens.cache && typeof tokens.cache === "object" ? tokens.cache : {};
  const input = num(tokens.input);
  const output = num(tokens.output);
  const reasoning = num(tokens.reasoning);
  const cacheRead = num(cache.read);
  const cacheWrite = num(cache.write);
  const cost = Math.max(0, num(data.cost));
  const hasUsage = input + output + reasoning + cacheRead + cacheWrite > 0 || cost > 0;
  const isCompaction = v2 && row.message_type === "compaction";
  const completedAt = num((_a = data.time) == null ? void 0 : _a.completed);
  const status = typeof data.status === "string" ? data.status : "";
  const terminalStatus = status === "completed" || status === "failed";
  const stale = num(row.time_updated) > 0 && now - num(row.time_updated) > INCOMPLETE_GRACE_MS;
  const complete = (isCompaction ? terminalStatus : completedAt > 0) || stale && hasUsage;
  return {
    id: typeof row.id === "string" ? row.id : "",
    ts: num((_b = data.time) == null ? void 0 : _b.created) || num(row.time_created),
    session: typeof row.session_id === "string" ? row.session_id : "",
    model: modelId(data),
    project: projectPath(data),
    input,
    output,
    reasoning,
    cacheRead,
    cacheWrite,
    cost,
    complete
  };
}
function countCall(state, call, seen, seenOrder) {
  if (!call.complete) return;
  if (call.id && seen.has(call.id)) return;
  const total = call.input + call.output + call.reasoning + call.cacheRead + call.cacheWrite;
  if (total <= 0 && call.cost <= 0) return;
  const outputWithReasoning = call.output + call.reasoning;
  addBucket(state.buckets, localHourKey(call.ts), OPENCODE, call.model, call.project, {
    r: 1,
    i: call.input,
    o: outputWithReasoning,
    cr: call.cacheRead,
    cw: call.cacheWrite,
    rz: call.reasoning,
    cost: call.cost
  });
  applySession(state.sessions, OPENCODE, call.session, {
    t: call.ts,
    r: 1,
    p: call.project,
    model: call.model,
    i: call.input,
    o: outputWithReasoning,
    cr: call.cacheRead,
    cw: call.cacheWrite,
    rz: call.reasoning,
    cost: call.cost,
    title: call.title
  });
  recordCall(state, OPENCODE, {
    t: call.ts,
    m: call.model,
    p: call.project,
    s: call.session,
    i: call.input,
    o: outputWithReasoning,
    cr: call.cacheRead,
    cw: call.cacheWrite,
    rz: call.reasoning,
    cost: call.cost,
    credits: 0
  });
  if (call.id) {
    seen.add(call.id);
    seenOrder.push(call.id);
  }
}
async function scanOpencode(state, path = opencodeDbPath()) {
  if (!(0, import_node_fs2.existsSync)(path)) return;
  const sqlite = await loadSqlite();
  if (!sqlite) {
    console.warn("[agent-usage] opencode skipped: node:sqlite unavailable (needs Node >= 22.5)");
    return;
  }
  let db = null;
  try {
    try {
      db = new sqlite.DatabaseSync(path, { readOnly: true });
    } catch (error) {
      console.warn("[agent-usage] opencode skipped: cannot open the database read-only", error);
      return;
    }
    const hasV2Messages = hasTable(db, "session_message");
    const hasV2Sessions = hasTable(db, "session_v2");
    const hasV1Messages = hasTable(db, "message");
    const hasV1Sessions = hasTable(db, "session");
    if (!hasV2Messages && !hasV1Messages) return;
    const seen = new Set(state.opencode.seen ?? []);
    const seenOrder = [...state.opencode.seen ?? []];
    const now = Date.now();
    let watermark = state.opencode.watermark;
    let lastId = state.opencode.lastId ?? "";
    let legacyWatermark = state.opencode.legacyWatermark ?? watermark;
    let legacyLastId = state.opencode.legacyLastId ?? lastId;
    let holdWatermark = null;
    let holdLegacy = null;
    if (hasV1Messages) {
      const titles = /* @__PURE__ */ new Map();
      if (hasV1Sessions) {
        try {
          const titleStatement = db.prepare("SELECT id, title FROM session WHERE title IS NOT NULL AND title <> ''");
          for (const row of titleStatement.all()) {
            if (typeof row.id === "string" && typeof row.title === "string") titles.set(row.id, clipTitle(row.title));
          }
        } catch {
        }
      }
      let cursorTime = hasV2Messages ? legacyWatermark : watermark;
      let cursorId = hasV2Messages ? legacyLastId : lastId;
      const statement = db.prepare(
        `SELECT id, session_id, time_created, time_updated, data FROM message
         WHERE time_updated > ? OR (time_updated = ? AND id > ?)
         ORDER BY time_updated ASC, id ASC LIMIT ${BATCH_SIZE}`
      );
      let maxTime = cursorTime;
      let maxId = cursorId;
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        const rows = statement.all(cursorTime, cursorTime, cursorId);
        if (rows.length === 0) break;
        for (const row of rows) {
          const id = typeof row.id === "string" ? row.id : "";
          const updated = num(row.time_updated);
          if (updated > maxTime || updated === maxTime && id > maxId) {
            maxTime = updated;
            maxId = id;
          }
          const data = parseData(row.data);
          if (!data) continue;
          const call = parseCall(row, data, false, now);
          if (!call) continue;
          if (!call.complete) {
            if (updated > 0 && (call.input + call.output + call.reasoning + call.cacheRead + call.cacheWrite > 0 || call.cost > 0)) {
              if (holdLegacy === null || updated < holdLegacy) holdLegacy = updated;
            }
            continue;
          }
          call.title = titles.get(call.session);
          countCall(state, call, seen, seenOrder);
        }
        cursorTime = maxTime;
        cursorId = maxId;
        if (rows.length < BATCH_SIZE) break;
      }
      if (hasV2Messages) {
        legacyWatermark = maxTime;
        legacyLastId = maxId;
      } else {
        watermark = maxTime;
        lastId = maxId;
        legacyWatermark = watermark;
        legacyLastId = lastId;
      }
    }
    if (hasV2Messages) {
      let cursorTime = watermark;
      let cursorId = lastId;
      const modelCache = /* @__PURE__ */ new Map();
      const statement = db.prepare(
        hasV2Sessions ? `SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data, m.type AS message_type,
                    s.title AS session_title, s.directory AS session_directory,
                    s.model AS session_model, p.worktree AS project_worktree
             FROM session_message m
             LEFT JOIN session_v2 s ON s.id = m.session_id
             LEFT JOIN project p ON p.id = s.project_id
             WHERE (m.time_updated > ? OR (m.time_updated = ? AND m.id > ?))
               AND m.type IN ('assistant', 'compaction')
             ORDER BY m.time_updated ASC, m.id ASC LIMIT ${BATCH_SIZE}` : `SELECT m.id, m.session_id, m.time_created, m.time_updated, m.data, m.type AS message_type
             FROM session_message m
             WHERE (m.time_updated > ? OR (m.time_updated = ? AND m.id > ?))
               AND m.type IN ('assistant', 'compaction')
             ORDER BY m.time_updated ASC, m.id ASC LIMIT ${BATCH_SIZE}`
      );
      let maxTime = cursorTime;
      let maxId = cursorId;
      for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
        const rows = statement.all(cursorTime, cursorTime, cursorId);
        if (rows.length === 0) break;
        for (const row of rows) {
          const id = typeof row.id === "string" ? row.id : "";
          const updated = num(row.time_updated);
          if (updated > maxTime || updated === maxTime && id > maxId) {
            maxTime = updated;
            maxId = id;
          }
          const data = parseData(row.data);
          if (!data) continue;
          const call = parseCall(row, data, true, now);
          if (!call) continue;
          if (!call.complete) {
            if (updated > 0 && (call.input + call.output + call.reasoning + call.cacheRead + call.cacheWrite > 0 || call.cost > 0)) {
              if (holdWatermark === null || updated < holdWatermark) holdWatermark = updated;
            }
            continue;
          }
          if (row.session_title) call.title = clipTitle(row.session_title);
          call.project = projectPath(data, row.session_directory, row.project_worktree);
          if (call.model === "unknown") {
            if (!modelCache.has(call.session)) modelCache.set(call.session, modelId({}, row.session_model));
            call.model = modelCache.get(call.session) || "unknown";
          }
          countCall(state, call, seen, seenOrder);
        }
        cursorTime = maxTime;
        cursorId = maxId;
        if (rows.length < BATCH_SIZE) break;
      }
      watermark = maxTime;
      lastId = maxId;
    }
    if (holdWatermark !== null) {
      watermark = Math.max(0, holdWatermark - 1);
      lastId = "";
    }
    if (holdLegacy !== null) {
      if (hasV2Messages) {
        legacyWatermark = Math.max(0, holdLegacy - 1);
        legacyLastId = "";
      } else {
        watermark = Math.max(0, holdLegacy - 1);
        lastId = "";
      }
    }
    if (!hasV1Messages) {
      legacyWatermark = watermark;
      legacyLastId = lastId;
    }
    state.opencode.watermark = watermark;
    state.opencode.lastId = lastId;
    state.opencode.legacyWatermark = legacyWatermark;
    state.opencode.legacyLastId = legacyLastId;
    state.opencode.seen = seenOrder.length > SEEN_LIMIT ? seenOrder.slice(-SEEN_LIMIT) : seenOrder;
  } finally {
    db == null ? void 0 : db.close();
  }
}

// server/scan/pi.ts
var import_node_os5 = require("os");
var import_node_path8 = require("path");

// server/scan/pi-dedup.ts
var PI_SEEN_LIMIT = 4e5;
var seenCache = /* @__PURE__ */ new WeakMap();
function currentLedgerOf(state) {
  const cached = seenCache.get(state);
  if ((cached == null ? void 0 : cached.keys) === state.pi.seen) return cached;
  const keys = state.pi.seen;
  const seen = new Set(keys);
  const ledger = { keys, seen };
  seenCache.set(state, ledger);
  return ledger;
}
function piDedupOf(state) {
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
    }
  };
}

// server/scan/pi.ts
var PI = "pi";
function piRoots(env = process.env) {
  var _a, _b;
  const home = (0, import_node_os5.homedir)();
  const roots = [];
  const sessionDir = (_a = env.PI_CODING_AGENT_SESSION_DIR) == null ? void 0 : _a.trim();
  if (sessionDir) roots.push(sessionDir);
  const agentDir = ((_b = env.PI_CODING_AGENT_DIR) == null ? void 0 : _b.trim()) || (0, import_node_path8.join)(home, ".pi", "agent");
  roots.push((0, import_node_path8.join)(agentDir, "sessions"));
  return [...new Set(roots)];
}
async function scanPiFile(state, path) {
  const previousState = state.files[path];
  const fileBuckets = (previousState == null ? void 0 : previousState.buckets) ? { ...previousState.buckets } : {};
  const fileSessions = (previousState == null ? void 0 : previousState.sessions) ? { ...previousState.sessions } : {};
  let project = (previousState == null ? void 0 : previousState.project) ?? "";
  let title = (previousState == null ? void 0 : previousState.sessionTitle) ?? "";
  const base = path.split("/").pop() ?? "";
  const underscore = base.lastIndexOf("_");
  const session = (underscore >= 0 ? base.slice(underscore + 1) : base).replace(/\.jsonl$/, "");
  const ledger = piDedupOf(state);
  const result = await forEachNewLine(path, (previousState == null ? void 0 : previousState.offset) ?? 0, (line) => {
    var _a, _b;
    if (line.includes('"role":"user"')) {
      try {
        const entry2 = JSON.parse(line);
        const raw = (entry2 == null ? void 0 : entry2.type) === "message" && ((_a = entry2.message) == null ? void 0 : _a.role) === "user" ? firstMessageText(entry2.message.content) : "";
        const text = raw && !MACHINE_LABEL.test(raw.trim()) ? clipTitle(raw) : "";
        if (text && !title) title = text;
      } catch {
      }
    }
    if (!project && line.includes('"type":"session"')) {
      try {
        const entry2 = JSON.parse(line);
        if (typeof (entry2 == null ? void 0 : entry2.cwd) === "string") project = entry2.cwd;
      } catch {
      }
      return;
    }
    if (!line.includes('"usage"') || !line.includes('"assistant"')) return;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    if ((entry == null ? void 0 : entry.type) !== "message") return;
    const message = entry.message;
    if (!message || typeof message !== "object" || message.role !== "assistant") return;
    const usage = message.usage;
    if (!usage || typeof usage !== "object") return;
    const ts = Date.parse(entry.timestamp);
    if (!Number.isFinite(ts)) return;
    if (!ledger.claim(entry.id, entry.timestamp)) return;
    const cost = typeof ((_b = usage.cost) == null ? void 0 : _b.total) === "number" && usage.cost.total > 0 ? usage.cost.total : 0;
    const model = typeof message.model === "string" && message.model ? message.model : "unknown";
    const input = num(usage.input);
    const output = num(usage.output);
    const cacheRead = num(usage.cacheRead);
    const cacheWrite = num(usage.cacheWrite);
    const reasoning = num(usage.reasoning);
    recordFileBucket(state, fileBuckets, localHourKey(ts), PI, model, project, {
      r: 1,
      i: input,
      o: output,
      cr: cacheRead,
      cw: cacheWrite,
      rz: reasoning,
      cost
    });
    recordFileSession(state, fileSessions, PI, session, {
      t: ts,
      r: 1,
      p: project,
      model,
      title: title || void 0,
      i: input,
      o: output,
      cr: cacheRead,
      cw: cacheWrite,
      rz: reasoning,
      cost
    });
    recordCall(state, PI, {
      t: ts,
      m: model,
      p: project,
      s: session,
      i: input,
      o: output,
      cr: cacheRead,
      cw: cacheWrite,
      rz: reasoning,
      cost,
      credits: 0,
      f: path
    });
  });
  if (!result) return;
  ledger.trim();
  const ledgerFrom0 = !previousState || previousState.offset === 0 || Boolean(previousState.ledgerFrom0);
  const fileState = { offset: result.offset, size: result.size, mtimeMs: result.mtimeMs, project, sessionTitle: title || void 0 };
  if (ledgerFrom0) fileState.ledgerFrom0 = true;
  if (Object.keys(fileBuckets).length > 0) fileState.buckets = fileBuckets;
  if (Object.keys(fileSessions).length > 0) fileState.sessions = fileSessions;
  state.files[path] = fileState;
}

// server/scan/agy.ts
var import_promises2 = require("fs/promises");
var import_node_os6 = require("os");
var import_node_path9 = require("path");
var import_node_timers = require("timers");
var import_node_url = require("url");
var AGY = "agy";
var DATABASE_NAME = /^([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.db$/i;
var PLANNER_RESPONSE = 15;
function readVarint(bytes, offset) {
  let value = 0;
  for (let shift = 0; shift < 70 && offset < bytes.length; shift += 7) {
    const byte = bytes[offset++];
    value += (byte & 127) * 2 ** shift;
    if (byte < 128) return [value, offset];
  }
  return null;
}
function readFields(value, wanted) {
  const fields = /* @__PURE__ */ new Map();
  if (!(value instanceof Uint8Array)) return fields;
  let offset = 0;
  while (offset < value.length) {
    const tag = readVarint(value, offset);
    if (!tag || tag[0] < 8 || tag[0] > 4294967295) return /* @__PURE__ */ new Map();
    const [key, start] = tag;
    const field = key >>> 3;
    const type = key & 7;
    if (type === 0 || type === 2) {
      const item = readVarint(value, start);
      if (!item) return /* @__PURE__ */ new Map();
      const [number, next] = item;
      offset = type === 0 ? next : next + number;
      if (offset > value.length) return /* @__PURE__ */ new Map();
      if (wanted.includes(field)) {
        fields.set(field, type === 0 ? number : value.subarray(next, offset));
      }
    } else if (type === 1 || type === 5) {
      offset = start + (type === 1 ? 8 : 4);
      if (offset > value.length) return /* @__PURE__ */ new Map();
    } else {
      return /* @__PURE__ */ new Map();
    }
  }
  return fields;
}
function count(fields, field) {
  const value = fields.get(field);
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}
function readCreatedAt(metadata) {
  const timestamp = readFields(readFields(metadata, [1]).get(1), [1, 2]);
  const seconds = count(timestamp, 1);
  const nanos = count(timestamp, 2);
  return seconds > 0 && seconds <= 253402300799 && nanos < 1e9 ? { seconds, nanos } : null;
}
function readGeneration(blob) {
  var _a;
  const generation = readFields(blob, [1, 2]);
  const steps = generation.get(2);
  const firstStep = steps instanceof Uint8Array ? (_a = readVarint(steps, 0)) == null ? void 0 : _a[0] : steps;
  if (firstStep === void 0 || !Number.isSafeInteger(firstStep)) return null;
  const result = readFields(generation.get(1), [4, 19]);
  const usage = readFields(result.get(4), [2, 3, 4, 5, 9]);
  const tokens = {
    i: count(usage, 2),
    o: count(usage, 3),
    cw: count(usage, 4),
    cr: count(usage, 5),
    rz: count(usage, 9)
  };
  if (tokens.i + tokens.o + tokens.cw + tokens.cr === 0) return null;
  const name = result.get(19);
  const decoded = name instanceof Uint8Array && name.length <= 128 ? Buffer.from(name).toString("utf8") : "";
  const model = /^[a-z0-9][a-z0-9_.:/-]*$/i.test(decoded) ? decoded : "unknown";
  return { firstStep, model, tokens };
}
function readProjects(sqlite, root) {
  const projects = /* @__PURE__ */ new Map();
  let db;
  try {
    db = new sqlite.DatabaseSync((0, import_node_path9.join)(root, "conversation_summaries.db"), { readOnly: true });
    const rows = db.prepare("SELECT conversation_id, workspace_uris FROM conversation_summaries").all();
    for (const row of rows) {
      let uris;
      try {
        uris = JSON.parse(row.workspace_uris);
      } catch {
        continue;
      }
      if (!Array.isArray(uris)) continue;
      for (const uri of uris) {
        if (typeof uri !== "string" || !uri.startsWith("file:")) continue;
        try {
          const project = (0, import_node_url.fileURLToPath)(uri);
          if (project === "/" || /^[a-z]:[\\/]$/i.test(project) || project.includes("")) continue;
          projects.set(row.conversation_id, project);
          break;
        } catch {
        }
      }
    }
  } catch {
  } finally {
    db == null ? void 0 : db.close();
  }
  return projects;
}
function readConversation(sqlite, file, sid, project, replayed) {
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    db.exec("BEGIN");
    const steps = db.prepare("SELECT idx, metadata FROM steps WHERE step_type = ?").all(PLANNER_RESPONSE);
    const times = /* @__PURE__ */ new Map();
    for (const row of steps) times.set(row.idx, readCreatedAt(row.metadata));
    const calls = [];
    const keys = [];
    const generations = db.prepare("SELECT data FROM gen_metadata ORDER BY idx").all();
    for (const row of generations) {
      const generation = readGeneration(row.data);
      if (!generation) continue;
      const created = times.get(generation.firstStep);
      if (!created) continue;
      const { model, tokens } = generation;
      const key = JSON.stringify([created.seconds, created.nanos, model, tokens.i, tokens.o, tokens.cr, tokens.cw, tokens.rz]);
      if (replayed.has(key)) continue;
      replayed.add(key);
      keys.push(key);
      const t = created.seconds * 1e3 + Math.floor(created.nanos / 1e6);
      calls.push({ t, m: model, p: project, s: sid, ...tokens, cost: 0, credits: 0 });
    }
    return { calls, keys };
  } finally {
    db.close();
  }
}
function isUnsupportedDatabase(error) {
  if (!(error instanceof Error) || !("errcode" in error)) return false;
  const code = typeof error.errcode === "number" ? error.errcode & 255 : 0;
  return code === 11 || code === 26 || code === 1 && /no such (?:table|column):/i.test(error.message);
}
async function scanAgy(state, shouldStop, root = (0, import_node_path9.join)((0, import_node_os6.homedir)(), ".gemini", "antigravity-cli"), options) {
  var _a, _b, _c;
  const directory = (0, import_node_path9.join)(root, "conversations");
  const entries = await (0, import_promises2.readdir)(directory, { withFileTypes: true }).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!entries) {
    (_a = state.recent)[AGY] ?? (_a[AGY] = []);
    return;
  }
  const sqlite = await loadSqlite();
  if (!sqlite) {
    console.warn("[agent-usage] agy skipped: node:sqlite unavailable (needs Node >= 22.5)");
    (_b = state.recent)[AGY] ?? (_b[AGY] = []);
    return;
  }
  const projects = readProjects(sqlite, root);
  const freshBySid = /* @__PURE__ */ new Map();
  const presentOnDisk = /* @__PURE__ */ new Set();
  const unreadableOnDisk = /* @__PURE__ */ new Set();
  const replayed = /* @__PURE__ */ new Set();
  const dbEntries = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const sid = (_c = DATABASE_NAME.exec(entry.name)) == null ? void 0 : _c[1];
    if (!sid || !entry.isFile()) continue;
    dbEntries.push({ sid, name: entry.name });
  }
  const diskSids = new Set(dbEntries.map((item) => item.sid));
  for (const [sid, archived] of Object.entries(state.agy ?? {})) {
    if (diskSids.has(sid) || !archived.keys) continue;
    for (const key of archived.keys) replayed.add(key);
  }
  let recent = [];
  let read = 0;
  let skipped = 0;
  for (const { sid, name } of dbEntries) {
    await new Promise((resolve3) => (0, import_node_timers.setImmediate)(resolve3));
    if (shouldStop()) return;
    const project = projects.get(sid) ?? "";
    const file = (0, import_node_path9.join)(directory, name);
    let parsed;
    try {
      parsed = readConversation(sqlite, file, sid, project, replayed);
    } catch (error) {
      const present = await (0, import_promises2.stat)(file).then(() => true, (failure) => failure.code !== "ENOENT");
      if (!present) continue;
      if (!isUnsupportedDatabase(error)) throw error;
      presentOnDisk.add(sid);
      unreadableOnDisk.add(sid);
      skipped += 1;
      continue;
    }
    read += 1;
    presentOnDisk.add(sid);
    const { calls, keys } = parsed;
    if (calls.length) {
      const convBuckets = {};
      const convSessions = {};
      for (const call of calls) {
        const delta = { ...call, r: 1, model: call.m };
        addBucket(convBuckets, localHourKey(call.t), AGY, call.m, project, delta);
        applySession(convSessions, AGY, sid, delta);
      }
      const session = convSessions[`${AGY}${sid}`];
      const conv = session ? { buckets: convBuckets, session } : { buckets: convBuckets };
      if (keys.length > 0) conv.keys = keys;
      freshBySid.set(sid, conv);
      recent = recent.concat(calls).sort((a, b) => a.t - b.t).slice(-MAX_RECENT_PER_AGENT);
    }
  }
  if (skipped) {
    console.warn(`[agent-usage] agy skipped ${skipped} corrupt or incompatible conversation database(s)`);
    if (!read) return;
  }
  const nextAgy = {};
  for (const [sid, archived] of Object.entries(state.agy ?? {})) {
    if (!presentOnDisk.has(sid)) {
      nextAgy[sid] = { ...archived, archived: true };
    } else if (unreadableOnDisk.has(sid)) {
      const kept = archived.session ? { buckets: archived.buckets, session: archived.session } : { buckets: archived.buckets };
      if (archived.keys && archived.keys.length > 0) kept.keys = archived.keys;
      nextAgy[sid] = kept;
    }
  }
  for (const [sid, fresh] of freshBySid) {
    nextAgy[sid] = fresh;
  }
  for (const key of Object.keys(state.buckets)) {
    if (key.split("", 2)[1] === AGY) delete state.buckets[key];
  }
  for (const key of Object.keys(state.sessions)) {
    if (key.startsWith(AGY + "")) delete state.sessions[key];
  }
  for (const [sid, conv] of Object.entries(nextAgy)) {
    mergeBuckets(state.buckets, conv.buckets, 1);
    if (conv.session) mergeSessionEntry(state.sessions, `${AGY}${sid}`, conv.session, 1);
  }
  if (Object.keys(nextAgy).length > 0) state.agy = nextAgy;
  else delete state.agy;
  const retentionDays = (options == null ? void 0 : options.archiveRetentionDays) ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
  pruneArchivedHistory(state, retentionDays, (options == null ? void 0 : options.now) ?? Date.now());
  if (recent.length > 0 || state.recent[AGY] === void 0) {
    state.recent[AGY] = recent;
  }
}

// server/scan/scanner.ts
async function scanAll(state, callbacks, enabledHarnesses, options) {
  const on = (id) => !enabledHarnesses || enabledHarnesses.has(id);
  const retentionDays = (options == null ? void 0 : options.archiveRetentionDays) ?? DEFAULT_ARCHIVE_RETENTION_DAYS;
  const now = (options == null ? void 0 : options.now) ?? Date.now();
  const [claudeFiles, piFiles, codexFiles, codebuddyFiles] = await Promise.all([
    collectRoots(claudeRoots()),
    collectRoots(piRoots()),
    collectRoots(codexRoots()),
    collectRoots(codebuddyRoots())
  ]);
  await reconcileTrackedFiles(state, new Set(piFiles), [
    ...on("claude") ? claudeFiles : [],
    ...on("codex") ? codexFiles : [],
    ...on("codebuddy") ? codebuddyFiles : []
  ]);
  const total = (on("claude") ? claudeFiles.length : 0) + (on("pi") ? piFiles.length : 0) + (on("codex") ? codexFiles.length : 0) + (on("codebuddy") ? codebuddyFiles.length : 0) + (on("opencode") ? 1 : 0) + (on(AGY) ? 1 : 0);
  let done = 0;
  let checkpointAt = Date.now();
  callbacks.onProgress(done, total);
  const tick = async () => {
    done += 1;
    callbacks.onProgress(done, total);
    const nowTick = Date.now();
    if (nowTick - checkpointAt > 5e3) {
      checkpointAt = nowTick;
      await callbacks.onCheckpoint();
    }
  };
  const run = async (files, scanOne) => {
    for (const file of files) {
      if (callbacks.shouldStop()) return false;
      try {
        await scanOne(state, file);
      } catch (error) {
        console.error("[agent-usage] scan failed for", file, error);
      }
      await tick();
    }
    return true;
  };
  if (on("claude") && !await run(claudeFiles, scanClaudeFile)) return;
  if (on("pi") && !await run(piFiles, scanPiFile)) return;
  if (on("codebuddy") && !await run(codebuddyFiles, scanCodebuddyFile)) return;
  if (on("opencode")) {
    if (callbacks.shouldStop()) return;
    try {
      await scanOpencode(state);
    } catch (error) {
      console.error("[agent-usage] opencode scan failed", error);
    }
    await tick();
  }
  if (on("codex") && !await run(codexFiles, scanCodexFile)) return;
  if (on(AGY)) {
    if (callbacks.shouldStop()) return;
    try {
      await scanAgy(state, callbacks.shouldStop, void 0, { archiveRetentionDays: retentionDays, now });
    } catch {
      console.warn("[agent-usage] agy scan could not read the local conversation databases");
    }
    if (callbacks.shouldStop()) return;
    await tick();
  }
  if (callbacks.shouldStop()) return;
  pruneArchivedHistory(state, retentionDays, now);
  await callbacks.onCheckpoint();
}
async function collectRoots(roots) {
  const seen = /* @__PURE__ */ new Set();
  for (const root of roots) {
    for (const file of await listJsonlFiles(root)) seen.add(file);
  }
  return [...seen].sort();
}
async function reconcileTrackedFiles(state, piFiles, reappearingCandidates = []) {
  var _a;
  let needsLegacyReset = false;
  for (const [path, file] of Object.entries(state.files)) {
    if (!file) {
      delete state.files[path];
      continue;
    }
    try {
      const info = await (0, import_promises3.stat)(path);
      if (file.offset > 0 && info.isFile() && info.size < file.offset) {
        const hasCompleteLedger = Boolean(file.ledgerFrom0);
        if (hasCompleteLedger && !piFiles.has(path)) {
          console.warn("[agent-usage] log file shrank; rescanning file surgically without dropping archive");
          revokeFileContribution(state, file, path);
          delete state.files[path];
        } else {
          needsLegacyReset = true;
        }
      }
    } catch (error) {
      const code = error == null ? void 0 : error.code;
      if (code === "ENOENT") {
        archiveFileContribution(state, file, path);
        delete state.files[path];
      }
    }
  }
  if ((_a = state.archive) == null ? void 0 : _a.files) {
    for (const path of reappearingCandidates) {
      if (state.files[path] || !state.archive.files[path]) continue;
      if (revokeArchivedFile(state, path) === "legacy_reset") {
        needsLegacyReset = true;
      }
    }
  }
  if (needsLegacyReset) {
    console.warn("[agent-usage] legacy log file shrank; resetting active counters while preserving archive");
    resetCountersPreservingArchive(state);
  }
}
function resetCountersPreservingArchive(state) {
  state.buckets = {};
  state.sessions = {};
  state.files = {};
  state.recent = {};
  state.opencode = { watermark: 0, lastId: "" };
  state.pi = { seen: [] };
  if (state.archive) {
    mergeBuckets(state.buckets, state.archive.buckets, 1);
    for (const [key, entry] of Object.entries(state.archive.sessions)) {
      mergeSessionEntry(state.sessions, key, entry, 1);
    }
  }
  if (state.agy) {
    for (const [sid, conv] of Object.entries(state.agy)) {
      mergeBuckets(state.buckets, conv.buckets, 1);
      if (conv.session) mergeSessionEntry(state.sessions, `${AGY}${sid}`, conv.session, 1);
    }
  }
}

// server/remote/collector.ts
function argValue(args, name) {
  const index = args.indexOf(name);
  return index >= 0 && index + 1 < args.length ? args[index + 1] ?? null : null;
}
function parseRetentionDays(args) {
  const raw = argValue(args, "--archive-retention-days");
  if (raw === null) return DEFAULT_ARCHIVE_RETENTION_DAYS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.min(3650, Math.round(value)) : DEFAULT_ARCHIVE_RETENTION_DAYS;
}
function resolveCacheDir(args) {
  const raw = argValue(args, "--cache-dir");
  if (raw === null) return (0, import_node_path10.join)((0, import_node_os7.homedir)(), ".cache", "agent-usage-plugin");
  const expanded = raw === "~" ? (0, import_node_os7.homedir)() : raw.startsWith("~/") ? (0, import_node_path10.join)((0, import_node_os7.homedir)(), raw.slice(2)) : raw;
  if (!(0, import_node_path10.isAbsolute)(expanded)) throw new StorageError("path");
  return (0, import_node_path10.resolve)(expanded);
}
function parseOp(args) {
  const raw = argValue(args, "--op");
  if (raw === null) return null;
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(raw)) throw new StorageError("remote");
  return raw;
}
function exportRecent(recent) {
  const out = {};
  for (const [harness, list] of Object.entries(recent)) {
    out[harness] = list.map(({ f: _file, ...rest }) => rest);
  }
  return out;
}
async function verifyOnly(cacheDir) {
  const inspection = inspectStore(cacheDir, "remote");
  const info = verifyInfoFromInspection(inspection);
  process.stdout.write(
    JSON.stringify({
      v: 1,
      verify: true,
      targetId: info.targetId,
      verified: info.verified,
      hasState: info.hasState,
      fresh: info.fresh,
      version: inspection.version,
      generation: info.generation,
      seq: info.seq,
      lastOp: info.lastOp,
      stateBytes: info.stateBytes,
      stateSha256: info.stateSha256,
      pending: info.pending,
      error: info.errorCode
    })
  );
}
async function main() {
  const args = process.argv.slice(2);
  const cacheDir = resolveCacheDir(args);
  if (args.includes("--verify-only")) {
    await verifyOnly(cacheDir);
    return;
  }
  const archiveRetentionDays = parseRetentionDays(args);
  const op = parseOp(args);
  const freshRequested = args.includes("--fresh");
  const fencePath = argValue(args, "--fence");
  const fence = fencePath ? acquireWriteFence(cacheDir, fencePath) : void 0;
  const opened = await openStateStore(cacheDir, { kind: "remote", fence, adoptWithoutFence: true });
  const store = opened.store;
  try {
    if (freshRequested && !opened.fresh) {
      throw new StorageError("fresh");
    }
    if (opened.mode !== "read-write" || !store.writable() || !opened.state) {
      throw opened.error ?? new StorageError("fence");
    }
    const state = opened.state;
    let lastLog = 0;
    await scanAll(
      state,
      {
        shouldStop: () => false,
        onProgress: (done, total) => {
          const now = Date.now();
          if (now - lastLog > 3e3 || done === total) {
            lastLog = now;
            process.stderr.write(`progress ${done}/${total}
`);
          }
        },
        onCheckpoint: async () => {
          await store.commit({ stateJson: JSON.stringify(state), op });
        }
      },
      void 0,
      { archiveRetentionDays }
    );
    state.meta.lastScanAt = Date.now();
    state.meta.scanError = null;
    const commit = await store.commit({ stateJson: JSON.stringify(state), op });
    const projection = {
      v: 2,
      generatedAt: Date.now(),
      node: process.version,
      buckets: state.buckets,
      sessions: state.sessions,
      recent: exportRecent(state.recent),
      commit: {
        generation: commit.generation,
        seq: commit.seq,
        batchId: commit.batchId,
        op: commit.op,
        stateBytes: commit.stateBytes,
        stateSha256: commit.stateSha256,
        targetId: remoteTargetIdOf(store.dir)
      }
    };
    await store.close();
    process.stdout.write(JSON.stringify(projection));
    process.stderr.write(`agent-usage collector: done, ${Object.keys(state.buckets).length} buckets
`);
  } catch (error) {
    await store.close().catch(() => {
    });
    throw error;
  }
}
void main().catch((error) => {
  const code = error instanceof StorageError ? error.code : "failed";
  process.stderr.write(`agent-usage collector failed: ${code}
`);
  process.exitCode = 1;
});
