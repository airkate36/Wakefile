/**
 * Soul version store (v1.4.0): the persistent, versioned layer of an
 * identity's "soul" — user-accepted behavioural principles that sit between
 * identity hard bounds and the persona expression layer.
 *
 * Layout under `<identityDir>/soul/`:
 *   - `active.json`   current state `{schema, version, at, entries}`.
 *   - `history.jsonl` one full snapshot per version, append-only, contiguous
 *                     from version 1; each line adds action/author/reason and
 *                     (for reverts) reverted_from.
 *   - `.lock`         single-writer lock (candidates lock → soul lock order).
 *
 * Writes stage both files as temps and rename them, so a failed write never
 * leaves a torn `active.json` or `history.jsonl`. A read that sees a state /
 * history mismatch is a hard error (`SOUL_STATE_MISMATCH`), never a silent
 * empty result.
 */
import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import { loadIdentity } from "./identity.js";
import { acquireAsyncLock } from "./util/async-lock.js";
import {
  pathExists,
  parseJsonText,
  readUtf8Text,
  stageTextFileAtomic,
  writeTextFileAtomic,
} from "./util/fs.js";

/* ------------------------------------------------------------------ */
/* Paths & constants                                                    */
/* ------------------------------------------------------------------ */

const SOUL_DIRNAME = "soul";
export const SOUL_ACTIVE_FILENAME = "active.json";
export const SOUL_HISTORY_FILENAME = "history.jsonl";
const SOUL_LOCK_FILENAME = ".lock";

const SOUL_LOCK_TIMEOUT_MS = 5000;
const SOUL_LOCK_STALE_MS = 15000;

/** Control characters other than tab / newline are never valid soul text. */
const CONTROL_CHARS_RE = /[\u0000-\u0008\u000B\u000C\u000D\u000E-\u001F\u007F]/u;

function soulDir(identityDir: string): string {
  return path.join(path.resolve(identityDir), SOUL_DIRNAME);
}

function activePath(identityDir: string): string {
  return path.join(soulDir(identityDir), SOUL_ACTIVE_FILENAME);
}

function historyPath(identityDir: string): string {
  return path.join(soulDir(identityDir), SOUL_HISTORY_FILENAME);
}

function lockPath(identityDir: string): string {
  return path.join(soulDir(identityDir), SOUL_LOCK_FILENAME);
}

/* ------------------------------------------------------------------ */
/* Types                                                               */
/* ------------------------------------------------------------------ */

export type SoulAction = "accept" | "revert" | "migrate" | "edit";
export type SoulAuthor = "user" | "legacy";

export interface SoulEntry {
  id: string;
  text: string;
  added_at: string;
  source: string;
  candidate_id?: string;
}

export interface SoulState {
  schema: 1;
  version: number;
  at: string;
  entries: SoulEntry[];
}

export interface SoulHistoryRecord {
  schema: 1;
  version: number;
  at: string;
  entries: SoulEntry[];
  action: SoulAction;
  author: SoulAuthor;
  reason?: string;
  reverted_from?: number;
}

export interface ReadSoulStateResult {
  /** Parsed active state, or null when there is no soul yet. */
  state: SoulState | null;
  /** Legacy `soul/*.md` files (relative to the identity dir), if any. */
  legacyFiles: string[];
}

export interface AppendSoulVersionInput {
  id: string;
  text: string;
  /** Entry source; defaults to "candidate" (the only source in v1.4.0). */
  source?: string;
  candidate_id?: string;
  /** ISO-8601 timestamp for the new version; defaults to now. */
  at?: string;
}

export interface AppendSoulVersionResult {
  state: SoulState;
  /** True when `id` was already present — no new version was written. */
  unchanged: boolean;
}

export interface RevertSoulVersionOptions {
  expectVersion: number;
  reason?: string;
  at?: string;
}

/** Manual maintenance (v1.5.0): user-authored replacement of the whole entry set. */
export interface WriteSoulVersionOptions {
  expectVersion: number;
  entries: SoulEntry[];
  reason?: string;
  at?: string;
}

export interface MigrateLegacySoulOptions {
  /** Preview only: parse + report, write nothing. Default false. */
  dryRun?: boolean;
  /** ISO-8601 timestamp for the generated v1; defaults to now. */
  at?: string;
}

