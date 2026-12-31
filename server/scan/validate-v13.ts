import type { ScanState } from "./state";

type PlainObject = Record<string, unknown>;

const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const USAGE_BUCKET_REQUIRED = ["r", "i", "o", "cr", "cw", "rz", "cost", "credits"];
const USAGE_BUCKET_OPTIONAL = ["bt"];
const SESSION_REQUIRED = ["s", "e", "r", "i", "o", "cr", "cw", "rz", "cost", "credits", "p"];
const SESSION_OPTIONAL = ["title", "models", "bt"];
const CALL_RECORD_REQUIRED = ["t", "m", "p", "s", "i", "o", "cr", "cw", "rz", "cost", "credits"];
const CALL_RECORD_OPTIONAL = ["id", "f"];
const RECENT_CONTRIBUTION_REQUIRED = ["id", "d", "m", "p", "i", "o", "cr", "cw", "rz"];
const FILE_REQUIRED = ["offset", "size", "mtimeMs"];
const FILE_OPTIONAL = [
  "project",
  "model",
  "session",
  "sessionTitle",
  "codexFork",
  "totals",
  "recent",
  "buckets",
  "sessions",
  "ledgerFrom0",
];
const CODEX_FORK_REQUIRED = ["forked", "point", "baselineDone", "firstTs"];
const ARCHIVE_FILE_OPTIONAL = ["buckets", "sessions", "ledgerFrom0"];
const AGY_REQUIRED = ["buckets"];
const AGY_OPTIONAL = ["session", "keys", "archived"];
const HOST_REQUIRED = [
  "target",
  "buckets",
  "recent",
  "sessions",
  "lastPullAt",
  "lastAttemptAt",
  "lastError",
  "node",
  "generatedAt",
];
const OPENCODE_REQUIRED = ["watermark", "lastId"];
const OPENCODE_OPTIONAL = ["legacyWatermark", "legacyLastId", "seen"];
const META_REQUIRED = ["lastScanAt", "scanError"];
const STATE_REQUIRED = [
  "version",
  "buckets",
  "sessions",
  "files",
  "recent",
  "opencode",
  "pi",
  "hosts",
  "meta",
];
const STATE_OPTIONAL = ["archive", "agy"];

function invalid(where: string): never {
  throw new Error(`invalid v13 state: ${where}`);
}

function isPlainObject(value: unknown): value is PlainObject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireObject(value: unknown, where: string): PlainObject {
  if (!isPlainObject(value)) invalid(where);
  return value;
}

function hasField(object: PlainObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(object, key) && object[key] !== undefined;
}

function checkKeys(
  object: PlainObject,
  required: readonly string[],
  optional: readonly string[],
  where: string,
): void {
  for (const key of Object.keys(object)) {
    if (object[key] === undefined) continue;
    if (!required.includes(key) && !optional.includes(key)) invalid(`${where} has unexpected field`);
  }
  for (const key of required) {
    if (!hasField(object, key)) invalid(`${where}.${key} is missing`);
  }
}

function requireNumber(value: unknown, where: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) invalid(where);
}

function requireNonNegativeSafeInteger(value: unknown, where: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) invalid(where);
  return value;
}

function requireString(value: unknown, where: string): void {
  if (typeof value !== "string") invalid(where);
}

function requireBoolean(value: unknown, where: string): void {
  if (typeof value !== "boolean") invalid(where);
}

function requireNullableNumber(value: unknown, where: string): void {
  if (value !== null) requireNumber(value, where);
}

function requireNullableString(value: unknown, where: string): void {
  if (value !== null) requireString(value, where);
}

function requireStringArray(value: unknown, where: string): void {
  if (!Array.isArray(value)) invalid(where);
  for (const item of value) requireString(item, where);
}

function checkBucketKey(key: string, where: string): void {
  const parts = key.split("\u0001");
  if (parts.length !== 4 || !isValidHourKey(parts[0] ?? "") || !parts[1]) invalid(`${where} has invalid key`);
}

function isValidHourKey(value: string): boolean {
  if (value.length !== 13) return false;
  if (value.charCodeAt(4) !== 45 || value.charCodeAt(7) !== 45 || value.charCodeAt(10) !== 84) return false;
  const year = digits(value, 0, 4);
  const month = digits(value, 5, 2);
  const day = digits(value, 8, 2);
  const hour = digits(value, 11, 2);
  if (year < 0 || month < 1 || month > 12 || day < 1 || hour < 0 || hour > 23) return false;
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const daysInMonth = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1]!;
  return day <= daysInMonth;
}

function digits(value: string, start: number, length: number): number {
  let parsed = 0;
  for (let index = start; index < start + length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 48 || code > 57) return -1;
    parsed = parsed * 10 + code - 48;
  }
  return parsed;
}

function checkSessionKey(key: string, where: string): void {
  const separator = key.indexOf("\u0001");
  if (separator <= 0 || separator === key.length - 1) invalid(`${where} has invalid key`);
}

function checkNonEmptyKey(key: string, where: string): void {
  if (!key) invalid(`${where} has invalid key`);
}

function checkTokenTuple(value: unknown, where: string): void {
  if (!Array.isArray(value) || value.length !== 4) invalid(where);
  for (const item of value) requireNumber(item, where);
}

