import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import { loadIdentity } from "./identity.js";
import type { IdentityConfig } from "./types.js";
import { codePointLength, truncateCodePoints } from "./util/text.js";
import { pathExists, stageTextFileAtomic, writeTextFileAtomic } from "./util/fs.js";
import { parseJsonText, stripBom } from "./util/fs.js";

/** Soft cap (Unicode code points) after which definition writes/injection warn. */
export const DEFINITION_SOFT_LIMIT = 800;
export const DEFINITION_HISTORY_FILENAME = "definition-history.jsonl";
/** Name of the capability marker used by alerts/warnings. */
export const DEFINITION_OVER_SOFT_LIMIT = "DEFINITION_OVER_SOFT_LIMIT";

export type DefinitionAuthor = "user" | "agent";

export interface DefinitionVersion {
  version: number;
  at: string;
  author: DefinitionAuthor;
  reason?: string;
  text: string;
}

export interface DefinitionInfo {
  identity_id: string;
  version: number;
  definition: string;
  updated_at?: string;
  updated_by?: DefinitionAuthor;
}

export interface SetDefinitionOptions {
  author: DefinitionAuthor;
  expectVersion: number;
  reason?: string;
  text: string;
}

export interface RevertDefinitionOptions {
  author: DefinitionAuthor;
  expectVersion: number;
  reason?: string;
}

/** History / current-state anomalies (malformed version, bad args). */
function invalid(message: string): AgentIdentityError {
  return new AgentIdentityError("DEFINITION_INVALID", message);
}

/**
 * Effective definition of an identity config. Missing, empty and
 * whitespace-only values all mean "no definition"; any other text is kept
 * byte-for-byte (newlines and trailing whitespace included).
 */
export function effectiveDefinition(value: unknown): string {
  if (typeof value !== "string") return "";
  return value.trim() === "" ? "" : value;
}

/** Number of Unicode code points in a definition (0 when empty). */
export function definitionCodePoints(value: string): number {
  return codePointLength(effectiveDefinition(value));
}

/** True when a non-empty definition exceeds the soft cap (write still succeeds). */
export function isDefinitionOverSoftLimit(value: unknown): boolean {
  return definitionCodePoints(typeof value === "string" ? value : "") > DEFINITION_SOFT_LIMIT;
}

/** Human-readable soft-limit warning, or null when within the cap. */
export function definitionSoftLimitWarning(value: unknown, subject = "definition"): string | null {
  if (!isDefinitionOverSoftLimit(value)) return null;
  const raw = typeof value === "string" ? value : "";
  const n = definitionCodePoints(raw);
  return `DEFINITION_OVER_SOFT_LIMIT: ${subject} is ${n} Unicode code points (soft limit ${DEFINITION_SOFT_LIMIT}); saved/kept in full`;
}

function normalizeAuthor(author: unknown): DefinitionAuthor {
  if (author === "user" || author === "agent") return author;
  throw invalid(
    `definition author must be "user" or "agent", got ${JSON.stringify(author)}`
  );
}

function normalizeReason(reason: unknown): string | undefined {
  if (reason === undefined) return undefined;
  if (typeof reason !== "string") {
    throw invalid("definition reason must be a string.");
  }
  return reason.trim() === "" ? undefined : reason;
}

function assertExpectVersion(value: unknown): asserts value is number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `expectVersion must be a non-negative integer, got ${JSON.stringify(value)}`
    );
  }
}

/** Validate one parsed history line / record; returns the normalized record. */
function validateHistoryRecord(data: unknown, index: number): DefinitionVersion {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw invalid(`definition-history.jsonl line ${index + 1} must be a JSON object.`);
  }
  const obj = data as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!["version", "at", "author", "reason", "text"].includes(key)) {
      throw invalid(
        `definition-history.jsonl line ${index + 1} has unknown field: ${key}`
      );
    }
  }
  if (obj["version"] !== index + 1) {
    throw invalid(
      `definition-history.jsonl line ${index + 1} must have version ${index + 1}, got ${JSON.stringify(obj["version"])}`
    );
  }
  if (typeof obj["at"] !== "string" || obj["at"].trim() === "") {
    throw invalid(`definition-history.jsonl line ${index + 1} has invalid "at".`);
  }
  if (obj["author"] !== "user" && obj["author"] !== "agent") {
    throw invalid(
      `definition-history.jsonl line ${index + 1} author must be "user" or "agent".`
    );
  }
  if (typeof obj["text"] !== "string") {
    throw invalid(`definition-history.jsonl line ${index + 1} text must be a string.`);
  }
  if (obj["reason"] !== undefined && typeof obj["reason"] !== "string") {
    throw invalid(`definition-history.jsonl line ${index + 1} reason must be a string.`);
  }
  const rec: DefinitionVersion = {
    version: obj["version"],
    at: obj["at"],
    author: obj["author"],
    text: obj["text"],
  };
  if (typeof obj["reason"] === "string" && obj["reason"] !== "") {
    rec.reason = obj["reason"];
  }
  return rec;
}