export interface MigrateLegacySoulResult {
  /** Entries newly appended by this migration (missing legacy entries only). */
  entries: SoulEntry[];
  /** Per-skipped-file warnings ("坏头 / 坏时间 / 空正文" files are never guessed). */
  warnings: string[];
  /** Number of legacy `soul/*.md` files skipped as unparseable. */
  skipped: number;
  /** The written state, or null when `dryRun` was requested. */
  state: SoulState | null;
  dryRun: boolean;
  /** True when versioned soul already contains every parseable legacy entry. */
  unchanged?: boolean;
}

/* ------------------------------------------------------------------ */
/* Validation & errors                                                  */
/* ------------------------------------------------------------------ */

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "an array";
  return typeof v === "object" ? "an object" : `${typeof v} ${JSON.stringify(v)}`;
}

function soulStateInvalid(message: string): AgentIdentityError {
  return new AgentIdentityError("SOUL_STATE_INVALID", message);
}

function soulMismatch(message: string): AgentIdentityError {
  return new AgentIdentityError("SOUL_STATE_MISMATCH", message);
}

function soulVersionConflict(expected: number, actual: number): AgentIdentityError {
  return new AgentIdentityError(
    "SOUL_VERSION_CONFLICT",
    `Expected soul version ${expected}, but the current version is ${actual}. Nothing was written.`
  );
}

function isIsoTimestamp(v: unknown): v is string {
  return typeof v === "string" && !Number.isNaN(Date.parse(v));
}

function normalizeReason(reason: unknown): string | undefined {
  if (reason === undefined) return undefined;
  if (typeof reason !== "string") {
    throw soulStateInvalid("reason must be a string.");
  }
  return reason.trim() === "" ? undefined : reason;
}

function validateSoulEntry(v: unknown, where: string): SoulEntry {
  if (!isRecord(v)) {
    throw soulStateInvalid(`${where} must be an object (got ${describe(v)}).`);
  }
  for (const key of Object.keys(v)) {
    if (
      key !== "id" &&
      key !== "text" &&
      key !== "added_at" &&
      key !== "source" &&
      key !== "candidate_id"
    ) {
      throw soulStateInvalid(`${where} has unknown field: ${key}`);
    }
  }
  const id = v["id"];
  if (typeof id !== "string" || id.trim() === "") {
    throw soulStateInvalid(`${where}: id must be a non-empty string.`);
  }
  const text = v["text"];
  if (typeof text !== "string" || text.trim() === "") {
    throw soulStateInvalid(`${where}: text must be a non-blank string.`);
  }
  if (CONTROL_CHARS_RE.test(text)) {
    throw soulStateInvalid(`${where}: text must not contain control characters.`);
  }
  const added_at = v["added_at"];
  if (!isIsoTimestamp(added_at)) {
    throw soulStateInvalid(`${where}: added_at must be an ISO-8601 timestamp string.`);
  }
  const source = v["source"];
  if (typeof source !== "string" || source.trim() === "") {
    throw soulStateInvalid(`${where}: source must be a non-empty string.`);
  }
  const candidate_id = v["candidate_id"];
  if (candidate_id !== undefined && typeof candidate_id !== "string") {
    throw soulStateInvalid(`${where}: candidate_id must be a string.`);
  }
  return {
    id,
    text,
    added_at,
    source,
    ...(candidate_id !== undefined ? { candidate_id } : {}),
  };
}

/**
 * Strictly validate a parsed `soul/active.json` object and return a
 * canonicalized `SoulState`. Throws `SOUL_STATE_INVALID` on any deviation.
 */
export function validateSoulState(value: unknown): SoulState {
  if (!isRecord(value)) {
    throw soulStateInvalid(`soul state must be a JSON object (got ${describe(value)}).`);
  }
  for (const key of Object.keys(value)) {
    if (key !== "schema" && key !== "version" && key !== "at" && key !== "entries") {
      throw soulStateInvalid(`soul state has unknown field: ${key}`);
    }
  }
  if (value["schema"] !== 1) {
    throw soulStateInvalid(
      `soul state schema must be 1, got ${JSON.stringify(value["schema"])}.`
    );
  }
  const version = value["version"];
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
    throw soulStateInvalid(
      `soul state version must be a positive integer, got ${JSON.stringify(version)}.`
    );
  }
  const at = value["at"];
  if (!isIsoTimestamp(at)) {
    throw soulStateInvalid(`soul state at must be an ISO-8601 timestamp string.`);
  }
  const entriesRaw = value["entries"];
  if (!Array.isArray(entriesRaw)) {
    throw soulStateInvalid(`soul state entries must be an array.`);
  }
  const seen = new Set<string>();
  const entries = entriesRaw.map((e, i) => {
    const entry = validateSoulEntry(e, `soul state entries[${i}]`);
    if (seen.has(entry.id)) {
      throw soulStateInvalid(`soul state has duplicate entry id ${JSON.stringify(entry.id)}.`);
    }
    seen.add(entry.id);
    return entry;
  });
  return { schema: 1, version, at, entries };
}

