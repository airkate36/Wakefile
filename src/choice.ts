import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { AgentIdentityError, isAgentIdentityError } from "./errors.js";
import type { ErrorCode } from "./errors.js";
import {
  listIdentities,
  parseIdentityJson,
  resolveIdentityDir,
  validateIdentityPaths,
} from "./identity.js";
import { loadPersonaPack, listPersonaPacks } from "./persona-pack.js";
import { DEFAULT_PERSONA_PACK_SLUG } from "./persona-pack.js";
import { loadWakeConfig } from "./wake.js";
import {
  bindChoice,
  readSessionLock,
  sessionLockPath,
  switchPersonaPack,
  type LockSource,
  type PersonaSwitch,
  type SessionLock,
} from "./session.js";
import type { IdentityConfig } from "./types.js";
import { sha256Hex } from "./util/text.js";
import { parseJsonText, stripBom } from "./util/fs.js";

/**
 * P3 data layer: per-session identity selection (pending) and its resolution.
 *
 * Everything here lives under the plugin's own `stateDir` and never touches
 * the DSH session log. All functions are shared by the Host adapter and (via
 * the Host) the P3-beta Client, so validation has exactly one implementation.
 */

export type PendingMode = "identity" | "none";

export interface PendingChoice {
  schema: 1;
  session_id: string;
  mode: PendingMode;
  identity_id: string | null;
  anchor_id: string | null;
  selected_at: string;
  /**
   * P4-D3a: persona pack slug. Always concrete on records returned by the
   * parser (`default` when absent / empty / literally "default"); on disk the
   * default is omitted to keep old snapshots byte-compatible.
   */
  persona_pack?: string;
}

export interface ChoiceProblem {
  code: ErrorCode;
  message: string;
}

function problem(code: ErrorCode, message: string): AgentIdentityError {
  return new AgentIdentityError(code, message);
}

export function toChoiceProblem(error: unknown): ChoiceProblem {
  if (isAgentIdentityError(error)) return { code: error.code, message: error.message };
  return { code: "STATE_IO_ERROR", message: error instanceof Error ? error.message : String(error) };
}

/** True when the error means "the user-selected thing is invalid" (reject the step). */
export function isInvalidChoiceError(error: unknown): boolean {
  return (
    isAgentIdentityError(error) &&
    (error.code === "IDENTITY_NOT_FOUND" ||
      error.code === "IDENTITY_INVALID" ||
      error.code === "ANCHOR_UNAVAILABLE" ||
      error.code === "ANCHOR_IDENTITY_MISSING" ||
      error.code === "ANCHOR_IDENTITY_CONFLICT" ||
      error.code === "PENDING_INVALID")
  );
}

/** Errors that mean a transient state-store failure: retry, never treat as "absent". */
export function isRetryableStateError(error: unknown): boolean {
  return isAgentIdentityError(error) && error.code === "STATE_IO_ERROR";
}

// ---------------------------------------------------------------------------
// Pending store: stateDir/pending/<sha256(sessionId)>.json
// ---------------------------------------------------------------------------

export function pendingPath(stateDir: string, sessionId: string): string {
  const h = createHash("sha256").update(sessionId, "utf8").digest("hex");
  return path.join(stateDir, "pending", `${h}.json`);
}

const PENDING_KEYS = new Set([
  "schema",
  "session_id",
  "identity_id",
  "mode",
  "anchor_id",
  "selected_at",
  "persona_pack",
]);

/** Normalize an optional persona pack value: absent / empty / "default" => `default`. */
export function normalizePersonaPack(value: string | null | undefined): string {
  if (value === undefined || value === null || value === "" || value === DEFAULT_PERSONA_PACK_SLUG) {
    return DEFAULT_PERSONA_PACK_SLUG;
  }
  return value;
}

/** Validate the raw JSON of a pending record. Pure. Throws `PENDING_INVALID`. */
export function parsePending(raw: string, expectedSessionId?: string): PendingChoice {
  let data: unknown;
  try {
    data = parseJsonText(raw);
  } catch {
    throw problem("PENDING_INVALID", "pending record is not valid JSON");
  }
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw problem("PENDING_INVALID", "pending record is not an object");
  }
  const obj = data as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!PENDING_KEYS.has(key)) {
      throw problem("PENDING_INVALID", `pending record has unknown field: ${key}`);
    }
  }
  if (obj["schema"] !== 1) {
    throw problem("PENDING_INVALID", `pending record schema must be 1`);
  }
  const sessionId = obj["session_id"];
  if (typeof sessionId !== "string" || sessionId === "") {
    throw problem("PENDING_INVALID", "pending record missing session_id");
  }
  if (expectedSessionId !== undefined && sessionId !== expectedSessionId) {
    throw problem("PENDING_INVALID", "pending record session_id mismatch");
  }
  const mode = obj["mode"];
  if (mode !== "identity" && mode !== "none") {
    throw problem("PENDING_INVALID", "pending record mode must be identity or none");
  }
  if (typeof obj["selected_at"] !== "string" || obj["selected_at"] === "") {
    throw problem("PENDING_INVALID", "pending record missing selected_at");
  }
  const rawIdentity = obj["identity_id"];
  const rawAnchor = obj["anchor_id"];
  const rawPack = obj["persona_pack"];
  if (rawPack !== undefined && typeof rawPack !== "string") {
    throw problem("PENDING_INVALID", "pending record persona_pack must be a string");
  }
  if (mode === "none") {
    if (rawIdentity !== null && rawIdentity !== undefined) {
      throw problem("PENDING_INVALID", "pending record with mode none cannot carry identity_id");
    }
    if (rawAnchor !== null && rawAnchor !== undefined) {
      throw problem("PENDING_INVALID", "pending record with mode none cannot carry anchor_id");
    }
    if (
      rawPack !== undefined &&
      rawPack !== "" &&
      rawPack !== DEFAULT_PERSONA_PACK_SLUG
    ) {
      throw problem("PENDING_INVALID", "pending record with mode none cannot carry persona_pack");
    }
    return {
      schema: 1,
      session_id: sessionId,
      mode: "none",
      identity_id: null,
      anchor_id: null,
      selected_at: obj["selected_at"],
      persona_pack: DEFAULT_PERSONA_PACK_SLUG,
    };
  }
  if (typeof rawIdentity !== "string" || rawIdentity === "") {
    throw problem("PENDING_INVALID", "pending record with mode identity requires identity_id");
  }
  let anchorId: string | null;
  if (rawAnchor === undefined || rawAnchor === null) anchorId = null;
  else if (typeof rawAnchor === "string" && rawAnchor !== "") anchorId = rawAnchor;
  else throw problem("PENDING_INVALID", "pending record anchor_id must be null or a non-empty string");
  return {
    schema: 1,
    session_id: sessionId,
    mode: "identity",
    identity_id: rawIdentity,
    anchor_id: anchorId,
    selected_at: obj["selected_at"],
    persona_pack: normalizePersonaPack(rawPack),
  };
}