/**
 * Parse a definition-history.jsonl payload. Version numbers must be
 * contiguous starting at 1 (version 0 is the implicit "empty" and is never
 * stored). Trailing blank lines are tolerated; blank lines in the middle are
 * not. Throws DEFINITION_INVALID on any malformed record.
 */
export function parseDefinitionHistory(raw: string): DefinitionVersion[] {
  if (raw.trim() === "") return [];
  const lines = raw.split("\n");
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const out: DefinitionVersion[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i]!;
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim() === "") {
      throw invalid(`definition-history.jsonl line ${i + 1} is empty.`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(stripBom(line));
    } catch (err) {
      throw invalid(
        `definition-history.jsonl line ${i + 1} is not valid JSON: ${(err as Error).message}`
      );
    }
    out.push(validateHistoryRecord(parsed, i));
  }
  return out;
}

function historyPath(identityDir: string): string {
  return path.join(identityDir, DEFINITION_HISTORY_FILENAME);
}

/** Load and validate history in ascending version order. Missing file => []. */
export function loadDefinitionHistory(identityDir: string): DefinitionVersion[] {
  const file = historyPath(identityDir);
  if (!pathExists(file)) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw invalid(
      `Cannot read ${DEFINITION_HISTORY_FILENAME}: ${(err as Error).message}`
    );
  }
  return parseDefinitionHistory(raw);
}

function serializeHistory(records: DefinitionVersion[]): string {
  if (records.length === 0) return "";
  return records.map((r) => JSON.stringify(r)).join("\n") + "\n";
}

/** Current definition state of an identity: `identity.json` is the sole source of text. */
export function describeDefinition(
  identityDir: string,
  cfg: IdentityConfig
): DefinitionInfo {
  const history = loadDefinitionHistory(identityDir);
  const last = history[history.length - 1];
  const info: DefinitionInfo = {
    identity_id: cfg.id,
    version: last ? last.version : 0,
    definition: effectiveDefinition(cfg.definition),
  };
  if (last) {
    info.updated_at = last.at;
    info.updated_by = last.author;
  }
  return info;
}

// Single-writer serialization within one identity directory. The lock file is
// an implementation detail: created with O_EXCL, removed in `finally`, and
// ignored if it is older than LOCK_STALE_MS (crashed writer).
const LOCK_FILENAME = ".definition.lock";
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 15000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireDefinitionLock(identityDir: string): () => void {
  const lockPath = path.join(identityDir, LOCK_FILENAME);
  const deadline = Date.now() + LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, "wx");
      try {
        fs.writeSync(fd, `${process.pid} ${new Date().toISOString()}\n`);
      } finally {
        fs.closeSync(fd);
      }
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      let stale = false;
      try {
        stale = Date.now() - fs.statSync(lockPath).mtimeMs > LOCK_STALE_MS;
      } catch {
        continue; // lock vanished between attempts
      }
      if (stale) {
        try {
          fs.unlinkSync(lockPath);
        } catch {
          // another writer removed it first
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new AgentIdentityError(
          "DEFINITION_VERSION_CONFLICT",
          "Timed out waiting for the definition write lock; another writer is still active."
        );
      }
      sleepSync(10 + Math.floor(Math.random() * 15));
    }
  }
  return () => {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // already removed
    }
  };
}

/**
 * Persist one new history record + the updated identity.json. Both files are
 * fully staged as temp files in the identity directory before either rename;
 * if the second rename fails the first file is rolled back to its old bytes.
 */
function commitDefinition(
  identityDir: string,
  rawHistory: string | null,
  history: DefinitionVersion[],
  cfg: IdentityConfig,
  record: DefinitionVersion
): void {
  const identityPath = path.join(identityDir, "identity.json");
  const histPath = historyPath(identityDir);

  const nextIdentity: Record<string, unknown> = { ...cfg };
  if (record.text === "") delete nextIdentity["definition"];
  else nextIdentity["definition"] = record.text;
  const identityRaw = JSON.stringify(nextIdentity, null, 2) + "\n";
  const nextHistoryRaw = serializeHistory(history) + JSON.stringify(record) + "\n";

  const stagedHistory = stageTextFileAtomic(histPath, nextHistoryRaw);
  let stagedIdentity: { commit: () => void; abort: () => void };
  try {
    stagedIdentity = stageTextFileAtomic(identityPath, identityRaw);
  } catch (err) {
    stagedHistory.abort();
    throw err;
  }
  try {
    stagedHistory.commit();
  } catch (err) {
    stagedHistory.abort();
    stagedIdentity.abort();
    throw err;
  }
  try {
    stagedIdentity.commit();
  } catch (err) {
    stagedIdentity.abort();
    try {
      if (rawHistory === null) fs.unlinkSync(histPath);
      else writeTextFileAtomic(histPath, rawHistory);
    } catch {
      // best-effort rollback; surface the original failure
    }
    throw err;
  }
}