function validateSoulHistoryRecord(data: unknown, index: number): SoulHistoryRecord {
  const where = `${SOUL_HISTORY_FILENAME} line ${index + 1}`;
  if (!isRecord(data)) {
    throw soulStateInvalid(`${where} must be a JSON object (got ${describe(data)}).`);
  }
  for (const key of Object.keys(data)) {
    if (
      !["schema", "version", "at", "entries", "action", "author", "reason", "reverted_from"].includes(key)
    ) {
      throw soulStateInvalid(`${where} has unknown field: ${key}`);
    }
  }
  if (data["schema"] !== 1) {
    throw soulStateInvalid(`${where}: schema must be 1, got ${JSON.stringify(data["schema"])}.`);
  }
  const version = data["version"];
  if (typeof version !== "number" || !Number.isInteger(version) || version !== index + 1) {
    throw soulStateInvalid(`${where}: version must be ${index + 1}, got ${JSON.stringify(version)}.`);
  }
  const at = data["at"];
  if (!isIsoTimestamp(at)) {
    throw soulStateInvalid(`${where}: at must be an ISO-8601 timestamp string.`);
  }
  const action = data["action"];
  if (action !== "accept" && action !== "revert" && action !== "migrate" && action !== "edit") {
    throw soulStateInvalid(
      `${where}: action must be one of "accept", "revert", "migrate", "edit", got ${JSON.stringify(action)}.`
    );
  }
  const author = data["author"];
  if (author !== "user" && author !== "legacy") {
    throw soulStateInvalid(`${where}: author must be "user" or "legacy", got ${JSON.stringify(author)}.`);
  }
  const reason = data["reason"];
  if (reason !== undefined && typeof reason !== "string") {
    throw soulStateInvalid(`${where}: reason must be a string.`);
  }
  const reverted_from = data["reverted_from"];
  if (action === "revert") {
    if (
      typeof reverted_from !== "number" ||
      !Number.isInteger(reverted_from) ||
      reverted_from < 0 ||
      reverted_from >= version
    ) {
      throw soulStateInvalid(
        `${where}: reverted_from must be an integer in [0, version-1] for a revert, got ${JSON.stringify(reverted_from)}.`
      );
    }
  } else if (reverted_from !== undefined) {
    throw soulStateInvalid(`${where}: reverted_from is only valid on a revert record.`);
  }
  const entriesRaw = data["entries"];
  if (!Array.isArray(entriesRaw)) {
    throw soulStateInvalid(`${where}: entries must be an array.`);
  }
  const seen = new Set<string>();
  const entries = entriesRaw.map((e, i) => {
    const entry = validateSoulEntry(e, `${where}: entries[${i}]`);
    if (seen.has(entry.id)) {
      throw soulStateInvalid(`${where}: duplicate entry id ${JSON.stringify(entry.id)}.`);
    }
    seen.add(entry.id);
    return entry;
  });
  return {
    schema: 1,
    version,
    at,
    entries,
    action,
    author,
    ...(reason !== undefined ? { reason } : {}),
    ...(reverted_from !== undefined ? { reverted_from } : {}),
  };
}

/**
 * Parse a `soul/history.jsonl` payload. Versions must be contiguous starting
 * at 1; trailing blank lines are tolerated, interior blank lines are not.
 */
export function parseSoulHistory(raw: string): SoulHistoryRecord[] {
  if (raw.trim() === "") return [];
  const lines = raw.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const out: SoulHistoryRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim() === "") {
      throw soulStateInvalid(`${SOUL_HISTORY_FILENAME} line ${i + 1} is empty.`);
    }
    let parsed: unknown;
    try {
      parsed = parseJsonText(line);
    } catch (err) {
      throw soulStateInvalid(
        `${SOUL_HISTORY_FILENAME} line ${i + 1} is not valid JSON: ${(err as Error).message}`
      );
    }
    out.push(validateSoulHistoryRecord(parsed, i));
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* Reads                                                                */
/* ------------------------------------------------------------------ */