function readPendingRaw(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "EISDIR") {
      throw problem("PENDING_INVALID", `pending record path is not a file: ${p}`);
    }
    throw problem(
      "STATE_IO_ERROR",
      `Cannot read pending record (please retry): ${(err as Error).message}`
    );
  }
}

/**
 * Read the pending selection for a session. `null` means "no pending record"
 * (workspace default). A corrupt record throws `PENDING_INVALID`; a transient
 * I/O failure throws `STATE_IO_ERROR` (retryable). Never silently falls back.
 */
export function readPendingChoice(stateDir: string, sessionId: string): PendingChoice | null {
  const p = pendingPath(stateDir, sessionId);
  const raw = readPendingRaw(p);
  if (raw === null) return null;
  return parsePending(raw, sessionId);
}

/**
 * Atomically write (create or overwrite) a pending record. The caller must
 * validate the choice first (`validateChoice`); this function only enforces
 * the record shape and never accepts an unvalidated identity.
 */
export function writePendingRecord(
  stateDir: string,
  sessionId: string,
  choice: {
    mode: PendingMode;
    identityId?: string | null;
    anchorId?: string | null;
    personaPack?: string | null;
  },
  selectedAt: string = new Date().toISOString()
): PendingChoice {
  const personaPack = normalizePersonaPack(choice.personaPack);
  const record: PendingChoice = {
    schema: 1,
    session_id: sessionId,
    mode: choice.mode,
    identity_id: choice.mode === "identity" ? (choice.identityId ?? null) : null,
    anchor_id:
      choice.mode === "identity" ? (choice.anchorId ?? null) : null,
    selected_at: selectedAt,
    ...(choice.mode === "identity" ? { persona_pack: personaPack } : {}),
  };
  // Round-trip through the parser so what is written is exactly what can be read.
  const validated = parsePending(JSON.stringify(record), sessionId);
  // On disk the implicit default is omitted so old pending snapshots stay unchanged.
  const onDisk: Record<string, unknown> = { ...validated };
  if (validated.persona_pack === DEFAULT_PERSONA_PACK_SLUG) {
    delete onDisk["persona_pack"];
  }
  const p = pendingPath(stateDir, sessionId);
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
  } catch (err) {
    throw problem("STATE_IO_ERROR", `Cannot prepare pending store (please retry): ${(err as Error).message}`);
  }
  const tmp = `${p}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(onDisk, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, p);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* best effort */
    }
    throw problem("STATE_IO_ERROR", `Cannot write pending record (please retry): ${(err as Error).message}`);
  }
  return validated;
}

/** Delete the pending record (choosing "workspace default"). Missing is fine. */
export function clearPendingChoice(stateDir: string, sessionId: string): void {
  const p = pendingPath(stateDir, sessionId);
  try {
    fs.rmSync(p, { force: true });
  } catch (err) {
    throw problem("STATE_IO_ERROR", `Cannot clear pending record (please retry): ${(err as Error).message}`);
  }
}

// ---------------------------------------------------------------------------
// Priority (pure)
// ---------------------------------------------------------------------------

export type ChoiceDecision =
  | { kind: "explicit-identity"; identityId: string; anchorId: string | null }
  | { kind: "explicit-none" }
  | { kind: "workspace"; identityId: string }
  | { kind: "none" };

/**
 * Pure priority resolution: explicit identity / anchor / explicit none beats the
 * workspace default; `none` beats the workspace map; otherwise no injection.
 * An invalid pending record never reaches this function (parsing throws first).
 */
export function resolveChoicePriority(
  pending: PendingChoice | null,
  workspaceIdentity: string | null
): ChoiceDecision {
  if (pending !== null) {
    if (pending.mode === "none") return { kind: "explicit-none" };
    return {
      kind: "explicit-identity",
      identityId: pending.identity_id!,
      anchorId: pending.anchor_id,
    };
  }
  if (typeof workspaceIdentity === "string" && workspaceIdentity.trim() !== "") {
    return { kind: "workspace", identityId: workspaceIdentity.trim() };
  }
  return { kind: "none" };
}

// ---------------------------------------------------------------------------
// Validation (single source of truth)
// ---------------------------------------------------------------------------

function readIdentityJson(identityDir: string): string {
  const file = path.join(identityDir, "identity.json");
  try {
    return fs.readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") {
      throw problem("IDENTITY_NOT_FOUND", `No identity.json in ${identityDir}`);
    }
    throw problem(
      "STATE_IO_ERROR",
      `Cannot read identity.json in ${identityDir} (please retry): ${(err as Error).message}`
    );
  }
}

function parseValidIdentity(identityDir: string, raw: string): IdentityConfig {
  try {
    const cfg = parseIdentityJson(raw);
    validateIdentityPaths(identityDir, cfg);
    return cfg;
  } catch (err) {
    throw problem(
      "IDENTITY_INVALID",
      `identity.json in ${identityDir} is invalid: ${(err as Error).message}`
    );
  }
}

/**
 * Load and validate one identity for selection: missing file ->
 * `IDENTITY_NOT_FOUND`, unreadable file -> `STATE_IO_ERROR`, bad JSON/schema ->
 * `IDENTITY_INVALID`. When `expectedId` is given the config's id must match it.
 */
export function loadChoiceIdentity(identityDir: string, expectedId?: string): IdentityConfig {
  const raw = readIdentityJson(identityDir);
  const cfg = parseValidIdentity(identityDir, raw);
  if (expectedId !== undefined && cfg.id !== expectedId) {
    throw problem(
      "IDENTITY_INVALID",
      `identity.json id ${JSON.stringify(cfg.id)} does not match directory ${JSON.stringify(expectedId)}`
    );
  }
  return cfg;
}

export interface ValidatedIdentityChoice {
  mode: "identity";
  source: "explicit" | "workspace";
  identityId: string;
  identityUid: string;
  identityDir: string;
  cfg: IdentityConfig;
  personaDigest: string;
  /** P4-D3a: concrete persona pack slug (never empty; `default` = legacy persona). */
  personaPack: string;
  anchorId: string | null;
}

export interface ValidatedNoneChoice {
  mode: "none";
  source: "explicit";
}

export type ValidatedChoice = ValidatedIdentityChoice | ValidatedNoneChoice;

export interface ValidateChoiceInput {
  stateDir: string;
  identitiesDir: string;
  choice:
    | {
        mode: "identity";
        identityId?: string;
        anchorId?: string | null;
        source?: "explicit" | "workspace";
        /** Absent / null = unspecified (default alone, inherit anchor pack when anchored). */
        personaPack?: string | null;
      }
    | { mode: "none" };
}

function personaDigestOf(identityDir: string, cfg: IdentityConfig, packSlug: string): string {
  try {
    return sha256Hex(loadPersonaPack(identityDir, cfg, packSlug).text);
  } catch (err) {
    if (isRetryableStateError(err)) throw err;
    throw problem(
      "IDENTITY_INVALID",
      `identity ${cfg.id} persona pack ${JSON.stringify(packSlug)} cannot be loaded: ${(err as Error).message}`
    );
  }
}

function resolveAnchor(
  stateDir: string,
  identitiesDir: string,
  anchorId: string,
  explicitIdentityId: string | null
): {
  identityId: string;
  identityDir: string;
  cfg: IdentityConfig;
  /** Raw `persona_pack` from the anchor lock; undefined = old lock (default). */
  lockedPersonaPack: string | undefined;
} {
  let lock: SessionLock | null;
  try {
    lock = readSessionLock(stateDir, anchorId);
  } catch (err) {
    if (isRetryableStateError(err)) throw err;
    throw problem(
      "ANCHOR_UNAVAILABLE",
      `anchor session ${anchorId} binding is unreadable: ${(err as Error).message}`
    );
  }
  if (lock === null) {
    throw problem("ANCHOR_UNAVAILABLE", `anchor session ${anchorId} has no binding record`);
  }
  if (lock.mode !== "identity" || !lock.identity_id || !lock.identity_uid) {
    throw problem("ANCHOR_UNAVAILABLE", `anchor session ${anchorId} is not bound to an identity`);
  }
  if (explicitIdentityId !== null && explicitIdentityId !== lock.identity_id) {
    throw problem(
      "ANCHOR_IDENTITY_CONFLICT",
      `identity ${JSON.stringify(explicitIdentityId)} conflicts with anchor ${anchorId} bound to ${JSON.stringify(lock.identity_id)}`
    );
  }
  const identityId = lock.identity_id;
  let identityDir: string;
  try {
    identityDir = resolveIdentityDir(identityId, identitiesDir);
  } catch {
    throw problem(
      "ANCHOR_IDENTITY_MISSING",
      `anchor ${anchorId} identity ${JSON.stringify(identityId)} cannot be resolved`
    );
  }
  let cfg: IdentityConfig;
  try {
    cfg = loadChoiceIdentity(identityDir, identityId);
  } catch (err) {
    if (isRetryableStateError(err)) throw err;
    throw problem(
      "ANCHOR_IDENTITY_MISSING",
      `anchor ${anchorId} identity ${JSON.stringify(identityId)} is missing or unreadable: ${(err as Error).message}`
    );
  }
  if (cfg.uid !== lock.identity_uid) {
    throw problem(
      "ANCHOR_IDENTITY_MISSING",
      `anchor ${anchorId} identity ${JSON.stringify(identityId)} was replaced (uid ${cfg.uid} != ${lock.identity_uid})`
    );
  }
  return { identityId, identityDir, cfg, lockedPersonaPack: lock.persona_pack };
}

/**
 * Validate a desired selection. Used before writing pending, when reading a
 * pending record, and right before the step commits. Never writes anything.
 *
 * Errors: IDENTITY_NOT_FOUND / IDENTITY_INVALID for the selected identity,
 * ANCHOR_UNAVAILABLE / ANCHOR_IDENTITY_MISSING / ANCHOR_IDENTITY_CONFLICT for
 * an anchor, STATE_IO_ERROR for transient read failures (retry).
 */
export function validateChoice(input: ValidateChoiceInput): ValidatedChoice {
  const { stateDir, identitiesDir, choice } = input;
  if (choice.mode === "none") {
    return { mode: "none", source: "explicit" };
  }
  const requestedId = choice.identityId;
  const anchorId = choice.anchorId ?? null;
  const source = choice.source ?? "explicit";
  const rawRequestedPack = choice.personaPack;
  if (
    rawRequestedPack !== undefined &&
    rawRequestedPack !== null &&
    typeof rawRequestedPack !== "string"
  ) {
    throw problem("INVALID_ARGS", "personaPack must be a non-empty string when provided.");
  }
  const explicitPack =
    rawRequestedPack === undefined || rawRequestedPack === null
      ? undefined
      : rawRequestedPack;

  if (anchorId !== null) {
    if (typeof anchorId !== "string" || anchorId === "") {
      throw problem("INVALID_ARGS", "anchorId must be null or a non-empty string.");
    }
    // When an explicit identity is given alongside the anchor it must agree
    // with the anchor's bound identity; a mismatch is ANCHOR_IDENTITY_CONFLICT.
    // Without an explicit identity the anchor's own binding is inherited.
    const explicitId =
      requestedId === undefined || requestedId === null || requestedId === ""
        ? null
        : requestedId;
    const anchor = resolveAnchor(stateDir, identitiesDir, anchorId, explicitId);
    // P4-D3a: an unspecified pack inherits the anchor lock's pack (old locks =
    // default); an explicit pack always wins (same identity may use another pack
    // in a new session). An empty pack on the anchor lock stays empty here so it
    // surfaces as an invalid pack instead of silently becoming default.
    const pack =
      explicitPack !== undefined
        ? explicitPack
        : anchor.lockedPersonaPack === undefined
          ? DEFAULT_PERSONA_PACK_SLUG
          : anchor.lockedPersonaPack;
    const digest = personaDigestOf(anchor.identityDir, anchor.cfg, pack);
    return {
      mode: "identity",
      source,
      identityId: anchor.identityId,
      identityUid: anchor.cfg.uid,
      identityDir: anchor.identityDir,
      cfg: anchor.cfg,
      personaDigest: digest,
      personaPack: pack,
      anchorId,
    };
  }
  if (typeof requestedId !== "string" || requestedId.trim() === "") {
    throw problem("INVALID_ARGS", "identityId must be a non-empty slug (or provide anchorId).");
  }

  const identityDir = resolveIdentityDir(requestedId, identitiesDir);
  // Slug form must match the directory (and config id); an explicit path is
  // trusted to name the identity directory (cfg.id may legitimately differ
  // from the folder name only for CLI path usage, which we still accept).
  const looksLikePath =
    path.isAbsolute(requestedId) || requestedId.includes("/") || requestedId.includes("\\");
  const cfg = loadChoiceIdentity(identityDir, looksLikePath ? undefined : requestedId);
  const pack = explicitPack ?? DEFAULT_PERSONA_PACK_SLUG;
  const digest = personaDigestOf(identityDir, cfg, pack);
  return {
    mode: "identity",
    source,
    identityId: cfg.id,
    identityUid: cfg.uid,
    identityDir,
    cfg,
    personaDigest: digest,
    personaPack: pack,
    anchorId: null,
  };
}

/** Validate a pending record's selection (same errors as `validateChoice`). */
export function validatePendingChoice(input: {
  stateDir: string;
  identitiesDir: string;
  pending: PendingChoice;
}): ValidatedChoice {
  const { pending } = input;
  if (pending.mode === "none") return { mode: "none", source: "explicit" };
  // Pending records carry a concrete pack (normalized on read): absent/empty
  // means default and is passed explicitly so it never inherits from an anchor.
  const personaPack = normalizePersonaPack(pending.persona_pack);
  // Pending identity_id is always a slug written by the Host from cfg.id.
  // A pending record that carries an explicit identity plus an anchor must
  // agree with the anchor's bound identity, else ANCHOR_IDENTITY_CONFLICT.
  const anchorId = pending.anchor_id;
  if (anchorId !== null) {
    return validateChoice({
      stateDir: input.stateDir,
      identitiesDir: input.identitiesDir,
      choice: {
        mode: "identity",
        identityId: pending.identity_id!,
        anchorId,
        personaPack,
        source: "explicit",
      },
    });
  }
  return validateChoice({
    stateDir: input.stateDir,
    identitiesDir: input.identitiesDir,
    choice: { mode: "identity", identityId: pending.identity_id!, personaPack, source: "explicit" },
  });
}

/**
 * Validate, then atomically overwrite the pending record. An invalid choice
 * throws before anything is written (an older valid pending record stays).
 */
export function writePendingChoice(input: {
  stateDir: string;
  identitiesDir: string;
  sessionId: string;
  choice:
    | {
        mode: "identity";
        identityId?: string;
        anchorId?: string | null;
        personaPack?: string | null;
      }
    | { mode: "none" };
}): { pending: PendingChoice; validated: ValidatedIdentityChoice | ValidatedNoneChoice } {
  const { stateDir, identitiesDir, sessionId, choice } = input;
  if (typeof sessionId !== "string" || sessionId === "") {
    throw problem("INVALID_ARGS", "Session id is required.");
  }
  if (
    choice.mode === "identity" &&
    typeof choice.identityId === "string" &&
    (path.isAbsolute(choice.identityId) ||
      choice.identityId.includes("/") ||
      choice.identityId.includes("\\"))
  ) {
    throw problem("INVALID_ARGS", "identityId must be a non-empty slug.");
  }
  let existingLock: SessionLock | null;
  try {
    existingLock = readSessionLock(stateDir, sessionId);
  } catch (error) {
    throw problem("STATE_IO_ERROR", `Cannot read session lock: ${(error as Error).message}`);
  }
  if (existingLock !== null) {
    throw problem("SESSION_IDENTITY_LOCKED", "This session is already locked to its identity choice.");
  }
  const validated = validateChoice({
    stateDir,
    identitiesDir,
    choice:
      choice.mode === "none"
        ? { mode: "none" }
        : {
            ...choice,
            // P4-D3a: an explicitly supplied empty pack means default (pending
            // normalization). `undefined`/`null` stay unspecified so an anchored
            // choice without a pack inherits the anchor lock's pack.
            ...(choice.personaPack === undefined || choice.personaPack === null
              ? {}
              : { personaPack: normalizePersonaPack(choice.personaPack) }),
            source: "explicit",
          } satisfies ValidateChoiceInput["choice"],
  });
  const pending = writePendingRecord(
    stateDir,
    sessionId,
    validated.mode === "none"
      ? { mode: "none" }
      : {
          mode: "identity",
          identityId: validated.identityId,
          anchorId: validated.anchorId,
          personaPack: validated.personaPack,
        }
  );
  return { pending, validated };
}

// ---------------------------------------------------------------------------
// Host-facing queries for the P3-beta selector
// ---------------------------------------------------------------------------

export interface ChoiceIdentitySummary {
  id: string;
  name: string | null;
  uid: string | null;
  valid: boolean;
  error?: ChoiceProblem;
  /** P4-D3a: persona pack summaries (only on valid identities). */
  persona_packs?: PersonaPackSummary[];
}

/** Short persona pack summary exposed to choice/RPC clients. */
export interface PersonaPackSummary {
  slug: string;
  name: string;
  description: string;
  isDefault: boolean;
}

/** List identities under `identitiesDir`, including invalid ones with a reason. */
export function listChoiceIdentities(input: { identitiesDir: string }): ChoiceIdentitySummary[] {
  const out: ChoiceIdentitySummary[] = [];
  let slugs: string[];
  try {
    slugs = listIdentities(input.identitiesDir);
  } catch (err) {
    throw problem("STATE_IO_ERROR", `Cannot list identities (please retry): ${(err as Error).message}`);
  }
  for (const slug of slugs) {
    const dir = path.join(input.identitiesDir, slug);
    try {
      const cfg = loadChoiceIdentity(dir, slug);
      let packs: PersonaPackSummary[];
      try {
        packs = listPersonaPacks(dir, cfg).map((p) => ({
          slug: p.slug,
          name: p.name,
          description: p.description,
          isDefault: p.isDefault,
        }));
      } catch (packErr) {
        if (isRetryableStateError(packErr)) throw packErr;
        throw problem(
          "IDENTITY_INVALID",
          `identity ${cfg.id} persona packs cannot be listed: ${(packErr as Error).message}`
        );
      }
      out.push({ id: cfg.id, name: cfg.name, uid: cfg.uid, valid: true, persona_packs: packs });
    } catch (err) {
      const p = toChoiceProblem(err);
      out.push({
        id: slug,
        name: null,
        uid: null,
        valid: false,
        error: { code: p.code === "STATE_IO_ERROR" ? "IDENTITY_INVALID" : p.code, message: p.message },
      });
    }
  }
  return out;
}

export interface RecentAnchor {
  /** The old DSH session id this anchor refers to. */
  anchor_id: string;
  identity_id: string;
  identity_uid: string;
  bound_at: string;
  /** Fallback caption: short session id + identity name + time (no title source yet). */
  label: string;
  /** Reserved: DSH session titles are not readable from stateDir today. */
  title: null;
  status: "ok" | "stale";
  reason?: { code: ErrorCode; message: string };
  /**
   * v0.4.2: ids of other sessions whose lock carries `anchor_id === anchor_id`
   * (derived live from the lock files, never persisted). Archive state is a
   * Host concern and is applied later by the DSH layer.
   */
  successor_ids: string[];
}

function shortSessionId(sessionId: string): string {
  return sessionId.length > 14 ? `${sessionId.slice(0, 12)}…` : sessionId;
}

/**
 * List recent sessions that were bound to an identity. Reads
 * `stateDir/sessions/*.json` only; old session files are never modified.
 * `status: "stale"` means the anchor can no longer be inherited (identity
 * missing/replaced). Corrupt or non-identity lock files are skipped.
 */
