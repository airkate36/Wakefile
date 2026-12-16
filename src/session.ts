import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { AgentIdentityError } from "./errors.js";
import { writeFileExclusive } from "./util/fs.js";

/** Whether a session carries an identity (`identity`) or explicitly disabled it (`none`). */
export type ChoiceMode = "identity" | "none";

/**
 * How a session lock came to be. Old lock files without `source` read as
 * `legacy`; `explicit` is a user choice (identity, anchor or explicit none),
 * `workspace` is the workspace default.
 */
export type LockSource = "explicit" | "workspace" | "legacy";

const LOCK_SOURCES: readonly LockSource[] = ["explicit", "workspace", "legacy"];

/**
 * Session binding record (schema 1).
 *
 * - `mode: "identity"` carries `identity_uid`, `identity_id` and
 *   `persona_digest`.
 * - `mode: "none"` records an explicit "不启用": no identity fields, and the
 *   session must never fall back to a workspace default on resume/compact.
 *
 * Files written by v0.2.1 lack `mode` / `source` / `anchor_id`; they are read
 * as `{ mode: "identity", source: "legacy", anchor_id: null }`.
 */
export interface SessionLock {
  schema: 1;
  session_id: string;
  mode: ChoiceMode;
  source: LockSource;
  anchor_id: string | null;
  bound_at: string;
  identity_uid?: string;
  identity_id?: string;
  persona_digest?: string;
  /**
   * P4-D3a: selected persona pack slug. Absent (old locks / implicit default)
   * means `default` (the legacy persona). An empty string is preserved by the
   * parser so that selection validation can report it as invalid instead of
   * silently treating it as default.
   */
  persona_pack?: string;
  /**
   * P4-D3.1: append-only persona pack switch history for a locked session.
   * Each entry records the switch from one pack slug to another; the identity
   * (uid / id / anchor) is never touched by a switch.
   */
  persona_switches?: PersonaSwitch[];
}

/** P4-D3.1: one persona pack switch on a locked session. */
export interface PersonaSwitch {
  /** 1-based monotonic sequence number within the session. */
  seq: number;
  /** Effective pack before the switch (`default` when absent on an old lock). */
  from: string;
  /** New effective pack slug. */
  to: string;
  /** ISO-8601 timestamp of the switch. */
  at: string;
  /** Trigger source, e.g. `cli` / `rpc` / `client`. */
  by?: string;
}

const PACK_SLUG = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Normalize a persona pack value: absent / null / empty / "default" => `default`. */
export function normalizePackSlug(value: string | null | undefined): string {
  if (value === undefined || value === null || value === "" || value === "default") return "default";
  return value;
}

function parsePersonaSwitches(raw: unknown, p: string): PersonaSwitch[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw corrupt("Session lock persona_switches must be an array", p);
  const out: PersonaSwitch[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw corrupt("Session lock persona_switches entry must be an object", p);
    }
    const s = item as Record<string, unknown>;
    if (s["seq"] !== i + 1) {
      throw corrupt("Session lock persona_switches seq must be contiguous from 1", p);
    }
    if (typeof s["from"] !== "string" || s["from"] === "") {
      throw corrupt("Session lock persona_switches entry missing from", p);
    }
    if (typeof s["to"] !== "string" || s["to"] === "") {
      throw corrupt("Session lock persona_switches entry missing to", p);
    }
    if (typeof s["at"] !== "string" || s["at"] === "") {
      throw corrupt("Session lock persona_switches entry missing at", p);
    }
    if (s["by"] !== undefined && typeof s["by"] !== "string") {
      throw corrupt("Session lock persona_switches entry by must be a string", p);
    }
    out.push({
      seq: i + 1,
      from: s["from"],
      to: s["to"],
      at: s["at"],
      ...(s["by"] !== undefined ? { by: s["by"] as string } : {}),
    });
  }
  return out;
}

export function sessionLockPath(stateDir: string, sessionId: string): string {
  const h = createHash("sha256").update(sessionId, "utf8").digest("hex");
  return path.join(stateDir, "sessions", `${h}.json`);
}

function sha256(s: string): string {
  return createHash("sha256").update(s, "utf8").digest("hex");
}

function corrupt(message: string, p: string): AgentIdentityError {
  return new AgentIdentityError("SESSION_STATE_CORRUPT", `${message}: ${p}`);
}