function readActiveRaw(dir: string): string | null {
  const file = activePath(dir);
  if (!pathExists(file)) return null;
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    throw soulStateInvalid(
      `Cannot read ${SOUL_DIRNAME}/${SOUL_ACTIVE_FILENAME}: ${(err as Error).message}`
    );
  }
}

function readHistoryRaw(dir: string): string | null {
  const file = historyPath(dir);
  if (!pathExists(file)) return null;
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    throw soulStateInvalid(
      `Cannot read ${SOUL_DIRNAME}/${SOUL_HISTORY_FILENAME}: ${(err as Error).message}`
    );
  }
}

function parseActiveState(raw: string): SoulState {
  let data: unknown;
  try {
    data = parseJsonText(raw);
  } catch (err) {
    throw soulStateInvalid(
      `${SOUL_DIRNAME}/${SOUL_ACTIVE_FILENAME} is not valid JSON: ${(err as Error).message}`
    );
  }
  return validateSoulState(data);
}

function entriesEqual(a: SoulEntry[], b: SoulEntry[]): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Read active + history and verify they describe the same current version
 * (version number and entries). Returns `{ state: null, history: [] }` only
 * when neither file exists; any one-sided presence or last-line mismatch is a
 * `SOUL_STATE_MISMATCH` / `SOUL_STATE_INVALID` error.
 */
function readConsistent(dir: string): { state: SoulState | null; history: SoulHistoryRecord[] } {
  const activeRaw = readActiveRaw(dir);
  const historyRaw = readHistoryRaw(dir);
  if (activeRaw === null) {
    if (historyRaw === null) return { state: null, history: [] };
    throw soulMismatch(
      `${SOUL_DIRNAME}/${SOUL_HISTORY_FILENAME} exists but ${SOUL_DIRNAME}/${SOUL_ACTIVE_FILENAME} is missing.`
    );
  }
  const state = parseActiveState(activeRaw);
  if (historyRaw === null) {
    throw soulMismatch(
      `${SOUL_DIRNAME}/${SOUL_ACTIVE_FILENAME} exists but ${SOUL_DIRNAME}/${SOUL_HISTORY_FILENAME} is missing.`
    );
  }
  const history = parseSoulHistory(historyRaw);
  if (history.length === 0) {
    throw soulMismatch(
      `${SOUL_DIRNAME}/${SOUL_HISTORY_FILENAME} is empty but ${SOUL_DIRNAME}/${SOUL_ACTIVE_FILENAME} is present.`
    );
  }
  const last = history[history.length - 1]!;
  if (last.version !== state.version || !entriesEqual(last.entries, state.entries)) {
    throw soulMismatch(
      `${SOUL_DIRNAME}/${SOUL_ACTIVE_FILENAME} (version ${state.version}) does not match the last ${SOUL_DIRNAME}/${SOUL_HISTORY_FILENAME} record (version ${last.version}).`
    );
  }
  return { state, history };
}

/** Legacy `soul/*.md` files (relative paths), sorted; [] when none. */
export function listLegacySoulFiles(identityDir: string): string[] {
  const dir = soulDir(identityDir);
  if (!pathExists(dir)) return [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith(".md"))
    .map((name) => path.join(SOUL_DIRNAME, name))
    .sort();
}

/**
 * Read `soul/active.json` (if any) without history validation. Returns
 * `{ state: null, legacyFiles }` when there is no active file; a malformed
 * active file throws `SOUL_STATE_INVALID`.
 */
export function readSoulState(identityDir: string): ReadSoulStateResult {
  const dir = path.resolve(identityDir);
  const legacyFiles = listLegacySoulFiles(dir);
  const activeRaw = readActiveRaw(dir);
  if (activeRaw === null) return { state: null, legacyFiles };
  return { state: parseActiveState(activeRaw), legacyFiles };
}

/** Strict load: validates active against the last history line. null = no soul. */
export function loadSoulState(identityDir: string): SoulState | null {
  return readConsistent(path.resolve(identityDir)).state;
}

/** Validated history records (contiguous, last line consistent with active). */
export function readSoulHistory(identityDir: string): SoulHistoryRecord[] {
  return readConsistent(path.resolve(identityDir)).history;
}