export function listRecentAnchors(input: {
  stateDir: string;
  identitiesDir: string;
  limit?: number;
}): RecentAnchor[] {
  const dir = path.join(input.stateDir, "sessions");
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return [];
    throw problem("STATE_IO_ERROR", `Cannot list session bindings (please retry): ${(err as Error).message}`);
  }
  const anchors: RecentAnchor[] = [];
  const seen = new Set<string>();
  const successorMap = new Map<string, string[]>();
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const p = path.join(dir, name);
    let lock: SessionLock | null;
    try {
      lock = readSessionLockFromFile(p);
    } catch {
      continue;
    }
    if (!lock || lock.mode !== "identity") continue;
    if (seen.has(lock.session_id)) continue;
    seen.add(lock.session_id);
    if (typeof lock.anchor_id === "string" && lock.anchor_id !== "" && lock.anchor_id !== lock.session_id) {
      const list = successorMap.get(lock.anchor_id) ?? [];
      list.push(lock.session_id);
      successorMap.set(lock.anchor_id, list);
    }
    const base: RecentAnchor = {
      anchor_id: lock.session_id,
      identity_id: lock.identity_id!,
      identity_uid: lock.identity_uid!,
      bound_at: lock.bound_at,
      label: `${shortSessionId(lock.session_id)} · ${lock.identity_id} · ${lock.bound_at}`,
      title: null,
      status: "ok",
      successor_ids: [],
    };
    try {
      const dirOf = resolveIdentityDir(lock.identity_id!, input.identitiesDir);
      const cfg = loadChoiceIdentity(dirOf, lock.identity_id);
      if (cfg.uid !== lock.identity_uid) {
        base.status = "stale";
        base.reason = {
          code: "ANCHOR_IDENTITY_MISSING",
          message: `identity ${lock.identity_id} was replaced`,
        };
      }
    } catch (err) {
      base.status = "stale";
      const p2 = toChoiceProblem(err);
      const identityMissing =
        p2.code === "IDENTITY_NOT_FOUND" || p2.code === "IDENTITY_INVALID";
      base.reason = {
        code: identityMissing ? "ANCHOR_IDENTITY_MISSING" : p2.code,
        message: identityMissing
          ? `identity ${lock.identity_id} is missing or invalid`
          : "identity state is temporarily unreadable",
      };
    }
    anchors.push(base);
  }
  for (const a of anchors) {
    a.successor_ids = (successorMap.get(a.anchor_id) ?? []).slice().sort();
  }
  anchors.sort((a, b) => (a.bound_at < b.bound_at ? 1 : a.bound_at > b.bound_at ? -1 : a.anchor_id < b.anchor_id ? -1 : 1));
  return input.limit !== undefined ? anchors.slice(0, Math.max(0, input.limit)) : anchors;
}