/**
 * Parse and validate a lock record read from disk. Pure (no I/O). Used by both
 * `readSessionLock` and the anchor listing, which reads lock files by hash.
 */
export function parseSessionLockRecord(raw: string, p: string): SessionLock {
  let data: unknown;
  try {
    data = JSON.parse(raw.replace(/^\uFEFF/, ""));
  } catch {
    throw corrupt("Session lock is not valid JSON", p);
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw corrupt("Session lock is not an object", p);
  }
  const obj = data as Record<string, unknown>;
  if (obj["schema"] !== 1) {
    throw corrupt("Session lock schema is not 1", p);
  }
  const sessionId = obj["session_id"];
  if (typeof sessionId !== "string" || sessionId === "") {
    throw corrupt("Session lock missing session_id", p);
  }
  const rawMode = obj["mode"];
  let mode: ChoiceMode;
  if (rawMode === undefined) mode = "identity";
  else if (rawMode === "identity" || rawMode === "none") mode = rawMode;
  else throw corrupt("Session lock mode is invalid", p);

  const rawSource = obj["source"];
  let source: LockSource;
  if (rawSource === undefined) source = "legacy";
  else if (typeof rawSource === "string" && (LOCK_SOURCES as readonly string[]).includes(rawSource)) {
    source = rawSource as LockSource;
  } else {
    throw corrupt("Session lock source is invalid", p);
  }

  const rawAnchor = obj["anchor_id"];
  let anchorId: string | null;
  if (rawAnchor === undefined || rawAnchor === null) anchorId = null;
  else if (typeof rawAnchor === "string" && rawAnchor !== "") anchorId = rawAnchor;
  else throw corrupt("Session lock anchor_id is invalid", p);

  if (typeof obj["bound_at"] !== "string") {
    throw corrupt("Session lock missing bound_at", p);
  }
  const rawPack = obj["persona_pack"];
  if (rawPack !== undefined && typeof rawPack !== "string") {
    throw corrupt("Session lock persona_pack must be a string", p);
  }

  if (mode === "none") {
    if (anchorId !== null) {
      throw corrupt("Session lock with mode none cannot carry anchor_id", p);
    }
    if (obj["identity_uid"] !== undefined) {
      throw corrupt("Session lock with mode none cannot carry identity_uid", p);
    }
    if (rawPack !== undefined && rawPack !== "" && rawPack !== "default") {
      throw corrupt("Session lock with mode none cannot carry persona_pack", p);
    }
    return {
      schema: 1,
      session_id: sessionId,
      mode,
      source,
      anchor_id: null,
      bound_at: obj["bound_at"],
    };
  }

  if (typeof obj["identity_uid"] !== "string" || obj["identity_uid"] === "") {
    throw corrupt("Session lock missing identity_uid", p);
  }
  if (typeof obj["identity_id"] !== "string") {
    throw corrupt("Session lock missing identity_id", p);
  }
  if (typeof obj["persona_digest"] !== "string") {
    throw corrupt("Session lock missing persona_digest", p);
  }
  const switches = parsePersonaSwitches(obj["persona_switches"], p);
  return {
    schema: 1,
    session_id: sessionId,
    mode,
    source,
    anchor_id: anchorId,
    bound_at: obj["bound_at"],
    identity_uid: obj["identity_uid"],
    identity_id: obj["identity_id"],
    persona_digest: obj["persona_digest"],
    ...(rawPack !== undefined ? { persona_pack: rawPack } : {}),
    ...(switches !== undefined && switches.length > 0 ? { persona_switches: switches } : {}),
  };
}

function readLockFile(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new AgentIdentityError(
      "STATE_IO_ERROR",
      `Cannot read session lock (please retry): ${(err as Error).message}`
    );
  }
}

/**
 * Read an existing session lock. Returns null when absent; throws
 * `STATE_IO_ERROR` for transient read failures (retry) and
 * `SESSION_STATE_CORRUPT` when the file is invalid JSON or fails validation.
 */
export function readSessionLock(
  stateDir: string,
  sessionId: string
): SessionLock | null {
  const p = sessionLockPath(stateDir, sessionId);
  const raw = readLockFile(p);
  if (raw === null) return null;
  const lock = parseSessionLockRecord(raw, p);
  if (lock.session_id !== sessionId) {
    throw corrupt("Session lock session_id mismatch", p);
  }
  return lock;
}