/* ------------------------------------------------------------------ */
/* Write                                                                */
/* ------------------------------------------------------------------ */

async function acquireSoulLock(identityDir: string): Promise<() => void> {
  // The lock file lives inside `soul/`, which may not exist yet on first write.
  fs.mkdirSync(soulDir(identityDir), { recursive: true });
  const handle = await acquireAsyncLock(lockPath(identityDir), {
    timeoutMs: SOUL_LOCK_TIMEOUT_MS,
    staleMs: SOUL_LOCK_STALE_MS,
    onTimeout: (lp: string) =>
      new AgentIdentityError(
        "SOUL_VERSION_CONFLICT",
        `Timed out waiting for the soul write lock ${lp}; another writer is still active. Nothing was written.`
      ),
  });
  return handle.release;
}

function finalizeEntry(entry: SoulEntry): SoulEntry {
  return {
    id: entry.id,
    text: entry.text,
    added_at: entry.added_at,
    source: entry.source,
    ...(entry.candidate_id !== undefined ? { candidate_id: entry.candidate_id } : {}),
  };
}

function serializeHistory(records: SoulHistoryRecord[]): string {
  if (records.length === 0) return "";
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

/**
 * Persist one new history record + the updated active.json. Both files are
 * fully staged as temp files before either rename; if the active rename fails,
 * the history file is rolled back to its previous bytes.
 */
function commitSoulState(
  dir: string,
  rawHistory: string | null,
  history: SoulHistoryRecord[],
  record: SoulHistoryRecord,
  state: SoulState
): void {
  const activeP = activePath(dir);
  const histP = historyPath(dir);
  const activeRaw = JSON.stringify(state, null, 2) + "\n";
  const nextHistoryRaw = serializeHistory(history) + JSON.stringify(record) + "\n";

  const stagedHistory = stageTextFileAtomic(histP, nextHistoryRaw);
  let stagedActive: { commit: () => void; abort: () => void };
  try {
    stagedActive = stageTextFileAtomic(activeP, activeRaw);
  } catch (err) {
    stagedHistory.abort();
    throw err;
  }
  try {
    stagedHistory.commit();
  } catch (err) {
    stagedHistory.abort();
    stagedActive.abort();
    throw err;
  }
  try {
    stagedActive.commit();
  } catch (err) {
    stagedActive.abort();
    try {
      if (rawHistory === null) fs.unlinkSync(histP);
      else writeTextFileAtomic(histP, rawHistory);
    } catch {
      // best-effort rollback; surface the original failure
    }
    throw err;
  }
}

/**
 * Accept one soul entry (a user-accepted candidate): append it to entries,
 * bump the version, append a full `accept` snapshot to history and atomically
 * rewrite active. If `id` is already present the call is idempotent — it
 * returns the current state with `unchanged: true` and writes nothing.
 */
export async function appendSoulVersion(
  identityDir: string,
  input: AppendSoulVersionInput
): Promise<AppendSoulVersionResult> {
  const dir = path.resolve(identityDir);
  if (typeof input.id !== "string" || input.id.trim() === "") {
    throw soulStateInvalid("id must be a non-empty string.");
  }
  if (typeof input.text !== "string" || input.text.trim() === "") {
    throw soulStateInvalid("text must be a non-blank string.");
  }
  if (CONTROL_CHARS_RE.test(input.text)) {
    throw soulStateInvalid("text must not contain control characters.");
  }
  if (input.source !== undefined && (typeof input.source !== "string" || input.source.trim() === "")) {
    throw soulStateInvalid("source must be a non-empty string.");
  }
  if (input.candidate_id !== undefined && typeof input.candidate_id !== "string") {
    throw soulStateInvalid("candidate_id must be a string.");
  }
  if (input.at !== undefined && !isIsoTimestamp(input.at)) {
    throw soulStateInvalid("at must be an ISO-8601 timestamp string.");
  }

  loadIdentity(dir); // fail fast IDENTITY_MISSING before creating any lock/temp file
  const release = await acquireSoulLock(dir);
  try {
    const rawHistory = readHistoryRaw(dir);
    const { state: current, history } = readConsistent(dir);
    const entries = current === null ? [] : current.entries;
    if (entries.some((e) => e.id === input.id)) {
      return { state: current!, unchanged: true };
    }
    const at = input.at ?? new Date().toISOString();
    const version = (current?.version ?? 0) + 1;
    const entry = finalizeEntry({
      id: input.id,
      text: input.text.trim(),
      added_at: at,
      source: input.source ?? "candidate",
      ...(input.candidate_id !== undefined ? { candidate_id: input.candidate_id } : {}),
    });
    const nextEntries = [...entries, entry];
    const state: SoulState = { schema: 1, version, at, entries: nextEntries };
    const record: SoulHistoryRecord = {
      schema: 1,
      version,
      at,
      entries: nextEntries,
      action: "accept",
      author: "user",
    };
    commitSoulState(dir, rawHistory, history, record, state);
    return { state, unchanged: false };
  } finally {
    release();
  }
}

/**
 * v1.5.0: write a user-authored manual edit to the soul. The caller passes
 * the complete desired entry list; this function validates it, checks the
 * optimistic `expectVersion`, and appends one `edit` snapshot. History is
 * never deleted. Identical content is a no-op (no new version).
 */
export async function writeSoulVersion(
  identityDir: string,
  input: WriteSoulVersionOptions
): Promise<SoulState> {
  const dir = path.resolve(identityDir);
  if (!isRecord(input)) {
    throw new AgentIdentityError("INVALID_ARGS", "soul edit options must be an object.");
  }
  const expectVersion = input.expectVersion;
  if (!Number.isInteger(expectVersion) || expectVersion < 0) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `expectVersion must be a non-negative integer, got ${JSON.stringify(expectVersion)}`
    );
  }
  const reason = normalizeReason(input.reason);
  if (input.at !== undefined && !isIsoTimestamp(input.at)) {
    throw soulStateInvalid("at must be an ISO-8601 timestamp string.");
  }
  if (!Array.isArray(input.entries)) {
    throw new AgentIdentityError("INVALID_ARGS", "entries must be an array.");
  }
  loadIdentity(dir);
  const release = await acquireSoulLock(dir);
  try {
    const rawHistory = readHistoryRaw(dir);
    const { state: current, history } = readConsistent(dir);
    const currentVersion = current?.version ?? 0;
    if (expectVersion !== currentVersion) {
      throw soulVersionConflict(expectVersion, currentVersion);
    }
    const at = input.at ?? new Date().toISOString();
    const version = currentVersion + 1;
    // Reuse the strict validator (also checks id uniqueness / text / timestamps).
    const validated = validateSoulState({
      schema: 1,
      version,
      at,
      entries: input.entries,
    });
    if (current !== null && entriesEqual(current.entries, validated.entries)) {
      return current;
    }
    const record: SoulHistoryRecord = {
      schema: 1,
      version,
      at,
      entries: validated.entries,
      action: "edit",
      author: "user",
      ...(reason !== undefined ? { reason } : {}),
    };
    commitSoulState(dir, rawHistory, history, record, validated);
    return validated;
  } finally {
    release();
  }
}