function readSessionLockFromFile(p: string): SessionLock | null {
  let raw: string;
  try {
    raw = fs.readFileSync(p, "utf8");
  } catch (err) {
    throw problem("STATE_IO_ERROR", `Cannot read ${p}: ${(err as Error).message}`);
  }
  let data: unknown;
  try {
    data = parseJsonText(raw);
  } catch {
    return null;
  }
  const sessionId = (data as { session_id?: unknown } | null)?.session_id;
  if (typeof sessionId !== "string" || sessionId === "") return null;
  if (sessionLockPath(path.dirname(path.dirname(p)), sessionId) !== p) return null;
  return readSessionLock(path.dirname(path.dirname(p)), sessionId);
}

export type SessionChoiceState =
  | {
      status: "locked";
      mode: "none";
      source: LockSource;
      anchor_id: null;
      bound_at: string;
      persona_pack: string;
    }
  | {
      status: "locked";
      mode: "identity";
      identity_id: string;
      identity_uid: string;
      anchor_id: string | null;
      source: LockSource;
      bound_at: string;
      identity_valid: boolean;
      persona_pack: string;
      /** P4-D3.1: append-only pack switch history of this session (oldest first). */
      persona_switches: PersonaSwitch[];
      persona_switches_ignored?: true;
      problem?: ChoiceProblem;
    }
  | {
      status: "pending";
      mode: "identity";
      identity_id: string;
      identity_uid: string;
      anchor_id: string | null;
      selected_at: string;
      valid: true;
      identity_dir: string;
      persona_pack: string;
    }
  | {
      status: "pending";
      mode: "none";
      selected_at: string;
      valid: true;
      persona_pack: string;
    }
  | {
      status: "workspace";
      mode: "identity";
      identity_id: string;
      identity_uid: string;
      anchor_id: null;
      source: "workspace";
      valid: true;
      identity_dir: string;
      persona_pack: string;
    }
  | { status: "none"; mode: "none"; valid: true; persona_pack: string }
  | {
      status: "invalid";
      /** Where the invalid selection came from. */
      origin: "pending" | "workspace";
      problem: ChoiceProblem;
    };