function checkBucketMap(value: unknown, where: string): void {
  const buckets = requireObject(value, where);
  for (const key of Object.keys(buckets)) {
    checkBucketKey(key, where);
    const bucket = requireObject(buckets[key], `${where} entry`);
    checkKeys(bucket, USAGE_BUCKET_REQUIRED, USAGE_BUCKET_OPTIONAL, `${where} entry`);
    for (const field of USAGE_BUCKET_REQUIRED) requireNumber(bucket[field], `${where} entry.${field}`);
    if (hasField(bucket, "bt")) checkTokenTuple(bucket.bt, `${where} entry.bt`);
  }
}

function checkSessionModels(value: unknown, where: string): void {
  const models = requireObject(value, where);
  for (const key of Object.keys(models)) {
    checkNonEmptyKey(key, where);
    checkTokenTuple(models[key], `${where} entry`);
  }
}

function checkSessionEntry(value: unknown, where: string): void {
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

function checkSessionMap(value: unknown, where: string): void {
  const sessions = requireObject(value, where);
  for (const key of Object.keys(sessions)) {
    checkSessionKey(key, where);
    checkSessionEntry(sessions[key], `${where} entry`);
  }
}

function checkRecentContribution(value: unknown, where: string): void {
  const entry = requireObject(value, where);
  checkKeys(entry, RECENT_CONTRIBUTION_REQUIRED, [], where);
  for (const field of ["id", "d", "m", "p"]) requireString(entry[field], `${where}.${field}`);
  for (const field of ["i", "o", "cr", "cw", "rz"]) requireNumber(entry[field], `${where}.${field}`);
}

function checkCallRecord(value: unknown, where: string): void {
  const record = requireObject(value, where);
  checkKeys(record, CALL_RECORD_REQUIRED, CALL_RECORD_OPTIONAL, where);
  for (const field of ["m", "p", "s"]) requireString(record[field], `${where}.${field}`);
  for (const field of ["t", "i", "o", "cr", "cw", "rz", "cost", "credits"]) {
    requireNumber(record[field], `${where}.${field}`);
  }
  if (hasField(record, "id")) requireString(record.id, `${where}.id`);
  if (hasField(record, "f")) requireString(record.f, `${where}.f`);
}

function checkRecentMap(value: unknown, where: string): void {
  const recent = requireObject(value, where);
  for (const harness of Object.keys(recent)) {
    checkNonEmptyKey(harness, where);
    const list = recent[harness];
    if (!Array.isArray(list)) invalid(`${where} entry`);
    for (const record of list) checkCallRecord(record, `${where} entry`);
  }
}

function checkCodexFork(value: unknown, where: string): void {
  const fork = requireObject(value, where);
  checkKeys(fork, CODEX_FORK_REQUIRED, [], where);
  requireBoolean(fork.forked, `${where}.forked`);
  requireNullableNumber(fork.point, `${where}.point`);
  requireBoolean(fork.baselineDone, `${where}.baselineDone`);
  requireNullableNumber(fork.firstTs, `${where}.firstTs`);
}

function checkFileState(value: unknown, where: string): void {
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

function checkFilesMap(value: unknown, where: string): void {
  const files = requireObject(value, where);
  for (const path of Object.keys(files)) {
    checkNonEmptyKey(path, where);
    checkFileState(files[path], `${where} entry`);
  }
}

function checkArchiveFile(value: unknown, where: string): void {
  const entry = requireObject(value, where);
  checkKeys(entry, [], ARCHIVE_FILE_OPTIONAL, where);
  if (!hasField(entry, "buckets") && !hasField(entry, "sessions")) invalid(`${where} is empty`);
  if (hasField(entry, "buckets")) checkBucketMap(entry.buckets, `${where}.buckets`);
  if (hasField(entry, "sessions")) checkSessionMap(entry.sessions, `${where}.sessions`);
  if (hasField(entry, "ledgerFrom0")) requireBoolean(entry.ledgerFrom0, `${where}.ledgerFrom0`);
}

function checkArchive(value: unknown): void {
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

function checkAgy(value: unknown): void {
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

function checkHost(value: unknown): void {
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

function checkHosts(value: unknown): void {
  const hosts = requireObject(value, "hosts");
  for (const name of Object.keys(hosts)) {
    checkNonEmptyKey(name, "hosts");
    checkHost(hosts[name]);
  }
}

function checkOpencode(value: unknown): void {
  const opencode = requireObject(value, "opencode");
  checkKeys(opencode, OPENCODE_REQUIRED, OPENCODE_OPTIONAL, "opencode");
  requireNumber(opencode.watermark, "opencode.watermark");
  requireString(opencode.lastId, "opencode.lastId");
  if (hasField(opencode, "legacyWatermark")) requireNumber(opencode.legacyWatermark, "opencode.legacyWatermark");
  if (hasField(opencode, "legacyLastId")) requireString(opencode.legacyLastId, "opencode.legacyLastId");
  if (hasField(opencode, "seen")) requireStringArray(opencode.seen, "opencode.seen");
}

function checkPi(value: unknown): void {
  const pi = requireObject(value, "pi");
  checkKeys(pi, ["seen"], [], "pi");
  requireStringArray(pi.seen, "pi.seen");
}

function checkMeta(value: unknown): void {
  const meta = requireObject(value, "meta");
  checkKeys(meta, META_REQUIRED, [], "meta");
  requireNullableNumber(meta.lastScanAt, "meta.lastScanAt");
  requireNullableString(meta.scanError, "meta.scanError");
}

/** Validates a v13 ScanState without sanitizing or mutating it. */
export function validateV13(raw: unknown): asserts raw is ScanState {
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