/**
 * Revert the soul to an earlier version (0 = empty) by appending a new
 * `revert` version whose entries copy the target. History is never deleted.
 * `expectVersion` must equal the current version or the call throws
 * `SOUL_VERSION_CONFLICT` without touching disk.
 */
export async function revertSoulVersion(
  identityDir: string,
  targetVersion: number,
  opts: RevertSoulVersionOptions
): Promise<SoulState> {
  const dir = path.resolve(identityDir);
  if (!Number.isInteger(targetVersion) || targetVersion < 0) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `targetVersion must be a non-negative integer, got ${JSON.stringify(targetVersion)}`
    );
  }
  if (!isRecord(opts)) {
    throw new AgentIdentityError("INVALID_ARGS", "revert options must be an object.");
  }
  if (!Number.isInteger(opts.expectVersion) || opts.expectVersion < 0) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `expectVersion must be a non-negative integer, got ${JSON.stringify(opts.expectVersion)}`
    );
  }
  const reason = normalizeReason(opts.reason);
  if (opts.at !== undefined && !isIsoTimestamp(opts.at)) {
    throw soulStateInvalid("at must be an ISO-8601 timestamp string.");
  }

  loadIdentity(dir);
  const release = await acquireSoulLock(dir);
  try {
    const rawHistory = readHistoryRaw(dir);
    const { state: current, history } = readConsistent(dir);
    const currentVersion = current?.version ?? 0;
    if (opts.expectVersion !== currentVersion) {
      throw soulVersionConflict(opts.expectVersion, currentVersion);
    }
    if (targetVersion > currentVersion) {
      throw new AgentIdentityError(
        "INVALID_ARGS",
        `targetVersion ${targetVersion} is out of range (current version ${currentVersion}). Nothing was written.`
      );
    }
    let nextEntries: SoulEntry[];
    if (targetVersion === 0) {
      nextEntries = [];
    } else {
      const target = history.find((r) => r.version === targetVersion);
      nextEntries = (target?.entries ?? []).map(finalizeEntry);
    }
    const at = opts.at ?? new Date().toISOString();
    const version = currentVersion + 1;
    const state: SoulState = { schema: 1, version, at, entries: nextEntries };
    const record: SoulHistoryRecord = {
      schema: 1,
      version,
      at,
      entries: nextEntries,
      action: "revert",
      author: "user",
      reverted_from: targetVersion,
      ...(reason !== undefined ? { reason } : {}),
    };
    commitSoulState(dir, rawHistory, history, record, state);
    return state;
  } finally {
    release();
  }
}