export interface SessionChoiceStateInput {
  stateDir: string;
  identitiesDir: string;
  sessionId: string;
  /** Workspace default slug resolved by the Host (null when unmapped). */
  workspaceIdentity: string | null;
}

/**
 * Full state of a new session's selection, shared with the P3-beta Client.
 * A lock always wins (locked sessions cannot change). Transient store read
 * failures throw `STATE_IO_ERROR`; invalid selections are returned as
 * `{ status: "invalid", problem }`, never masked as "no selection".
 */
export function getSessionChoiceState(input: SessionChoiceStateInput): SessionChoiceState {
  const { stateDir, identitiesDir, sessionId, workspaceIdentity } = input;
  const lock = readSessionLock(stateDir, sessionId);
  if (lock !== null) {
    if (lock.mode === "none") {
      return {
        status: "locked",
        mode: "none",
        source: lock.source,
        anchor_id: null,
        bound_at: lock.bound_at,
        persona_pack: normalizePersonaPack(lock.persona_pack),
      };
    }
    let identityValid = true;
    let prob: ChoiceProblem | undefined;
    const lockPack =
      lock.persona_pack === undefined ? DEFAULT_PERSONA_PACK_SLUG : lock.persona_pack;
    try {
      const dir = resolveIdentityDir(lock.identity_id!, identitiesDir);
      const cfg = loadChoiceIdentity(dir, lock.identity_id);
      if (cfg.uid !== lock.identity_uid) {
        identityValid = false;
        prob = {
          code: "IDENTITY_NOT_FOUND",
          message: `locked identity ${lock.identity_id} no longer matches uid ${lock.identity_uid}`,
        };
      } else {
        // A lock naming a missing/broken (or empty) pack is invalid, never default.
        try {
          loadPersonaPack(dir, cfg, lockPack);
        } catch (packErr) {
          if (isRetryableStateError(packErr)) throw packErr;
          identityValid = false;
          prob = {
            code: "IDENTITY_INVALID",
            message: `locked identity ${lock.identity_id} persona pack ${JSON.stringify(lockPack)} cannot be loaded: ${(packErr as Error).message}`,
          };
        }
      }
    } catch (err) {
      identityValid = false;
      const p = toChoiceProblem(err);
      prob = { code: p.code, message: p.message };
    }
    const state: SessionChoiceState = {
      status: "locked",
      mode: "identity",
      identity_id: lock.identity_id!,
      identity_uid: lock.identity_uid!,
      anchor_id: lock.anchor_id,
      source: lock.source,
      bound_at: lock.bound_at,
      identity_valid: identityValid,
      persona_pack: lockPack,
      persona_switches: lock.persona_switches ?? [],
    };
    if (prob) return { ...state, problem: prob };
    return state;
  }

  let pending: PendingChoice | null;
  try {
    pending = readPendingChoice(stateDir, sessionId);
  } catch (err) {
    if (isRetryableStateError(err)) throw err;
    return { status: "invalid", origin: "pending", problem: toChoiceProblem(err) };
  }
  const decision = resolveChoicePriority(pending, workspaceIdentity);
  if (decision.kind === "none") {
    return {
      status: "none",
      mode: "none",
      valid: true,
      persona_pack: DEFAULT_PERSONA_PACK_SLUG,
    };
  }
  if (decision.kind === "explicit-none") {
    return {
      status: "pending",
      mode: "none",
      selected_at: pending!.selected_at,
      valid: true,
      persona_pack: normalizePersonaPack(pending!.persona_pack),
    };
  }
  try {
    const validated = validateChoice({
      stateDir,
      identitiesDir,
      choice:
        decision.kind === "explicit-identity"
          ? {
              mode: "identity",
              identityId: decision.identityId,
              anchorId: decision.anchorId,
              personaPack: normalizePersonaPack(pending!.persona_pack),
              source: "explicit",
            }
          : { mode: "identity", identityId: decision.identityId, source: "workspace" },
    });
    if (validated.mode === "none") {
      return {
        status: "none",
        mode: "none",
        valid: true,
        persona_pack: DEFAULT_PERSONA_PACK_SLUG,
      };
    }
    if (validated.source === "workspace") {
      return {
        status: "workspace",
        mode: "identity",
        identity_id: validated.identityId,
        identity_uid: validated.identityUid,
        anchor_id: null,
        source: "workspace",
        valid: true,
        identity_dir: validated.identityDir,
        persona_pack: validated.personaPack,
      };
    }
    return {
      status: "pending",
      mode: "identity",
      identity_id: validated.identityId,
      identity_uid: validated.identityUid,
      anchor_id: validated.anchorId,
      selected_at: pending!.selected_at,
      valid: true,
      identity_dir: validated.identityDir,
      persona_pack: validated.personaPack,
    };
  } catch (err) {
    if (isRetryableStateError(err)) throw err;
    return {
      status: "invalid",
      origin: decision.kind === "workspace" ? "workspace" : "pending",
      problem: toChoiceProblem(err),
    };
  }
}