export const MAX_ANCHOR_DEPTH = 32;

/**
 * P3-gamma: resolve the anchor scope from a session lock by walking
 * `anchor_id` links. Pure read-only; never writes or rewrites a lock.
 * Returns ids in walk order (current session first), includes the starting id
 * even when no lock exists for it (the anchor id recorded by its child still
 * names that conversation). Stops at depth 32 / cycles / a missing ancestor
 * lock. Corrupt locks and IO failures propagate from readSessionLock.
 */
export function resolveAnchorChain(
  stateDir: string,
  sessionId: string,
  maxDepth: number = MAX_ANCHOR_DEPTH
): string[] {
  if (typeof sessionId !== "string" || sessionId === "") return [];
  const limit =
    Number.isInteger(maxDepth) && maxDepth > 0
      ? Math.min(maxDepth, MAX_ANCHOR_DEPTH)
      : MAX_ANCHOR_DEPTH;
  const scope: string[] = [];
  const visited = new Set<string>();
  let current: string = sessionId;
  let lock: SessionLock | null = readSessionLock(stateDir, current);
  while (current !== "" && scope.length < limit && !visited.has(current)) {
    visited.add(current);
    scope.push(current);
    if (lock === null) break;
    if (lock.mode !== "identity" || lock.anchor_id === null) break;
    const next = lock.anchor_id;
    lock = readSessionLock(stateDir, next);
    current = next;
  }
  return scope;
}

function describeChoice(choice: SessionChoice): string {
  if (choice.mode === "none") return "none";
  const anchor = (choice.anchorId ?? null) === null ? "" : `, anchor ${choice.anchorId}`;
  return `identity ${choice.identityId} (uid ${choice.identityUid}${anchor})`;
}

function describeLock(lock: SessionLock): string {
  if (lock.mode === "none") return "none";
  const anchor = lock.anchor_id === null ? "" : `, anchor ${lock.anchor_id}`;
  return `identity ${lock.identity_id} (uid ${lock.identity_uid}${anchor})`;
}

/** The initial binding a fresh session can take. `none` means explicitly disabled. */
export type SessionChoice =
  | {
      mode: "identity";
      identityUid: string;
      identityId: string;
      personaDigest: string;
      anchorId?: string | null;
      source?: LockSource;
      /** Persona pack slug; absent / `default` is written as the legacy implicit default. */
      personaPack?: string | null;
    }
  | { mode: "none"; source?: LockSource };

export interface BindChoiceResult {
  created: boolean;
  lock: SessionLock;
}

/**
 * Strict first-writer-wins choice binding (O_EXCL).
 *
 * - No record yet -> write it atomically and return `{ created: true }`.
 * - Same record already present (same mode, identity uid/id and anchor id) ->
 *   idempotent `{ created: false }`; the file is not rewritten.
 * - Any other existing record (another identity, another anchor, identity vs
 *   none) -> `SESSION_IDENTITY_LOCKED`.
 *
 * Transient I/O failures surface as `STATE_IO_ERROR` (retryable).
 */