/* ------------------------------------------------------------------ */
/* Legacy migration                                                     */
/* ------------------------------------------------------------------ */

/**
 * Legacy soul files (`soul/<candidate-id>.md`) were written by the pre-v1.4.0
 * flow with a one-line header:
 *
 *   <!-- candidate <id> | accepted at <ISO> | evidence: N quotes (transcript) -->
 *   <text>
 *
 * `migrateLegacySoul` turns them into version 1 of the versioned store, or —
 * when the versioned store already exists — appends only entries whose id and
 * candidate id are both new as the next version. The header is parsed
 * strictly: a file whose header does not match, whose timestamp is not ISO, or
 * whose body is blank is skipped with a warning — never guessed. When every
 * legacy file is skipped (none parse), migration fails with an error that
 * quotes the required header — it never writes an empty version. Legacy `.md`
 * files are left in place.
 */

const LEGACY_SOUL_HEADER_RE =
  /^<!-- candidate (.+) \| accepted at (.+) \| evidence: (\d+) quotes \(transcript\) -->$/;

/** Human-readable legacy header example, shown in migrate errors and CLI help. */
export const LEGACY_SOUL_HEADER_FORMAT =
  "<!-- candidate <id> | accepted at <ISO> | evidence: N quotes (transcript) -->";

interface ParsedLegacyEntry {
  /** Relative path `soul/<file>.md` (sort key). */
  rel: string;
  /** Entry id = filename minus `.md`. */
  id: string;
  /** Candidate id recorded in the header. */
  candidateId: string;
  text: string;
  addedAt: string;
}

function parseLegacySoulMd(rel: string, raw: string): ParsedLegacyEntry | string {
  const lines = raw.split("\n");
  const headerLine = lines[0] ?? "";
  const m = headerLine.match(LEGACY_SOUL_HEADER_RE);
  if (!m) return "头部格式无法解析，已跳过";
  const candidateId = m[1]!;
  const acceptedAt = m[2]!;
  if (Number.isNaN(Date.parse(acceptedAt))) return "accepted_at 时间非法，已跳过";
  const body = lines.slice(1).join("\n").trim();
  if (body === "") return "正文为空，已跳过";
  if (CONTROL_CHARS_RE.test(body)) return "正文含非法控制字符，已跳过";
  const id = path.basename(rel, ".md");
  if (id.trim() === "") return "文件名非法，已跳过";
  return { rel, id, candidateId, text: body, addedAt: acceptedAt };
}