/**
 * Bind a validated choice to a session (atomic O_EXCL). Explicit identity
 * inherits anchor_id; explicit none writes a `mode: "none"` lock. Re-choosing
 * the same record is idempotent; a different record throws
 * `SESSION_IDENTITY_LOCKED`.
 */
export function bindValidatedChoice(
  stateDir: string,
  sessionId: string,
  validated: ValidatedChoice
): { created: boolean; lock: SessionLock } {
  if (validated.mode === "none") {
    return bindChoice(stateDir, sessionId, { mode: "none", source: "explicit" });
  }
  return bindChoice(stateDir, sessionId, {
    mode: "identity",
    identityUid: validated.identityUid,
    identityId: validated.identityId,
    personaDigest: validated.personaDigest,
    personaPack: validated.personaPack,
    anchorId: validated.anchorId,
    source: validated.source,
  });
}

/**
 * P4-D3.1: switch the persona pack of a locked identity session.
 *
 * Only `persona_pack` / `persona_digest` / `persona_switches` change; the
 * identity (identity_id / identity_uid) and anchor_id are left untouched.
 * The target pack is fully validated before any write; a missing, unknown or
 * broken pack throws `IDENTITY_INVALID` and leaves the lock byte-identical.
 * Selecting the current pack is idempotent (no history entry, no write).
 * Never writes a `pending` record and never changes the bound identity.
 */