function readRawHistory(identityDir: string): string | null {
  const file = historyPath(identityDir);
  if (!pathExists(file)) return null;
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    throw invalid(
      `Cannot read ${DEFINITION_HISTORY_FILENAME}: ${(err as Error).message}`
    );
  }
}

function conflictMessage(expected: number, actual: number): AgentIdentityError {
  return new AgentIdentityError(
    "DEFINITION_VERSION_CONFLICT",
    `Expected definition version ${expected}, but the current version is ${actual}. Nothing was written.`
  );
}

/**
 * Replace the definition with `opts.text` (blank/whitespace-only clears it).
 * Re-reads identity.json and history under the write lock; a mismatched
 * `expectVersion` throws DEFINITION_VERSION_CONFLICT without touching disk.
 */
export function setDefinition(
  identityDir: string,
  opts: SetDefinitionOptions
): DefinitionVersion {
  const author = normalizeAuthor(opts.author);
  const reason = normalizeReason(opts.reason);
  assertExpectVersion(opts.expectVersion);
  if (typeof opts.text !== "string") {
    throw invalid("definition text must be a string.");
  }
  const dir = path.resolve(identityDir);
  // Fail fast with IDENTITY_MISSING before creating any lock or temp file.
  loadIdentity(dir);
  const release = acquireDefinitionLock(dir);
  try {
    const cfg = loadIdentity(dir);
    const rawHistory = readRawHistory(dir);
    const history = rawHistory === null ? [] : parseDefinitionHistory(rawHistory);
    const current = history.length > 0 ? history[history.length - 1]!.version : 0;
    if (opts.expectVersion !== current) {
      throw conflictMessage(opts.expectVersion, current);
    }
    const record: DefinitionVersion = {
      version: current + 1,
      at: new Date().toISOString(),
      author,
      ...(reason !== undefined ? { reason } : {}),
      text: effectiveDefinition(opts.text),
    };
    commitDefinition(dir, rawHistory, history, cfg, record);
    return record;
  } finally {
    release();
  }
}

/**
 * Append a new version whose text equals an earlier version (0 = empty).
 * History is never deleted; the latest version is always the new one.
 */
export function revertDefinition(
  identityDir: string,
  targetVersion: number,
  opts: RevertDefinitionOptions
): DefinitionVersion {
  const author = normalizeAuthor(opts.author);
  const reason = normalizeReason(opts.reason);
  assertExpectVersion(opts.expectVersion);
  if (!Number.isInteger(targetVersion) || targetVersion < 0) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `Target definition version must be a non-negative integer, got ${JSON.stringify(targetVersion)}`
    );
  }
  const dir = path.resolve(identityDir);
  loadIdentity(dir);
  const release = acquireDefinitionLock(dir);
  try {
    const cfg = loadIdentity(dir);
    const rawHistory = readRawHistory(dir);
    const history = rawHistory === null ? [] : parseDefinitionHistory(rawHistory);
    const current = history.length > 0 ? history[history.length - 1]!.version : 0;
    if (opts.expectVersion !== current) {
      throw conflictMessage(opts.expectVersion, current);
    }
    let text = "";
    if (targetVersion > 0) {
      const found = history.find((r) => r.version === targetVersion);
      if (!found) {
        throw new AgentIdentityError(
          "DEFINITION_VERSION_NOT_FOUND",
          `Definition version ${targetVersion} does not exist (current version ${current}). Nothing was written.`
        );
      }
      text = found.text;
    }
    const record: DefinitionVersion = {
      version: current + 1,
      at: new Date().toISOString(),
      author,
      ...(reason !== undefined ? { reason } : {}),
      text,
    };
    commitDefinition(dir, rawHistory, history, cfg, record);
    return record;
  } finally {
    release();
  }
}

/** Version-1 record written by `init --definition*` for a non-blank definition. */
export function initialDefinitionRecord(
  text: string,
  at: string,
  author: DefinitionAuthor = "user",
  reason?: string
): DefinitionVersion | null {
  const normalized = effectiveDefinition(text);
  if (normalized === "") return null;
  const rec: DefinitionVersion = {
    version: 1,
    at,
    author: normalizeAuthor(author),
    text: normalized,
  };
  const r = normalizeReason(reason);
  if (r !== undefined) rec.reason = r;
  return rec;
}

/** Write the initial definition history file created by `init`. */
export function writeInitialDefinitionHistory(
  identityDir: string,
  record: DefinitionVersion
): void {
  writeTextFileAtomic(
    historyPath(identityDir),
    serializeHistory([record])
  );
}

// Re-exported for callers that need to validate history imported in a package.
export { truncateCodePoints };