export async function migrateLegacySoul(
  identityDir: string,
  opts: MigrateLegacySoulOptions = {}
): Promise<MigrateLegacySoulResult> {
  const dir = path.resolve(identityDir);
  const dryRun = opts.dryRun === true;
  if (opts.at !== undefined && !isIsoTimestamp(opts.at)) {
    throw soulStateInvalid("at must be an ISO-8601 timestamp string.");
  }

  loadIdentity(dir); // fail fast IDENTITY_MISSING before creating any lock dir

  const versionedBefore = readActiveRaw(dir) !== null || readHistoryRaw(dir) !== null;
  const initialState = versionedBefore ? readConsistent(dir).state : null;

  const legacyFiles = listLegacySoulFiles(dir);
  if (legacyFiles.length === 0) {
    if (versionedBefore) {
      return {
        entries: [],
        warnings: [],
        skipped: 0,
        state: dryRun ? null : initialState,
        dryRun,
        unchanged: true,
      };
    }
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `没有可迁移的 legacy ${SOUL_DIRNAME}/*.md 文件。`
    );
  }

  const warnings: string[] = [];
  const parsed: ParsedLegacyEntry[] = [];
  for (const rel of legacyFiles) {
    const abs = path.join(dir, rel);
    let raw: string;
    try {
      raw = readUtf8Text(abs);
    } catch (err) {
      warnings.push(`${rel}: 读取失败，已跳过: ${(err as Error).message}`);
      continue;
    }
    const p = parseLegacySoulMd(rel, raw);
    if (typeof p === "string") {
      warnings.push(`${rel}: ${p}`);
      continue;
    }
    parsed.push(p);
  }

  parsed.sort((a, b) => {
    if (a.addedAt !== b.addedAt) return a.addedAt < b.addedAt ? -1 : 1;
    return a.rel < b.rel ? -1 : 1;
  });

  // Every legacy file failed to parse: refuse to create an empty v1 (or to
  // report "already up to date") — the user needs the correct header format,
  // not a silent zero-entry migration.
  if (parsed.length === 0 && warnings.length > 0) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `所有 legacy ${SOUL_DIRNAME}/*.md 文件都无法解析，未迁移任何条目（跳过 ${warnings.length} 个文件）。` +
        `旧文件首行需为：${LEGACY_SOUL_HEADER_FORMAT}` +
        `（下一行起为正文；<id> 为候选 id，<ISO> 为 ISO-8601 时间戳，N 为引文数）。` +
        `跳过原因：${warnings.join("；")}`
    );
  }

  const existingIds = new Set(initialState?.entries.map((e) => e.id) ?? []);
  const existingCandidates = new Set(
    (initialState?.entries ?? [])
      .map((e) => e.candidate_id)
      .filter((id): id is string => typeof id === "string" && id !== "")
  );
  const missing: ParsedLegacyEntry[] = [];
  for (const p of parsed) {
    if (existingIds.has(p.id) || existingCandidates.has(p.candidateId)) continue;
    existingIds.add(p.id);
    existingCandidates.add(p.candidateId);
    missing.push(p);
  }
  const toEntry = (p: ParsedLegacyEntry): SoulEntry => ({
    id: p.id,
    text: p.text,
    added_at: p.addedAt,
    source: "legacy",
    candidate_id: p.candidateId,
  });
  const entries: SoulEntry[] = missing.map(toEntry);
  const skipped = warnings.length;

  if (dryRun) {
    return {
      entries,
      warnings,
      skipped,
      state: null,
      dryRun: true,
      unchanged: initialState !== null && entries.length === 0,
    };
  }

  const at = opts.at ?? new Date().toISOString();
  const release = await acquireSoulLock(dir);
  try {
    const rawHistory = readHistoryRaw(dir);
    const { state: current, history } = readConsistent(dir);
    // Re-filter under the lock: another writer may have accepted an entry
    // between the pre-check above and now.
    const currentIds = new Set(current?.entries.map((e) => e.id) ?? []);
    const currentCandidates = new Set(
      (current?.entries ?? [])
        .map((e) => e.candidate_id)
        .filter((id): id is string => typeof id === "string" && id !== "")
    );
    const toAppend: SoulEntry[] = [];
    for (const p of missing) {
      if (currentIds.has(p.id) || currentCandidates.has(p.candidateId)) continue;
      currentIds.add(p.id);
      currentCandidates.add(p.candidateId);
      toAppend.push(toEntry(p));
    }
    if (current !== null && toAppend.length === 0) {
      return { entries: [], warnings, skipped, state: current, dryRun: false, unchanged: true };
    }
    const version = (current?.version ?? 0) + 1;
    const nextEntries = [...(current?.entries ?? []), ...toAppend];
    const record: SoulHistoryRecord = {
      schema: 1,
      version,
      at,
      entries: nextEntries,
      action: "migrate",
      author: "legacy",
    };
    const nextState: SoulState = { schema: 1, version, at, entries: nextEntries };
    commitSoulState(dir, rawHistory, history, record, nextState);
    return { entries: toAppend, warnings, skipped, state: nextState, dryRun: false };
  } finally {
    release();
  }
}