export function switchPersonaPackValidated(input: {
  stateDir: string;
  identitiesDir: string;
  sessionId: string;
  personaPack: string;
  /** Switch trigger source recorded in history (`cli` / `rpc` / `client`). */
  by?: string;
  /** Override timestamp (tests). Defaults to now. */
  at?: string;
}): SwitchPersonaPackResult {
  const { stateDir, identitiesDir, sessionId } = input;
  const options = { by: input.by, at: input.at };
  if (typeof sessionId !== "string" || sessionId === "") {
    throw problem("INVALID_ARGS", "sessionId is required.");
  }
  const pack = input.personaPack;
  if (typeof pack !== "string") {
    throw problem("INVALID_ARGS", "personaPack must be a non-empty pack slug.");
  }
  const switchSession = requireSwitchableLock(stateDir, sessionId);
  const targetSlug = typeof pack === "string" ? pack.trim() : "";
  if (targetSlug === "") {
    throw problem("INVALID_ARGS", "personaPack must be a non-empty pack slug.");
  }
  const { identity_id, identity_uid } = switchSession;
  // Resolve the locked identity and verify it is still the same identity
  // (uid unchanged). A replaced identity must not be silently re-bound.
  let identityDir: string;
  let cfg: IdentityConfig;
  try {
    identityDir = resolveIdentityDir(identity_id, identitiesDir);
    cfg = loadChoiceIdentity(identityDir, identity_id);
  } catch (err) {
    if (isRetryableStateError(err)) throw err;
    throw problem(
      "IDENTITY_INVALID",
      `locked identity ${JSON.stringify(identity_id)} cannot be loaded: ${(err as Error).message}`
    );
  }
  if (cfg.uid !== identity_uid) {
    throw problem(
      "IDENTITY_INVALID",
      `locked identity ${identity_id} was replaced (uid ${cfg.uid} != ${identity_uid}); refusing to switch pack.`
    );
  }
  // Validate the target pack fully (exists, manifest, blocks, budget, utf-8).
  // This runs BEFORE any write; a failure leaves the lock and history untouched.
  let packInfo;
  try {
    packInfo = loadPersonaPack(identityDir, cfg, targetSlug);
  } catch (err) {
    if (isRetryableStateError(err)) throw err;
    throw problem(
      "IDENTITY_INVALID",
      `persona pack ${JSON.stringify(targetSlug)} cannot be loaded for identity ${identity_id}: ${(err as Error).message}`
    );
  }
  const currentPack = normalizePersonaPack(switchSession.persona_pack);
  if (currentPack === targetSlug) {
    return {
      lock: switchSession,
      changed: false,
      seq: null,
      personaPack: targetSlug,
      personaName: packInfo.name,
      personaDescription: packInfo.description,
      identityId: identity_id,
      identityUid: identity_uid,
      anchorId: switchSession.anchor_id,
    };
  }
  const switched = switchPersonaPack(stateDir, sessionId, targetSlug, {
    personaDigest: sha256Hex(packInfo.text),
    by: options.by ?? "cli",
    ...(options.at !== undefined ? { at: options.at } : {}),
  });
  return {
    lock: switched.lock,
    changed: switched.changed,
    seq: switched.seq,
    personaPack: targetSlug,
    personaName: packInfo.name,
    personaDescription: packInfo.description,
    identityId: identity_id,
    identityUid: identity_uid,
    anchorId: switched.lock.anchor_id,
  };
}

/** Require an existing identity lock (none / missing locks are not switchable). */
function requireSwitchableLock(stateDir: string, sessionId: string): SessionLock & {
  identity_id: string;
  identity_uid: string;
} {
  const lock = readSessionLock(stateDir, sessionId);
  if (lock === null) {
    throw problem(
      "SESSION_NOT_LOCKED",
      `session ${sessionId} has no identity lock yet; choose an identity before switching persona packs.`
    );
  }
  if (lock.mode !== "identity" || !lock.identity_id || !lock.identity_uid) {
    throw problem(
      "SESSION_IDENTITY_LOCKED",
      `session ${sessionId} is locked to no identity; cannot switch persona packs.`
    );
  }
  return lock as SessionLock & { identity_id: string; identity_uid: string };
}

export interface SwitchPersonaPackResult {
  lock: SessionLock;
  changed: boolean;
  seq: number | null;
  personaPack: string;
  personaName: string;
  personaDescription: string;
  identityId: string;
  identityUid: string;
  anchorId: string | null;
}

/** Re-export for callers that already hold a validated choice and want wake settings. */
export function wakeConfigForValidatedIdentity(validated: ValidatedIdentityChoice) {
  return loadWakeConfig(validated.identityDir, validated.cfg);
}