export function bindChoice(
  stateDir: string,
  sessionId: string,
  choice: SessionChoice
): BindChoiceResult {
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new AgentIdentityError("INVALID_ARGS", "Session id is required.");
  }
  if (choice.mode !== "identity" && choice.mode !== "none") {
    throw new AgentIdentityError("INVALID_ARGS", "Session choice mode must be identity or none.");
  }
  let record: SessionLock;
  if (choice.mode === "none") {
    record = {
      schema: 1,
      session_id: sessionId,
      mode: "none",
      source: choice.source ?? "explicit",
      anchor_id: null,
      bound_at: new Date().toISOString(),
    };
  } else {
    const anchorId = choice.anchorId ?? null;
    if (anchorId !== null && (typeof anchorId !== "string" || anchorId === "")) {
      throw new AgentIdentityError("INVALID_ARGS", "anchorId must be null or a non-empty string.");
    }
    if (
      typeof choice.identityUid !== "string" ||
      choice.identityUid === "" ||
      typeof choice.identityId !== "string" ||
      choice.identityId === ""
    ) {
      throw new AgentIdentityError("INVALID_ARGS", "identity mode requires identityUid and identityId.");
    }
    let personaPack: string | undefined;
    if (choice.personaPack !== undefined && choice.personaPack !== null) {
      if (typeof choice.personaPack !== "string" || choice.personaPack === "") {
        throw new AgentIdentityError("INVALID_ARGS", "personaPack must be a non-empty slug.");
      }
      if (choice.personaPack !== "default") personaPack = choice.personaPack;
    }
    record = {
      schema: 1,
      session_id: sessionId,
      mode: "identity",
      source: choice.source ?? "explicit",
      anchor_id: anchorId,
      bound_at: new Date().toISOString(),
      identity_uid: choice.identityUid,
      identity_id: choice.identityId,
      persona_digest: choice.personaDigest,
      ...(personaPack !== undefined ? { persona_pack: personaPack } : {}),
    };
  }
  const content = JSON.stringify(record, null, 2) + "\n";
  const p = sessionLockPath(stateDir, sessionId);
  let created: boolean;
  try {
    created = writeFileExclusive(p, content);
  } catch (err) {
    throw new AgentIdentityError(
      "STATE_IO_ERROR",
      `Cannot write session lock (please retry): ${(err as Error).message}`
    );
  }
  if (created) {
    return { created: true, lock: record };
  }
  const existing = readSessionLock(stateDir, sessionId);
  if (existing === null) {
    throw new AgentIdentityError(
      "STATE_IO_ERROR",
      "Session lock changed concurrently; please retry."
    );
  }
  const requestedAnchor = record.mode === "identity" ? record.anchor_id : null;
  const same =
    existing.mode === record.mode &&
    (record.mode === "none" ||
      (existing.identity_uid === record.identity_uid &&
        existing.identity_id === record.identity_id &&
        existing.anchor_id === requestedAnchor &&
        (existing.persona_pack ?? "default") === (record.persona_pack ?? "default")));
  if (!same) {
    throw new AgentIdentityError(
      "SESSION_IDENTITY_LOCKED",
      `Session is already locked to ${describeLock(existing)}; cannot change to ${describeChoice(choice)}.`
    );
  }
  return { created: false, lock: existing };
}

export interface BindSessionOptions {
  /** Defaults to `legacy` (v0.2.1 callers). */
  source?: LockSource;
  /** Defaults to null. */
  anchorId?: string | null;
  /** P4-D3a: persona pack slug; absent / `default` is written as the implicit default. */
  personaPack?: string | null;
}

/**
 * Legacy-compatible identity binding: first writer wins (O_EXCL); an existing
 * lock with the same `identity_uid` is idempotent and is NOT rewritten (its
 * `source`, `anchor_id`, `bound_at` and digest stay untouched). A lock bound to
 * another uid or to `none` throws `SESSION_IDENTITY_LOCKED`.
 */
export function bindSession(
  stateDir: string,
  sessionId: string,
  identityUid: string,
  identityId: string,
  personaDigest: string,
  options: BindSessionOptions = {}
): { created: boolean } {
  const anchorId = options.anchorId ?? null;
  if (anchorId !== null && (typeof anchorId !== "string" || anchorId === "")) {
    throw new AgentIdentityError("INVALID_ARGS", "anchorId must be null or a non-empty string.");
  }
  let personaPack: string | undefined;
  if (options.personaPack !== undefined && options.personaPack !== null) {
    if (typeof options.personaPack !== "string" || options.personaPack === "") {
      throw new AgentIdentityError("INVALID_ARGS", "personaPack must be a non-empty slug.");
    }
    if (options.personaPack !== "default") personaPack = options.personaPack;
  }
  const record: SessionLock = {
    schema: 1,
    session_id: sessionId,
    mode: "identity",
    source: options.source ?? "legacy",
    anchor_id: anchorId,
    bound_at: new Date().toISOString(),
    identity_uid: identityUid,
    identity_id: identityId,
    persona_digest: personaDigest,
    ...(personaPack !== undefined ? { persona_pack: personaPack } : {}),
  };
  const content = JSON.stringify(record, null, 2) + "\n";
  const p = sessionLockPath(stateDir, sessionId);
  if (writeFileExclusive(p, content)) return { created: true };

  const existing = readSessionLock(stateDir, sessionId);
  if (existing === null) {
    throw new AgentIdentityError(
      "STATE_IO_ERROR",
      "Session lock changed concurrently; please retry."
    );
  }
  if (existing.mode === "none") {
    throw new AgentIdentityError(
      "SESSION_IDENTITY_LOCKED",
      `Session is locked to no identity; cannot bind identity ${identityId}.`
    );
  }
  if (existing.identity_uid !== identityUid) {
    throw new AgentIdentityError(
      "SESSION_IDENTITY_LOCKED",
      `Session is bound to another identity (uid ${existing.identity_uid}).`
    );
  }
  if ((existing.persona_pack ?? "default") !== (record.persona_pack ?? "default")) {
    throw new AgentIdentityError(
      "SESSION_IDENTITY_LOCKED",
      `Session is bound to another persona pack (${existing.persona_pack ?? "default"}); cannot change to ${record.persona_pack ?? "default"}.`
    );
  }
  return { created: false };
}

export function sessionHash(sessionId: string): string {
  return sha256(sessionId);
}

/**
 * P4-D3.1: switch the persona pack of an already locked identity session.
 *
 * - The identity (`identity_uid`, `identity_id`, `anchor_id`, `source`,
 *   `bound_at`) is never touched; only `persona_pack` and `persona_switches`
 *   are updated, plus `persona_digest` for the new pack's text.
 * - Validation (does the pack exist / parse / match budget) is the caller's
 *   job before calling; this function only enforces the lock shape.
 * - Re-selecting the current pack is idempotent: nothing is written.
 * - The new lock is serialized, re-parsed (so what is written is exactly what
 *   can be read) and written via temp file + rename.
 * - Returns `{ changed: false, seq: null }` on idempotent no-op, `{ changed: true,
 *   seq, lock }` when a switch was appended.
 */
export function switchPersonaPack(
  stateDir: string,
  sessionId: string,
  targetPack: string,
  opts: { personaDigest: string; by?: string; at?: string }
): { changed: boolean; seq: number | null; lock: SessionLock } {
  if (typeof sessionId !== "string" || sessionId === "") {
    throw new AgentIdentityError("INVALID_ARGS", "Session id is required.");
  }
  if (typeof targetPack !== "string" || targetPack === "" || !PACK_SLUG.test(targetPack)) {
    throw new AgentIdentityError("INVALID_ARGS", "targetPack must be a non-empty pack slug.");
  }
  if (typeof opts.personaDigest !== "string" || opts.personaDigest === "") {
    throw new AgentIdentityError("INVALID_ARGS", "personaDigest is required.");
  }
  const existing = readSessionLock(stateDir, sessionId);
  if (existing === null) {
    throw new AgentIdentityError(
      "SESSION_NOT_LOCKED",
      `Session ${sessionId} has no lock; choose an identity first (choice set).`
    );
  }
  if (existing.mode === "none") {
    throw new AgentIdentityError(
      "SESSION_IDENTITY_LOCKED",
      "Session is locked to no identity; cannot switch persona pack."
    );
  }
  const current = normalizePackSlug(existing.persona_pack);
  if (current === targetPack) {
    return { changed: false, seq: null, lock: existing };
  }
  const history = existing.persona_switches ? [...existing.persona_switches] : [];
  const seq = history.length + 1;
  const entry: PersonaSwitch = {
    seq,
    from: current,
    to: targetPack,
    at: opts.at ?? new Date().toISOString(),
    ...(opts.by !== undefined ? { by: opts.by } : {}),
  };
  history.push(entry);
  const next: SessionLock = {
    ...existing,
    persona_pack: targetPack === "default" ? undefined : targetPack,
    persona_digest: opts.personaDigest,
    persona_switches: history,
  };
  if (next.persona_pack === undefined) delete next.persona_pack;
  const serialized = JSON.stringify(next, null, 2) + "\n";
  const p = sessionLockPath(stateDir, sessionId);
  // Round-trip through the parser: what is written is exactly what can be read.
  const parsed = parseSessionLockRecord(serialized, p);
  if (parsed.session_id !== sessionId) {
    throw corrupt("Session lock session_id mismatch", p);
  }
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(parsed, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, p);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw new AgentIdentityError(
      "STATE_IO_ERROR",
      `Cannot write session lock (please retry): ${(err as Error).message}`
    );
  }
  return { changed: true, seq, lock: parsed };
}
