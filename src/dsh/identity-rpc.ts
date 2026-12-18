import fs from "node:fs";
import path from "node:path";
import { resolvePaths } from "../config.js";
import {
  clearPendingChoice,
  getSessionChoiceState,
  isRetryableStateError,
  listChoiceIdentities,
  listRecentAnchors,
  loadChoiceIdentity,
  readPendingChoice,
  switchPersonaPackValidated,
  toChoiceProblem,
  validateChoice,
  writePendingChoice,
  type ChoiceIdentitySummary,
  type ChoiceProblem,
  type PendingChoice,
  type RecentAnchor,
  type SessionChoiceState,
} from "../choice.js";
import { AgentIdentityError, isAgentIdentityError } from "../errors.js";
import {
  DEFINITION_HISTORY_FILENAME,
  definitionSoftLimitWarning,
  describeDefinition,
  effectiveDefinition,
  initialDefinitionRecord,
  isDefinitionOverSoftLimit,
  loadDefinitionHistory,
  revertDefinition,
  setDefinition,
  writeInitialDefinitionHistory,
  type DefinitionAuthor,
} from "../definition.js";
import {
  acceptDefinitionProposal,
  getDefinitionProposalDetail,
  listDefinitionProposals,
  rejectDefinitionProposal,
  type ProposalView,
} from "../definition-proposal.js";
import {
  decideCandidate,
  listCandidates,
  type Candidate,
} from "../candidate.js";
import { isValidSlug, loadIdentity, setAnchorMemory } from "../identity.js";
import { loadPersona } from "../persona.js";
import {
  loadProvidersFile,
  saveProvidersFile,
  selectProviderName,
  setProviderDefault,
} from "../provider/registry.js";
import {
  applyProviderTrust,
  clearProviderTrust,
} from "../provider/trust.js";
import { writeSoulVersion, type SoulEntry } from "../soul.js";
import { readSessionLock } from "../session.js";
import {
  PERSONA_PACK_LIMITS,
  createPersonaPack,
  deletePersonaPack,
  getPersonaPackDetail,
  updatePersonaPack,
  type PersonaPackDetail,
} from "../persona-pack-write.js";
import {
  listPersonaPacks,
  loadPersonaPack,
  DEFAULT_PERSONA_PACK_SLUG,
  type PersonaPack,
} from "../persona-pack.js";
import { loadWakeConfig, resolveWakeSettings, saveWakeSettings } from "../wake.js";
import type { IdentityConfig } from "../types.js";
import { DISTILL_KINDS } from "./distill.js";
import { uuidv7 } from "../util/uuid.js";
import type { PersonaSwitch } from "../session.js";
import type { AgentIdentityPluginConfig } from "./index.js";
import { HostArchiveError, type HostSessionsAdapter, type HostSessionSnapshot, type HostUserSession } from "./host-sessions.js";
import {
  deleteIdentity as hostDeleteIdentity,
  previewIdentityDelete,
  resolveBackupDir,
  restoreIdentity as hostRestoreIdentity,
  type IdentityDeletePreview,
} from "../identity-delete.js";
import { exportIdentity as hostExportIdentity } from "../export.js";
import { importIdentity as hostImportIdentity } from "../import.js";
import {
  buildSettingsSnapshot,
  loadSettingsOverrides,
  saveSettingsOverrides,
  type SettingsSnapshot,
} from "./settings-snapshot.js";
import {
  normalizeSettingsOverrides,
  normalizeDistillConfig,
  SETTINGS_OVERRIDES_SCHEMA,
  emptySettingsOverrides,
  type SettingsOverrides,
} from "../settings-schema.js";

/**
 * P3-beta Host RPC layer for the new-session Identity Picker.
 *
 * Pure, runtime-agnostic logic: the DSH adapter ({@link mountIdentityRpc})
 * wires it to `connection.rpc.handle('/wakefile', handler)`; tests drive
 * {@link IdentityRpcService.call} directly.
 *
 * Security invariants:
 *  - Every request is validated for shape before any I/O. Unknown endpoints and
 *    unknown payload fields are rejected with `INVALID_ARGS`.
 *  - The Client only ever sends `sessionId` plus identity/anchor ids. It never
 *    sends a workspace path or cwd: the workspace default always comes from
 *    `resolveWorkspace` (Host-side `workingDirectory.ensure`).
 *  - Identity ids are slugs only (`[a-z0-9][a-z0-9-]{0,47}`). Path-like ids
 *    (`a/b`, `..`, absolute paths) are rejected before they reach choice.ts,
 *    whose CLI-oriented `validateChoice` would accept explicit paths.
 *  - Nothing here reads or writes DSH session events, profile files or any
 *    file outside the plugin's own stateDir / identitiesDir.
 */

export const RPC_CHANNEL = "/wakefile";

export const RPC_ENDPOINTS = [
  "state",
  "select",
  "createIdentity",
  "setDefinition",
  "listDefinitionProposals",
  "getDefinitionProposal",
  "decideDefinitionProposal",
  "listCandidates",
  "decideCandidate",
  "switchPersona",
  "listPersonaPacks",
  "getPersonaPack",
  "createPersonaPack",
  "updatePersonaPack",
  "deletePersonaPack",
  "archiveAnchor",
  "unarchiveAnchor",
  "anchorDetail",
  "identityDeletePreview",
  "deleteIdentity",
  "getDistillSettings",
  "setDistillSettings",
  "runDistillNow",
  "listDistillSessions",
  "settingsSnapshot",
  "copyPersonaPack",
  "setGlobalSettings",
  "setDefaultProvider",
  "setProviderTrust",
  "setAnchorMemory",
  "setWakeSettings",
  "writeSoul",
  "restoreIdentityBackup",
  "deleteIdentityBackup",
  "exportIdentity",
  "importIdentity",
  "listDefinitionHistory",
  "revertDefinition",
] as const;
export type RpcEndpoint = (typeof RPC_ENDPOINTS)[number];

const RPC_METHODS = new Set<string>(RPC_ENDPOINTS);

export interface RpcError {
  code: string;
  message: string;
  details: object;
}

export type RpcResult<T = unknown> =
  | { ok: true; value: T }
  | { ok: false; error: RpcError };

export type RpcHandler = (
  endpoint: string,
  payload: unknown,
  signal: AbortSignal
) => Promise<RpcResult>;

/** How the Host resolves the workspace default for one agent. */
export interface RpcWorkspaceResolver {
  /** Resolve the workspace path for `agent`; may throw. */
  ensure(agent: unknown, signal: AbortSignal): Promise<string>;
  /** Map a workspace path to an identity slug/path per config; null when unmapped. */
  match(workspacePath: string): string | null;
  /** Fallback used when no identityByWorkspace map is configured (legacy single/configured identity). */
  fallbackSlug(): string | null;
  /** True when the config has an identityByWorkspace map (workspace path is consulted). */
  mapped(): boolean;
}

export interface IdentityRpcServiceOptions {
  config: AgentIdentityPluginConfig;
  /** Return the live DSH agent for a session id (normally `ctx.agents.get(id)`). */
  getAgent(sessionId: string): unknown;
  resolveWorkspace: RpcWorkspaceResolver;
  /** Optional logger; defaults to console.warn with the plugin prefix. */
  warn?: (message: string) => void;
  /** Optional clock for deterministic tests. */
  now?: () => Date;
  /** v0.4.2: optional Host session adapter (titles, activity, archive). */
  hostSessions?: HostSessionsAdapter;
  /** v1.2.2: optional distill settings/run controller (wired by the DSH adapter). */
  distill?: DistillController;
}

/**
 * v1.2.2: runtime controller for the 「候选整理」 tool. The DSH adapter
 * implements this and passes it to {@link IdentityRpcService}; tests provide a
 * stub. Absent controller ⇒ the three distill endpoints return a fixed
 * "候选整理不可用" error instead of throwing.
 */
export interface DistillController {
  /** Effective auto-distill settings: mode (auto switch) + allowed kinds. */
  getSettings(): ClientDistillSettings;
  /** Apply and persist a runtime override; returns the normalized settings. */
  setSettings(settings: ClientDistillSettings): ClientDistillSettings;
  /**
   * Run one distill pass immediately for the session's agent, bypassing the
   * idle/auto gate. Resolves `{ok:false, reason}` when nothing ran.
   */
  runNow(sessionId: string): Promise<ClientDistillRunResult>;
}

// ---------------------------------------------------------------------------
// Payload validation helpers (pure)
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidArgs(message: string): AgentIdentityError {
  return new AgentIdentityError("INVALID_ARGS", message);
}

function assertOnlyKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  what: string
): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) {
      throw invalidArgs(`${what} has unknown field: ${key}`);
    }
  }
}

function requireSessionId(payload: Record<string, unknown>): string {
  const sessionId = payload["sessionId"];
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw invalidArgs("sessionId must be a non-empty string.");
  }
  if (sessionId.length > 512) {
    throw invalidArgs("sessionId is too long.");
  }
  // Session ids are opaque to the Client; a path separator or control
  // character can never be a legitimate DSH session id. Reject before any
  // filesystem use.
  if (
    sessionId.includes("\0") ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    sessionId === "." ||
    sessionId === ".."
  ) {
    throw invalidArgs("sessionId must not contain path separators.");
  }
  return sessionId;
}

/**
 * v1.3.0: `sessionId` that may be absent. Global-settings endpoints operate on
 * an explicit `identityId` with no session; legacy session-scoped calls keep
 * `sessionId` required. Returns null when the key is absent/null/blank so the
 * caller can branch into the no-session path.
 */
function optionalSessionId(payload: Record<string, unknown>): string | null {
  const v = payload["sessionId"];
  if (v === undefined || v === null) return null;
  return requireSessionId(payload);
}

function requireSlug(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidArgs(`${field} must be a non-empty slug.`);
  }
  // No trim: a slug with surrounding whitespace is invalid, not silently fixed.
  if (!isValidSlug(value)) {
    throw invalidArgs(
      `${field} must match [a-z0-9][a-z0-9-]{0,47}; paths and arbitrary strings are not allowed.`
    );
  }
  return value;
}

/** Provider names are config keys: non-empty, no path separators/NUL, bounded. */
function requireProviderName(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidArgs(`${field} must be a non-empty provider name.`);
  }
  if (value.length > 120 || /[/\\\0]/.test(value)) {
    throw invalidArgs(`${field} must be a valid provider name (no path separators).`);
  }
  return value;
}

function requireName(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidArgs("name must be a non-empty string.");
  }
  const trimmed = value.trim();
  if (trimmed.length > 120) throw invalidArgs("name must be at most 120 characters.");
  return trimmed;
}

function optionalBio(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidArgs("bio must be a string when provided.");
  const trimmed = value.trim();
  if (trimmed.length > 500) throw invalidArgs("bio must be at most 500 characters.");
  return trimmed === "" ? undefined : trimmed;
}

/**
 * D1b: optional definition on create. undefined/null/blank mean "no definition";
 * non-string values are rejected. Non-blank text is kept verbatim (D1a
 * effectiveDefinition only normalizes blank to empty).
 */
function optionalDefinition(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw invalidArgs("definition must be a string when provided.");
  return effectiveDefinition(value);
}

function requireDefinitionText(value: unknown): string {
  if (typeof value !== "string") throw invalidArgs("definition must be a string.");
  return value;
}

function requireExpectVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw invalidArgs("expectVersion must be a non-negative integer.");
  }
  return value;
}

function requireProposalId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 128) {
    throw invalidArgs("proposalId must be a non-empty string of at most 128 characters.");
  }
  if (/[/\\\0]/.test(value)) throw invalidArgs("proposalId must not contain path separators.");
  return value;
}

function optionalBoolean(value: unknown, field: string): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value !== "boolean") throw invalidArgs(`${field} must be a boolean when provided.`);
  return value;
}

function optionalNote(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidArgs("note must be a string when provided.");
  if (value.length > 2000) throw invalidArgs("note must be at most 2000 characters.");
  return value;
}

function optionalReason(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidArgs("reason must be a string when provided.");
  return value;
}

/**
 * Derive an identity slug from a display name. Rule family matches the CLI
 * `init` slug grammar (`[a-z0-9][a-z0-9-]{0,47}`): lowercase ASCII letters and
 * digits survive, every other run becomes `-`, leading/trailing `-` removed,
 * truncated to 48 chars. Returns null if nothing usable remains (the caller
 * then requires an explicit slug).
 */
export function slugifyName(name: string): string | null {
  if (typeof name !== "string") return null;
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (slug === "" || !isValidSlug(slug)) return null;
  return slug;
}

// ---------------------------------------------------------------------------
// Client-facing shapes
// ---------------------------------------------------------------------------

export interface ClientErrorShape {
  code: string;
  message: string;
  /** Which part of the selection is at fault; the Client picks copy from it. */
  field: "identity" | "anchor" | "workspace" | "pending" | "request";
  retryable: boolean;
}

export interface ClientIdentity {
  id: string;
  name: string | null;
  /** One-line intro: identity.description, else the first persona line; null = omit. */
  summary: string | null;
  /** Deterministic avatar hue (0-359) derived from the id, for the Client's glyph tint. */
  hue: number;
  /** Current definition text (empty string when unset); never a filesystem path. */
  definition: string;
  /** Current definition history version (0 when no definition/history exists yet). */
  definitionVersion: number;
  /**
   * Set when the definition/history could not be read (corrupt or unreadable).
   * The row stays selectable; the editor shows this instead of silently
   * pretending the definition is empty. Message is sanitized (no paths).
   */
  definitionError: { code: string; message: string } | null;
  /** P4-D3a: persona pack summaries ({slug,name,description,isDefault}) for this identity. */
  persona_packs: { slug: string; name: string; description: string; isDefault: boolean }[];
}

/** D4b: one evidence quote of a definition proposal; `verified` is store-assigned and never client-writable. */
export interface ClientProposalEvidence {
  quote: string;
  ref: string | null;
  source: string | null;
  at: string | null;
  verified: boolean;
}

/** D4b: read-side proposal DTO (camelCase). `expired` is derived on every read. */
export interface ClientDefinitionProposal {
  id: string;
  at: string;
  author: DefinitionAuthor;
  baseVersion: number;
  text: string;
  reason: string | null;
  evidence: ClientProposalEvidence[];
  status: "open" | "accepted" | "rejected";
  decidedBy: "user";
  decidedAt: string | null;
  note: string | null;
  appliedVersion: number | null;
  expired: boolean;
}

export interface ClientDefinitionProposalList {
  identityId: string;
  currentVersion: number;
  /** Open proposals (expired included), regardless of `all`. */
  openCount: number;
  proposals: ClientDefinitionProposal[];
}

export interface ClientDefinitionProposalDetail {
  identityId: string;
  currentVersion: number;
  currentDefinition: string;
  proposal: ClientDefinitionProposal;
  canAccept: boolean;
  canReject: boolean;
  /** Fixed, path-free explanation when accept/reject is unavailable; null otherwise. */
  blockedReason: string | null;
}

export interface ClientDefinitionProposalDecision {
  identityId: string;
  action: "accept" | "reject";
  proposal: ClientDefinitionProposal;
  currentVersion: number;
  currentDefinition: string;
  /** True when accept only reconciled a crash-interrupted apply (setDefinition was not called again). */
  reconciled: boolean;
  overSoftLimit: boolean;
  warning: string | null;
}

/**
 * v0.7.0: read-side candidate DTO (camelCase). Evidence is always
 * `source: "transcript"` and verified by the store; the Client never writes it.
 */
export interface ClientCandidate {
  id: string;
  at: string;
  kind: "memory" | "soul";
  author: "agent" | "user";
  text: string;
  reason: string | null;
  evidence: ClientProposalEvidence[];
  window: { from: number; to: number; digest: string } | null;
  originSession: string | null;
  origin: "distill" | "manual";
  status: "open" | "accepted" | "rejected";
  decidedBy: "user";
  decidedAt: string | null;
  note: string | null;
  applied: { provider: string; id?: string } | { path: string } | { soul_version: number } | null;
}

export interface ClientCandidateList {
  identityId: string;
  /** Open memory + soul candidates for this identity (unfiltered by `kind`). */
  openCount: number;
  candidates: ClientCandidate[];
  /**
   * Whether a memory provider is configured on the Host. The Client disables
   * memory-accept with a fixed "未配置 provider" hint when false. Optional in
   * the DTO so older fixtures remain accepted; absent means "assume available".
   */
  memoryProviderAvailable?: boolean;
}

export interface ClientCandidateDecision {
  action: "accept" | "reject";
  candidate: ClientCandidate;
  warning: string | null;
}

/** v1.2.2: 「候选整理」自动整理设置（mode = 自动开关，kinds = 整理哪些内容）。 */
export interface ClientDistillSettings {
  mode: "off" | "idle";
  kinds: Array<"memory" | "definition" | "soul">;
}

/** v1.2.2: 「现在整理」手动触发结果。 */
export interface ClientDistillRunResult {
  ok: boolean;
  /** Human-readable reason when ok is false; null on success. */
  reason: string | null;
}

/** Successful `setDefinition` result: the freshly written definition and its version. */
export interface ClientDefinition {
  identityId: string;
  definition: string;
  version: number;
  updatedAt: string;
  author: DefinitionAuthor;
  overSoftLimit: boolean;
  warning: string | null;
}

export interface ClientInvalidIdentity {
  id: string;
  error: { code: string; message: string };
}

export interface ClientIdentityList {
  items: ClientIdentity[];
  invalid: ClientInvalidIdentity[];
}

export interface ClientAnchor {
  anchorId: string;
  identityId: string;
  identityName: string | null;
  identityKnown: boolean;
  /** Bound time (ISO-8601 from the alpha lock record). */
  time: string;
  /** Short session identifier for degraded display when no title exists. */
  shortId: string;
  /** Alpha's label; kept for degraded views. */
  label: string;
  /** Reserved: null today (no DSH session-title source on the Host side). */
  title: string | null;
  status: "ok" | "stale";
  reason: { code: string; message: string } | null;
  /** v0.4.2: Host archive state; null = unknown (Host service unavailable). Never guessed. */
  archived: boolean | null;
  /** v0.4.2: ISO time of last known activity (Host), falling back to the bound time. */
  lastActive: string;
  /** v0.4.2: non-archived sessions that inherited this anchor (derived live). */
  successors: ClientAnchorSuccessor[];
  /** v0.4.3: deterministic one-line gist (`用户问：…；最后：…`); null when unreadable. */
  gist: string | null;
}

export interface ClientAnchorDetail {
  anchorId: string;
  identityId: string;
  identityName: string | null;
  identityKnown: boolean;
  /** Bound time (ISO-8601). */
  time: string;
  shortId: string;
  label: string;
  title: string | null;
  status: "ok" | "stale";
  reason: { code: string; message: string } | null;
  archived: boolean | null;
  lastActive: string;
  successors: ClientAnchorSuccessor[];
  /** v0.4.3: full one-line gist for the detail view; null when unreadable. */
  gist: string | null;
  /** v0.4.3: up to 4 truncated excerpt trunks (first user input / recent user inputs / last assistant). */
  trunks: ClientAnchorTrunk[];
}

export interface ClientAnchorTrunk {
  role: "user" | "assistant";
  text: string;
}

export interface ClientAnchorSuccessor {
  sessionId: string;
  shortId: string;
  title: string | null;
  archived: boolean | null;
}

export interface ClientAnchorHost {
  /** Host archive/unarchive services are present. */
  archiveSupported: boolean;
  /** Archive state was read successfully for this list. */
  archiveKnown: boolean;
  /** Sanitized degradation notes (no paths / ids / chat content). */
  warnings: string[];
}

export interface ClientSelection {
  /** What the session's *effective* selection is right now. */
  source: "locked" | "pending" | "workspace" | "none" | "invalid";
  mode: "identity" | "none" | null;
  identityId: string | null;
  identityName: string | null;
  anchorId: string | null;
  anchorStatus: "ok" | "stale" | "missing" | null;
  lockSource: "explicit" | "workspace" | "legacy" | null;
  locked: boolean;
  boundAt: string | null;
  selectedAt: string | null;
  /** P4-D3a: normalized persona pack slug of the effective selection ("default" when unset/none). */
  personaPack: string;
  /** P4-D3.1: append-only persona-pack switch history for the locked session. */
  personaSwitches: PersonaSwitch[];
  error: ClientErrorShape | null;
}

export interface ClientWorkspaceDefault {
  /** True when this workspace has a mapping (or the legacy configured default). */
  mapped: boolean;
  /** Raw configured slug/path, present even when its identity is missing. */
  slug: string | null;
  /** v0.4.3: canonical workspace directory path (Host-resolved), null when unmapped/unknown. Client catalog-cache key. */
  path: string | null;
  identityId: string | null;
  identityName: string | null;
  valid: boolean;
  error: ClientErrorShape | null;
}

export interface ClientState {
  sessionId: string;
  /** False once the session is locked (read-only; the hero normally unmounts). */
  selectable: boolean;
  selection: ClientSelection;
  workspace: ClientWorkspaceDefault;
  /** True when an explicit identity differs from a valid workspace default. */
  overridesWorkspace: boolean;
  /** True when an explicit pending identity should be emphasized (blue). */
  emphasized: boolean;
  identities: ClientIdentityList;
  anchors: ClientAnchor[];
  /** v0.4.2: Host capability / degradation info for the anchor list. */
  anchorHost: ClientAnchorHost;
  /** Present only in the createIdentity response: the slug just created. */
  createdIdentityId?: string;
}

/** v1.3.0: global (no-session) createIdentity result — snapshot to refresh the settings store. */
export interface ClientCreateIdentityGlobal {
  createdIdentityId: string;
  snapshot: SettingsSnapshot;
}

/** P4-D3.2: one row of the persona pack management list. */
export interface ClientPersonaPackRow {
  slug: string;
  name: string;
  description: string;
  isDefault: boolean;
  readOnly: boolean;
  blockCount: number;
  chars: number;
  overBudget: boolean;
}

export interface ClientPersonaPackList {
  identityId: string;
  maxChars: number;
  limits: { [k: string]: number };
  packs: ClientPersonaPackRow[];
}

export interface ClientPersonaPackDetail {
  slug: string;
  name: string;
  description: string;
  isDefault: boolean;
  readOnly: boolean;
  /** Raw editable blocks in assembly order (empty for the read-only default pack). */
  blocks: { file: string; text: string }[];
  /** Number of manifest blocks (default pack: legacy sources). */
  sources: number;
  chars: number;
  maxChars: number;
  overBudget: boolean;
  warnings: string[];
}

export interface ClientPersonaPackWriteResult {
  pack: ClientPersonaPackDetail;
  list: ClientPersonaPackList;
  /** Session state; absent for the global (no-session) `copyPersonaPack` action. */
  state?: ClientState;
}

export interface ClientPersonaPackDeleteResult {
  list: ClientPersonaPackList;
  /** Session state; absent for the global (no-session) action. */
  state?: ClientState;
}

/** v0.4.4: result of deleteIdentity. `backupId` only — never a filesystem path. */
export interface ClientIdentityDeleteResult {
  /** Session state; absent for the global (no-session) action. */
  state?: ClientState;
  deleted: {
    identityId: string;
    backupId: string;
    detachedLocks: number;
    detachedPending: number;
  };
}
// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function errorFieldFor(code: string): ClientErrorShape["field"] {
  if (
    code === "ANCHOR_UNAVAILABLE" ||
    code === "ANCHOR_IDENTITY_MISSING" ||
    code === "ANCHOR_IDENTITY_CONFLICT"
  ) {
    return "anchor";
  }
  if (code === "PENDING_INVALID") return "pending";
  if (
    code === "IDENTITY_NOT_FOUND" ||
    code === "IDENTITY_INVALID" ||
    code === "IDENTITY_IN_USE" ||
    code === "IDENTITY_DELETE_CONFIRM_MISMATCH"
  ) {
    return "identity";
  }
  return "request";
}

function toClientError(error: unknown, fieldOverride?: ClientErrorShape["field"]): ClientErrorShape {
  // choice.ts returns plain `ChoiceProblem` objects inside its state union
  // (`{code, message}`), not Error instances — accept both that and thrown
  // AgentIdentityError / unknown values.
  if (isAgentIdentityError(error)) {
    return {
      code: error.code,
      message: error.message,
      field: fieldOverride ?? errorFieldFor(error.code),
      retryable: error.code === "STATE_IO_ERROR",
    };
  }
  if (
    typeof error === "object" &&
    error !== null &&
    !(error instanceof Error) &&
    typeof (error as { code?: unknown }).code === "string" &&
    typeof (error as { message?: unknown }).message === "string"
  ) {
    const p = error as ChoiceProblem;
    return {
      code: p.code,
      message: p.message,
      field: fieldOverride ?? errorFieldFor(p.code),
      retryable: p.code === "STATE_IO_ERROR",
    };
  }
  const problem = toChoiceProblem(error);
  return {
    code: problem.code,
    message: problem.message,
    field: fieldOverride ?? errorFieldFor(problem.code),
    retryable: problem.code === "STATE_IO_ERROR",
  };
}

function rpcFailure(error: unknown): RpcError {
  if (isAgentIdentityError(error)) {
    const details: Record<string, unknown> = { field: errorFieldFor(error.code) };
    if (error.details !== undefined) details["cause"] = error.details;
    // v0.4.4: IDENTITY_IN_USE carries the preview reasons/counts at top level too.
    if (error.code === "IDENTITY_IN_USE" && error.details && typeof error.details === "object") {
      const d = error.details as Record<string, unknown>;
      if (Array.isArray(d["reasons"])) details["reasons"] = d["reasons"];
      if (d["counts"] && typeof d["counts"] === "object") details["counts"] = d["counts"];
      if (typeof d["canForce"] === "boolean") details["canForce"] = d["canForce"];
      if (typeof d["canDetachSessions"] === "boolean") details["canDetachSessions"] = d["canDetachSessions"];
    }
    return { code: error.code, message: safeRpcMessage(error.code, error.message), details };
  }
  const problem = toChoiceProblem(error);
  // Errors such as loadIdentity's "No identity.json in <dir>" may embed a
  // filesystem path; the Client only gets a readable, path-free message.
  return {
    code: problem.code,
    message: safeRpcMessage(problem.code, problem.message),
    details: { field: errorFieldFor(problem.code) },
  };
}

/**
 * D1b: Client-facing messages must never embed filesystem paths. D1a's
 * loadIdentity/loadDefinitionHistory messages include the identity directory;
 * map those codes to fixed readable copy. STATE_IO_ERROR is only replaced when
 * its message actually looks path-bearing, so existing workspace diagnostics
 * stay intact.
 */
const PATH_LIKE_MESSAGE_RE = /[A-Za-z]:[\\/]|\\\\|No identity\.json in |Cannot (?:read|write) .*(?:[\\/]|definition-history)/i;

function safeRpcMessage(code: string, rawMessage: string): string {
  if (code === "IDENTITY_MISSING") return "该身份不存在或已被删除。";
  if (code === "DEFINITION_INVALID") return "身份定义或历史记录无法读取或格式不合法。";
  if (code === "CANDIDATE_INVALID" && PATH_LIKE_MESSAGE_RE.test(rawMessage)) {
    return "候选记录暂时无法读写，请稍后重试。";
  }
  if (code === "STATE_IO_ERROR" && PATH_LIKE_MESSAGE_RE.test(rawMessage)) {
    return "身份记录暂时无法读写，请稍后重试。";
  }
  return rawMessage;
}

function hueOf(id: string): number {
  let h = 0;
  for (let i = 0; i < id.length; i++) {
    h = (h * 31 + id.charCodeAt(i)) >>> 0;
  }
  return h % 360;
}

function shortId(sessionId: string): string {
  return sessionId.length > 10 ? `${sessionId.slice(0, 8)}…` : sessionId;
}

function clip(text: string, max = 96): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/**
 * First descriptive line of persona text. Markdown headings and empty lines
 * are skipped; a list bullet or quote marker is stripped. Returns null when
 * the persona carries nothing but headings — the Client then omits the line
 * instead of showing fabricated placeholder copy.
 */
function firstMeaningfulLine(text: string): string | null {
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("#")) continue;
    const line = trimmed.replace(/^[-*+]\s+/, "").replace(/^>\s*/, "").trim();
    if (line === "") continue;
    return clip(line);
  }
  return null;
}

/**
 * One-line intro for an identity: `identity.json`'s `description` when set
 * (written by the "新建身份" form's optional bio), else the first descriptive
 * line of the loaded persona. Null when neither yields anything.
 */
function summaryOf(
  identityDir: string,
  description: string | undefined,
  persona: string[] | undefined
): string | null {
  if (typeof description === "string" && description.trim() !== "") {
    return clip(description.trim());
  }
  try {
    const text = loadPersona(identityDir, persona).text;
    return firstMeaningfulLine(text);
  } catch {
    return null;
  }
}

function nameOfIdentity(identitiesDir: string, identityId: string): string | null {
  try {
    return loadChoiceIdentity(path.join(identitiesDir, identityId), identityId).name;
  } catch {
    return null;
  }
}

function emptySelection(): ClientSelection {
  return {
    source: "none",
    mode: null,
    identityId: null,
    identityName: null,
    anchorId: null,
    anchorStatus: null,
    lockSource: null,
    locked: false,
    boundAt: null,
    selectedAt: null,
    personaPack: "default",
    personaSwitches: [],
    error: null,
  };
}

/** Strictly validate the Client's `choice` payload (pure). */
export type ValidatedSelectChoice =
  | {
      mode: "identity";
      identityId: string;
      anchorId: string | null;
      /** undefined = unspecified (default / inherit anchor pack); null normalized to undefined. */
      personaPack?: string;
    }
  | { mode: "none" }
  | { mode: "workspace" };

export function validateChoiceInput(raw: unknown): ValidatedSelectChoice {
  if (!isRecord(raw)) throw invalidArgs("choice must be an object.");
  const mode = raw["mode"];
  if (mode === "workspace") {
    assertOnlyKeys(raw, ["mode"], "choice");
    return { mode: "workspace" };
  }
  if (mode === "none") {
    assertOnlyKeys(raw, ["mode"], "choice");
    return { mode: "none" };
  }
  if (mode === "identity") {
    assertOnlyKeys(raw, ["mode", "identityId", "anchorId", "personaPack"], "choice");
    const identityId = requireSlug(raw["identityId"], "choice.identityId");
    const anchorId = optionalAnchorId(raw["anchorId"]);
    const personaPack = optionalPersonaPack(raw["personaPack"]);
    return {
      mode: "identity",
      identityId,
      anchorId,
      ...(personaPack !== undefined ? { personaPack } : {}),
    };
  }
  throw invalidArgs(`choice.mode must be one of "identity", "none", "workspace".`);
}

/**
 * P4-D3a: optional persona pack slug in a select choice. undefined / null =
 * unspecified (old clients keep sending the old payload untouched).
 */
function optionalPersonaPack(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidArgs("choice.personaPack must be a non-empty slug string.");
  }
  if (value !== value.trim() || value.length > 128 || /[\\/\x00\r\n]/.test(value) || value === "." || value === "..") {
    throw invalidArgs("choice.personaPack is not a valid persona pack slug.");
  }
  return value;
}

function optionalAnchorId(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidArgs("choice.anchorId must be null or a non-empty session id.");
  }
  if (value.length > 512 || /[\0\r\n/\\]/.test(value) || value === "." || value === "..") {
    throw invalidArgs("choice.anchorId is not a valid session id.");
  }
  return value;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export class IdentityRpcService {
  private readonly config: AgentIdentityPluginConfig;
  private readonly getAgent: (sessionId: string) => unknown;
  private readonly resolveWorkspace: RpcWorkspaceResolver;
  private readonly warn: (message: string) => void;
  private readonly now: () => Date;
  private readonly hostSessions: HostSessionsAdapter | undefined;
  private readonly distill: DistillController | undefined;

  constructor(options: IdentityRpcServiceOptions) {
    this.config = options.config;
    this.getAgent = options.getAgent;
    this.resolveWorkspace = options.resolveWorkspace;
    this.warn = options.warn ?? ((message) => console.warn(message));
    this.now = options.now ?? (() => new Date());
    this.hostSessions = options.hostSessions;
    this.distill = options.distill;
  }

  private dirs(): { stateDir: string; identitiesDir: string } {
    const paths = resolvePaths({
      identitiesDir: this.config.identitiesDir,
      stateDir: this.config.stateDir,
    });
    return { stateDir: paths.stateDir, identitiesDir: paths.identitiesDir };
  }

  /** Public RPC entry: never throws; every failure becomes `{ok:false,error}`. */
  readonly call: RpcHandler = async (endpoint, payload, signal) => {
    try {
      if (typeof endpoint !== "string" || !RPC_METHODS.has(endpoint)) {
        return {
          ok: false,
          error: rpcFailure(
            invalidArgs(
              `Unknown endpoint ${JSON.stringify(endpoint)}; expected one of ${RPC_ENDPOINTS.join(", ")}.`
            )
          ),
        };
      }
      if (!isRecord(payload)) {
        return { ok: false, error: rpcFailure(invalidArgs("payload must be an object.")) };
      }
      if (endpoint === "state") return await this.handleState(payload, signal);
      if (endpoint === "select") return await this.handleSelect(payload, signal);
      if (endpoint === "createIdentity") return await this.handleCreateIdentity(payload, signal);
      if (endpoint === "switchPersona") return await this.handleSwitchPersona(payload, signal);
      if (endpoint === "listPersonaPacks") return await this.handleListPersonaPacks(payload, signal);
      if (endpoint === "getPersonaPack") return await this.handleGetPersonaPack(payload, signal);
      if (endpoint === "createPersonaPack") return await this.handleWritePersonaPack("create", payload, signal);
      if (endpoint === "updatePersonaPack") return await this.handleWritePersonaPack("update", payload, signal);
      if (endpoint === "deletePersonaPack") return await this.handleDeletePersonaPack(payload, signal);
      if (endpoint === "archiveAnchor") return await this.handleArchiveAnchor(true, payload, signal);
      if (endpoint === "unarchiveAnchor") return await this.handleArchiveAnchor(false, payload, signal);
      if (endpoint === "anchorDetail") return await this.handleAnchorDetail(payload, signal);
      if (endpoint === "identityDeletePreview") return await this.handleIdentityDeletePreview(payload, signal);
      if (endpoint === "deleteIdentity") return await this.handleDeleteIdentity(payload, signal);
      if (endpoint === "listDefinitionProposals") return await this.handleListDefinitionProposals(payload, signal);
      if (endpoint === "getDefinitionProposal") return await this.handleGetDefinitionProposal(payload, signal);
      if (endpoint === "decideDefinitionProposal") return await this.handleDecideDefinitionProposal(payload, signal);
      if (endpoint === "listCandidates") return await this.handleListCandidates(payload, signal);
      if (endpoint === "decideCandidate") return await this.handleDecideCandidate(payload, signal);
      if (endpoint === "getDistillSettings") return await this.handleGetDistillSettings(payload, signal);
      if (endpoint === "setDistillSettings") return await this.handleSetDistillSettings(payload, signal);
    if (endpoint === "runDistillNow") return await this.handleRunDistillNow(payload, signal);
    if (endpoint === "listDistillSessions") return await this.handleListDistillSessions(payload, signal);
      if (endpoint === "settingsSnapshot") return await this.handleSettingsSnapshot(payload, signal);
      if (endpoint === "copyPersonaPack") return await this.handleCopyPersonaPack(payload, signal);
      if (endpoint === "setGlobalSettings") return await this.handleSetGlobalSettings(payload, signal);
      if (endpoint === "setDefaultProvider") return await this.handleSetDefaultProvider(payload, signal);
      if (endpoint === "setProviderTrust") return await this.handleSetProviderTrust(payload, signal);
      if (endpoint === "setAnchorMemory") return await this.handleSetAnchorMemory(payload, signal);
      if (endpoint === "setWakeSettings") return await this.handleSetWakeSettings(payload, signal);
      if (endpoint === "writeSoul") return await this.handleWriteSoul(payload, signal);
      if (endpoint === "restoreIdentityBackup") return await this.handleRestoreIdentityBackup(payload, signal);
      if (endpoint === "deleteIdentityBackup") return await this.handleDeleteIdentityBackup(payload, signal);
      if (endpoint === "exportIdentity") return await this.handleExportIdentity(payload, signal);
      if (endpoint === "importIdentity") return await this.handleImportIdentity(payload, signal);
      if (endpoint === "listDefinitionHistory") return await this.handleListDefinitionHistory(payload, signal);
      if (endpoint === "revertDefinition") return await this.handleRevertDefinition(payload, signal);
      return await this.handleSetDefinition(payload, signal);
    } catch (error) {
      return { ok: false, error: rpcFailure(error) };
    }
  };

  private ok<T>(value: T): RpcResult<T> {
    return { ok: true, value };
  }

  // -------------------------------------------------------------------------
  // Host-side session/workspace resolution
  // -------------------------------------------------------------------------

  /**
   * Resolve the workspace default for a session from the Host's own view.
   * Never accepts a Client-supplied path. Returns the raw configured slug
   * plus whether a default is configured; the caller validates it against
   * the identity store.
   */
  private async workspaceDefaultFor(
    sessionId: string,
    signal: AbortSignal
  ): Promise<{ mapped: boolean; slug: string | null; path: string | null }> {
    // The Host always resolves the agent; an unknown session is an error even
    // when the workspace path itself is not consulted.
    let agent: unknown;
    try {
      agent = this.getAgent(sessionId);
    } catch {
      agent = undefined;
    }
    if (agent === undefined || agent === null) {
      throw invalidArgs(`Unknown session: ${sessionId}`);
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    if (!this.resolveWorkspace.mapped()) {
      const fallback = this.resolveWorkspace.fallbackSlug();
      return { mapped: fallback !== null, slug: fallback, path: null };
    }
    let workspacePath: string;
    try {
      workspacePath = await this.resolveWorkspace.ensure(agent, signal);
    } catch (error) {
      if (signal?.aborted) {
        throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
      }
      throw new AgentIdentityError(
        "STATE_IO_ERROR",
        `Cannot resolve workspace for session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    if (typeof workspacePath !== "string" || workspacePath.trim() === "") {
      throw new AgentIdentityError(
        "STATE_IO_ERROR",
        `Workspace directory is unavailable for session ${sessionId}.`
      );
    }
    const slug = this.resolveWorkspace.match(workspacePath);
    return { mapped: slug !== null, slug, path: workspacePath };
  }

  /**
   * Validate the raw default against the identity store using the same
   * validator choice.ts uses for a workspace default, so the display agrees
   * with what pre-step would actually inject.
   */
  private inspectWorkspaceDefault(
    stateDir: string,
    identitiesDir: string,
    raw: { mapped: boolean; slug: string | null; path: string | null }
  ): ClientWorkspaceDefault {
    const def: ClientWorkspaceDefault = {
      mapped: raw.mapped,
      slug: raw.slug,
      path: raw.path,
      identityId: null,
      identityName: null,
      valid: false,
      error: null,
    };
    if (raw.slug === null) return def;
    try {
      const validated = validateChoice({
        stateDir,
        identitiesDir,
        choice: { mode: "identity", identityId: raw.slug, source: "workspace" },
      });
      if (validated.mode === "identity") {
        def.identityId = validated.identityId;
        def.identityName = validated.cfg.name;
        def.valid = true;
      }
      return def;
    } catch (error) {
      if (isRetryableStateError(error)) throw error;
      // Keep the configured slug as a degraded display name ("alpha").
      def.identityId = raw.slug;
      def.error = toClientError(error, "workspace");
      return def;
    }
  }

  // -------------------------------------------------------------------------
  // state
  // -------------------------------------------------------------------------

  private async handleState(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientState>> {
    assertOnlyKeys(payload, ["sessionId"], "state payload");
    const sessionId = requireSessionId(payload);
    const value = await this.buildState(sessionId, signal);
    return this.ok(value);
  }

  private async buildState(
    sessionId: string,
    signal: AbortSignal,
    archivedOverride?: Set<string> | null
  ): Promise<ClientState> {
    const { stateDir, identitiesDir } = this.dirs();
    const rawDefault = await this.workspaceDefaultFor(sessionId, signal);
    const workspace = this.inspectWorkspaceDefault(stateDir, identitiesDir, rawDefault);

    // Alpha state: throws STATE_IO_ERROR on transient read failures.
    const alphaState: SessionChoiceState = getSessionChoiceState({
      stateDir,
      identitiesDir,
      sessionId,
      workspaceIdentity: rawDefault.slug,
    });

    const identities = this.buildIdentities(identitiesDir);
    const { anchors, anchorHost } = await this.buildAnchors(stateDir, identitiesDir, signal, archivedOverride);

    const selection = this.buildSelection(alphaState, workspace, stateDir, identitiesDir, sessionId);
    const overridesWorkspace =
      selection.source === "pending" &&
      selection.mode === "identity" &&
      selection.error === null &&
      workspace.valid &&
      selection.identityId !== workspace.identityId;
    const emphasized =
      selection.source === "pending" && selection.mode === "identity" && selection.error === null;

    return {
      sessionId,
      selectable: selection.source !== "locked",
      selection,
      workspace,
      overridesWorkspace,
      emphasized,
      identities,
      anchors,
      anchorHost,
    };
  }

  private buildSelection(
    state: SessionChoiceState,
    workspace: ClientWorkspaceDefault,
    stateDir: string,
    identitiesDir: string,
    sessionId: string
  ): ClientSelection {
    const base = emptySelection();
    switch (state.status) {
      case "locked": {
        if (state.mode === "none") {
          return {
            ...base,
            source: "locked",
            mode: "none",
            lockSource: state.source,
            locked: true,
            boundAt: state.bound_at,
            personaPack: state.persona_pack,
          };
        }
        const anchorStatus: ClientSelection["anchorStatus"] =
          state.anchor_id !== null ? (state.identity_valid ? "ok" : "stale") : null;
        if (!state.identity_valid) {
          const code = state.problem?.code ?? "IDENTITY_INVALID";
          return {
            ...base,
            source: "locked",
            mode: "identity",
            identityId: state.identity_id,
            identityName: nameOfIdentity(identitiesDir, state.identity_id),
            anchorId: state.anchor_id,
            anchorStatus,
            lockSource: state.source,
            locked: true,
            boundAt: state.bound_at,
            personaPack: state.persona_pack,
            personaSwitches: state.persona_switches,
            error: toClientError(
              new AgentIdentityError(code, state.problem?.message ?? "locked identity is no longer valid"),
              "identity"
            ),
          };
        }
        return {
          ...base,
          source: "locked",
          mode: "identity",
          identityId: state.identity_id,
          identityName: nameOfIdentity(identitiesDir, state.identity_id),
          anchorId: state.anchor_id,
          anchorStatus,
          lockSource: state.source,
          locked: true,
          boundAt: state.bound_at,
          personaPack: state.persona_pack,
          personaSwitches: state.persona_switches,
        };
      }
      case "pending": {
        if (state.mode === "none") {
          return {
            ...base,
            source: "pending",
            mode: "none",
            selectedAt: state.selected_at,
            personaPack: state.persona_pack,
          };
        }
        return {
          ...base,
          source: "pending",
          mode: "identity",
          identityId: state.identity_id,
          identityName: nameOfIdentity(identitiesDir, state.identity_id),
          anchorId: state.anchor_id,
          anchorStatus: state.anchor_id !== null ? "ok" : null,
          selectedAt: state.selected_at,
          personaPack: state.persona_pack,
        };
      }
      case "workspace": {
        return {
          ...base,
          source: "workspace",
          mode: "identity",
          identityId: state.identity_id,
          identityName: nameOfIdentity(identitiesDir, state.identity_id),
          lockSource: "workspace",
          personaPack: state.persona_pack,
        };
      }
      case "invalid": {
        if (state.origin === "workspace") {
          // The workspace default itself is broken. The workspace block carries
          // the detailed error (field "workspace"); the selection mirrors the
          // same reason so the Client never shows a healthy-looking default.
          const err =
            workspace.error ??
            toClientError(new AgentIdentityError(state.problem.code, state.problem.message), "workspace");
          return {
            ...base,
            source: "invalid",
            identityId: workspace.identityId,
            identityName: workspace.identityName,
            error: { ...err, field: "workspace" },
          };
        }
        // Pending record has a problem: recover its identity id/anchor when
        // the record is still parseable, so the chip can keep the name and
        // say "不可用" instead of losing the user's selection context.
        let identityId: string | null = null;
        let anchorId: string | null = null;
        try {
          const pending: PendingChoice | null = readPendingChoice(stateDir, sessionId);
          if (pending !== null && pending.mode === "identity") {
            identityId = pending.identity_id;
            anchorId = pending.anchor_id;
          }
        } catch {
          /* PENDING_INVALID etc: nothing to recover */
        }
        return {
          ...base,
          source: "invalid",
          mode: identityId !== null ? "identity" : null,
          identityId,
          identityName: identityId !== null ? nameOfIdentity(identitiesDir, identityId) : null,
          anchorId,
          anchorStatus: anchorId !== null ? "stale" : null,
          error: toClientError(state.problem, errorFieldFor(state.problem.code)),
        };
      }
      case "none":
      default:
        return base;
    }
  }

  private buildIdentities(identitiesDir: string): ClientIdentityList {
    const summaries: ChoiceIdentitySummary[] = listChoiceIdentities({ identitiesDir });
    const items: ClientIdentity[] = [];
    const invalid: ClientInvalidIdentity[] = [];
    for (const item of summaries) {
      if (!item.valid) {
        invalid.push({
          id: item.id,
          error: {
            code: item.error?.code ?? "IDENTITY_INVALID",
            message: item.error?.message ?? "identity record is invalid",
          },
        });
        continue;
      }
      const dir = path.join(identitiesDir, item.id);
      let summary: string | null = null;
      let definition = "";
      let definitionVersion = 0;
      let definitionError: ClientIdentity["definitionError"] = null;
      let cfg: ReturnType<typeof loadChoiceIdentity> | null = null;
      try {
        cfg = loadChoiceIdentity(dir, item.id);
        summary = summaryOf(dir, cfg.description, cfg.persona);
      } catch {
        summary = null;
      }
      if (cfg !== null) {
        try {
          const info = describeDefinition(dir, cfg);
          definition = info.definition;
          definitionVersion = info.version;
        } catch (error) {
          definitionError = {
            code: isAgentIdentityError(error) ? error.code : "DEFINITION_INVALID",
            message: "身份定义或历史记录无法读取，请在文件层面检查后再保存。",
          };
        }
      }
      items.push({
        id: item.id,
        name: item.name,
        summary,
        hue: hueOf(item.id),
        definition,
        definitionVersion,
        definitionError,
        persona_packs: item.persona_packs ?? [],
      });
    }
    return { items, invalid };
  }

  private async buildAnchors(
    stateDir: string,
    identitiesDir: string,
    signal: AbortSignal | undefined,
    archivedOverride?: Set<string> | null
  ): Promise<{ anchors: ClientAnchor[]; anchorHost: ClientAnchorHost }> {
    const recent: RecentAnchor[] = listRecentAnchors({ stateDir, identitiesDir });
    let snap: HostSessionSnapshot = { titles: new Map(), lastActive: new Map(), archived: null, subagentIds: new Set(), gists: new Map(), warnings: [] };
    if (this.hostSessions) {
      const ids = new Set<string>();
      for (const a of recent) {
        ids.add(a.anchor_id);
        for (const s of a.successor_ids) ids.add(s);
      }
      snap = await this.hostSessions.snapshot([...ids], signal, archivedOverride);
    } else {
      snap.warnings.push("host sessions unavailable");
    }
    const archivedOf = (id: string): boolean | null => (snap.archived ? snap.archived.has(id) : null);
    // DSH delegates internal work to `origin: "subagent"` sessions. They inherit
    // a workspace identity lock like any other session, but they are not user
    // conversations and must not clutter "continue old conversation".
    const visibleRecent = recent.filter((anchor) => !snap.subagentIds.has(anchor.anchor_id));
    const anchors = visibleRecent.map((anchor): ClientAnchor => {
      const name = nameOfIdentity(identitiesDir, anchor.identity_id);
      let status: "ok" | "stale" = anchor.status;
      let reason: ChoiceProblem | null = anchor.reason ?? null;
      if (status === "ok" && name === null) {
        status = "stale";
        reason = { code: "ANCHOR_IDENTITY_MISSING", message: "bound identity is not available" };
      }
      return {
        anchorId: anchor.anchor_id,
        identityId: anchor.identity_id,
        identityName: name,
        identityKnown: name !== null,
        time: anchor.bound_at,
        shortId: shortId(anchor.anchor_id),
        label: anchor.label,
        title: snap.titles.get(anchor.anchor_id) ?? null,
        status,
        reason: reason ? { code: reason.code, message: reason.message } : null,
        archived: archivedOf(anchor.anchor_id),
        lastActive: snap.lastActive.get(anchor.anchor_id) ?? anchor.bound_at,
        successors: anchor.successor_ids
          // Unknown archive state is kept (shown as unknown); only known-archived successors are dropped.
          .filter((id) => archivedOf(id) !== true)
          .filter((id) => !snap.subagentIds.has(id))
          .map((id) => ({
            sessionId: id,
            shortId: shortId(id),
            title: snap.titles.get(id) ?? null,
            archived: archivedOf(id),
          })),
        gist: snap.gists.get(anchor.anchor_id) ?? null,
      };
    });
    return {
      anchors,
      anchorHost: {
        archiveSupported: !!this.hostSessions && this.hostSessions.canArchive(),
        archiveKnown: snap.archived !== null,
        warnings: snap.warnings,
      },
    };
  }

  // -------------------------------------------------------------------------
  // archiveAnchor / unarchiveAnchor (v0.4.2)
  // -------------------------------------------------------------------------

  private async handleArchiveAnchor(
    archive: boolean,
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientState>> {
    assertOnlyKeys(payload, ["sessionId", "anchorId"], archive ? "archiveAnchor payload" : "unarchiveAnchor payload");
    const sessionId = requireSessionId(payload);
    const anchorId = payload["anchorId"];
    if (typeof anchorId !== "string" || anchorId.trim() === "" || anchorId.length > 200) {
      throw invalidArgs("anchorId must be a non-empty string.");
    }
    let agent: unknown;
    try {
      agent = this.getAgent(sessionId);
    } catch {
      agent = undefined;
    }
    if (agent === undefined || agent === null) {
      throw invalidArgs(`Unknown session: ${sessionId}`);
    }
    if (anchorId === sessionId) {
      throw invalidArgs("The current session cannot archive itself from the picker.");
    }
    const { stateDir, identitiesDir } = this.dirs();
    // Only anchors from the current lock set may be touched.
    const known = listRecentAnchors({ stateDir, identitiesDir }).some((a) => a.anchor_id === anchorId);
    if (!known) {
      throw new AgentIdentityError("ANCHOR_UNAVAILABLE", "该旧对话不在可接续列表中。");
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    if (!this.hostSessions || !this.hostSessions.canArchive()) {
      throw new AgentIdentityError("ARCHIVE_UNAVAILABLE", "当前宿主不支持归档，列表保持不变。");
    }
    let archivedSet: Set<string> | null;
    try {
      archivedSet = archive
        ? await this.hostSessions.archive(anchorId, signal)
        : await this.hostSessions.unarchive(anchorId, signal);
    } catch (error) {
      if (error instanceof HostArchiveError && error.reason === "unavailable") {
        throw new AgentIdentityError("ARCHIVE_UNAVAILABLE", "当前宿主不支持归档，列表保持不变。");
      }
      throw new AgentIdentityError("ARCHIVE_FAILED", archive ? "归档失败，请稍后重试。" : "撤销归档失败，请稍后重试。");
    }
    const value = await this.buildState(sessionId, signal, archivedSet);
    return this.ok(value);
  }

  // -------------------------------------------------------------------------
  // anchorDetail (v0.4.3)
  // -------------------------------------------------------------------------

  private async handleAnchorDetail(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientAnchorDetail>> {
    assertOnlyKeys(payload, ["sessionId", "anchorId"], "anchorDetail payload");
    const sessionId = requireSessionId(payload);
    const anchorId = payload["anchorId"];
    if (typeof anchorId !== "string" || anchorId.trim() === "" || anchorId.length > 200) {
      throw invalidArgs("anchorId must be a non-empty string.");
    }
    let agent: unknown;
    try {
      agent = this.getAgent(sessionId);
    } catch {
      agent = undefined;
    }
    if (agent === undefined || agent === null) {
      throw invalidArgs(`Unknown session: ${sessionId}`);
    }
    if (anchorId === sessionId) {
      throw invalidArgs("The current session cannot read itself from the picker.");
    }
    const { stateDir, identitiesDir } = this.dirs();
    const anchor = listRecentAnchors({ stateDir, identitiesDir }).find((a) => a.anchor_id === anchorId);
    if (!anchor) {
      throw new AgentIdentityError("ANCHOR_UNAVAILABLE", "该旧对话不在可接续列表中。");
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const name = nameOfIdentity(identitiesDir, anchor.identity_id);
    let status: "ok" | "stale" = anchor.status;
    let reason: ChoiceProblem | null = anchor.reason ?? null;
    if (status === "ok" && name === null) {
      status = "stale";
      reason = { code: "ANCHOR_IDENTITY_MISSING", message: "bound identity is not available" };
    }
    // Gist + trunks come from a single read of the anchor's own session.
    let gist: string | null = null;
    let trunks: ClientAnchorTrunk[] = [];
    if (this.hostSessions) {
      const extracted = await this.hostSessions.gist(anchor.anchor_id, signal);
      if (extracted) {
        gist = extracted.gist;
        trunks = extracted.trunks.map((t) => ({ role: t.role, text: t.text }));
      }
    }
    let snap: HostSessionSnapshot = {
      titles: new Map(),
      lastActive: new Map(),
      archived: null,
      subagentIds: new Set(),
      gists: new Map(),
      warnings: [],
    };
    if (this.hostSessions) {
      // gist() above already read the anchor's own session log; don't read it
      // a second time just to populate snapshot.gists.
      snap = await this.hostSessions.snapshot(
        [anchor.anchor_id, ...anchor.successor_ids],
        signal,
        undefined,
        false
      );
    }
    const archivedOf = (id: string): boolean | null => (snap.archived ? snap.archived.has(id) : null);
    const value: ClientAnchorDetail = {
      anchorId: anchor.anchor_id,
      identityId: anchor.identity_id,
      identityName: name,
      identityKnown: name !== null,
      time: anchor.bound_at,
      shortId: shortId(anchor.anchor_id),
      label: anchor.label,
      title: snap.titles.get(anchor.anchor_id) ?? null,
      status,
      reason: reason ? { code: reason.code, message: reason.message } : null,
      archived: archivedOf(anchor.anchor_id),
      lastActive: snap.lastActive.get(anchor.anchor_id) ?? anchor.bound_at,
      successors: anchor.successor_ids
        .filter((id) => archivedOf(id) !== true)
        .filter((id) => !snap.subagentIds.has(id))
        .map((id) => ({
          sessionId: id,
          shortId: shortId(id),
          title: snap.titles.get(id) ?? null,
          archived: archivedOf(id),
        })),
      gist: gist ?? snap.gists.get(anchor.anchor_id) ?? null,
      trunks,
    };
    return this.ok(value);
  }

  // -------------------------------------------------------------------------
  // switchPersona (P4-D3.1)
  // -------------------------------------------------------------------------

  private async handleSwitchPersona(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientState>> {
    assertOnlyKeys(payload, ["sessionId", "personaPack"], "switchPersona payload");
    const sessionId = requireSessionId(payload);
    const personaPack = requireSlug(payload["personaPack"], "personaPack");
    let agent: unknown;
    try {
      agent = this.getAgent(sessionId);
    } catch {
      agent = undefined;
    }
    if (agent === undefined || agent === null) {
      throw invalidArgs(`Unknown session: ${sessionId}`);
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { stateDir, identitiesDir } = this.dirs();
    switchPersonaPackValidated({
      stateDir,
      identitiesDir,
      sessionId,
      personaPack,
      by: "client",
    });
    const value = await this.buildState(sessionId, signal);
    return this.ok(value);
  }

  // -------------------------------------------------------------------------
  // Persona pack management (P4-D3.2)
  // -------------------------------------------------------------------------

  /**
   * Resolve the identity whose packs are managed: explicit `identityId` when
   * given, else the session's effective selection (locked / pending /
   * workspace default). A locked session may only manage its own identity.
   */
  private async resolvePackIdentity(
    payload: Record<string, unknown>,
    sessionId: string | null,
    signal: AbortSignal
  ): Promise<{ identityId: string; identityDir: string; cfg: IdentityConfig }> {
    const { identitiesDir } = this.dirs();
    if (sessionId === null) {
      // v1.3.0 no-session mode: the global settings page passes `identityId`
      // explicitly; there is no selection/lock to resolve against.
      const identityId = requireSlug(payload["identityId"], "identityId");
      const identityDir = path.join(identitiesDir, identityId);
      const cfg = loadChoiceIdentity(identityDir, identityId);
      return { identityId, identityDir, cfg };
    }
    const state = await this.buildState(sessionId, signal);
    let identityId: string | null = null;
    if (payload["identityId"] !== undefined && payload["identityId"] !== null) {
      identityId = requireSlug(payload["identityId"], "identityId");
      if (
        state.selection.source === "locked" &&
        state.selection.mode === "identity" &&
        state.selection.identityId !== identityId
      ) {
        throw invalidArgs("A locked session can only manage persona packs of its own identity.");
      }
    } else if (state.selection.mode === "none") {
      throw invalidArgs("Identity is disabled for this session; persona packs are unavailable.");
    } else {
      identityId = state.selection.identityId ?? state.workspace.identityId;
    }
    if (identityId === null) {
      throw invalidArgs("No identity is selected for this session.");
    }
    const identityDir = path.join(identitiesDir, identityId);
    const cfg = loadChoiceIdentity(identityDir, identityId);
    return { identityId, identityDir, cfg };
  }

  private maxCharsFor(identityDir: string, cfg: IdentityConfig): number {
    try {
      return resolveWakeSettings(loadWakeConfig(identityDir, cfg)).maxChars;
    } catch {
      return resolveWakeSettings(null).maxChars;
    }
  }

  private packDto(detail: PersonaPackDetail, maxChars: number): ClientPersonaPackDetail {
    return {
      slug: detail.slug,
      name: detail.name,
      description: detail.description,
      isDefault: detail.isDefault,
      readOnly: detail.readOnly,
      blocks: detail.blockContents.map((b) => ({ file: b.file, text: b.text })),
      sources: detail.blocks.length,
      chars: detail.chars,
      maxChars,
      overBudget: detail.chars > maxChars,
      warnings: [...detail.warnings],
    };
  }

  private async handleListPersonaPacks(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientPersonaPackList>> {
    assertOnlyKeys(payload, ["sessionId", "identityId"], "listPersonaPacks payload");
    const sessionId = optionalSessionId(payload);
    const { identityId, identityDir, cfg } = await this.resolvePackIdentity(payload, sessionId, signal);
    return this.ok(this.packList(identityId, identityDir, cfg));
  }

  private packList(identityId: string, identityDir: string, cfg: IdentityConfig): ClientPersonaPackList {
    const maxChars = this.maxCharsFor(identityDir, cfg);
    const packs = listPersonaPacks(identityDir, cfg).map((p) => {
      const detail = getPersonaPackDetail(identityDir, cfg, p.slug);
      return {
        slug: p.slug,
        name: p.name,
        description: p.description,
        isDefault: p.isDefault,
        readOnly: p.isDefault,
        blockCount: p.blocks.length,
        chars: detail.chars,
        overBudget: detail.chars > maxChars,
      };
    });
    return { identityId, maxChars, limits: { ...PERSONA_PACK_LIMITS }, packs };
  }

  private async handleGetPersonaPack(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientPersonaPackDetail>> {
    assertOnlyKeys(payload, ["sessionId", "identityId", "personaPack"], "getPersonaPack payload");
    const sessionId = optionalSessionId(payload);
    const slug = requireSlug(payload["personaPack"], "personaPack");
    const { identityDir, cfg } = await this.resolvePackIdentity(payload, sessionId, signal);
    const detail = getPersonaPackDetail(identityDir, cfg, slug);
    return this.ok(this.packDto(detail, this.maxCharsFor(identityDir, cfg)));
  }

  private async handleWritePersonaPack(
    kind: "create" | "update",
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientPersonaPackWriteResult>> {
    const what = kind === "create" ? "createPersonaPack" : "updatePersonaPack";
    assertOnlyKeys(
      payload,
      ["sessionId", "identityId", "slug", "name", "description", "blocks"],
      `${what} payload`
    );
    const sessionId = optionalSessionId(payload);
    // v0.4.3: slug is internal — required for update (locates the pack), optional
    // for create (the write layer derives one from the name when absent/empty).
    let slug: string;
    if (kind === "create") {
      const raw = payload["slug"];
      slug =
        raw === undefined || raw === null || raw === "" ? "" : requireSlug(raw, "slug");
    } else {
      slug = requireSlug(payload["slug"], "slug");
    }
    const { identityId, identityDir, cfg } = await this.resolvePackIdentity(payload, sessionId, signal);
    const input = {
      slug,
      name: payload["name"],
      description: payload["description"],
      blocks: payload["blocks"],
    };
    // Validate the whole list BEFORE writing: a malformed sibling pack must
    // not turn a successful write into an error response (the Client would
    // keep stale input while the old pack is already gone).
    this.packList(identityId, identityDir, cfg);
    const { stateDir } = this.dirs();
    let written: PersonaPack;
    if (kind === "create") written = createPersonaPack(identityDir, cfg, input);
    else written = updatePersonaPack(stateDir, identityDir, cfg, input);
    const detail = getPersonaPackDetail(identityDir, cfg, written.slug);
    const maxChars = this.maxCharsFor(identityDir, cfg);
    const state = sessionId === null ? undefined : await this.buildState(sessionId, signal);
    return this.ok({
      pack: this.packDto(detail, maxChars),
      list: this.packList(identityId, identityDir, cfg),
      ...(state !== undefined ? { state } : {}),
    });
  }

  private async handleDeletePersonaPack(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientPersonaPackDeleteResult>> {
    assertOnlyKeys(payload, ["sessionId", "identityId", "slug"], "deletePersonaPack payload");
    const sessionId = optionalSessionId(payload);
    const slug = requireSlug(payload["slug"], "slug");
    const { identityId, identityDir, cfg } = await this.resolvePackIdentity(payload, sessionId, signal);
    // Validate the list BEFORE deleting (same rationale as write).
    this.packList(identityId, identityDir, cfg);
    const { stateDir } = this.dirs();
    deletePersonaPack(stateDir, identityDir, cfg, slug);
    const state = sessionId === null ? undefined : await this.buildState(sessionId, signal);
    return this.ok({
      list: this.packList(identityId, identityDir, cfg),
      ...(state !== undefined ? { state } : {}),
    });
  }
  // -------------------------------------------------------------------------
  // select
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // identityDeletePreview / deleteIdentity (v0.4.4)
  // -------------------------------------------------------------------------

  private async handleIdentityDeletePreview(
    payload: Record<string, unknown>,
    _signal: AbortSignal
  ): Promise<RpcResult<IdentityDeletePreview>> {
    assertOnlyKeys(payload, ["sessionId", "identityId"], "identityDeletePreview payload");
    optionalSessionId(payload);
    const identityId = requireSlug(payload["identityId"], "identityId");
    const { stateDir, identitiesDir } = this.dirs();
    return this.ok(previewIdentityDelete({ identitiesDir, stateDir, identityId }));
  }

  private async handleDeleteIdentity(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientIdentityDeleteResult>> {
    assertOnlyKeys(payload, ["sessionId", "identityId", "confirm", "force", "detachSessions"], "deleteIdentity payload");
    const sessionId = optionalSessionId(payload);
    const identityId = requireSlug(payload["identityId"], "identityId");
    const confirm = payload["confirm"];
    if (typeof confirm !== "string" || confirm !== identityId) {
      throw new AgentIdentityError(
        "IDENTITY_DELETE_CONFIRM_MISMATCH",
        "确认文本必须与身份 slug 完全一致。"
      );
    }
    let force = false;
    if (payload["force"] !== undefined && payload["force"] !== null) {
      if (typeof payload["force"] !== "boolean") throw invalidArgs("force must be a boolean.");
      force = payload["force"];
    }
    let detachSessions = false;
    if (payload["detachSessions"] !== undefined && payload["detachSessions"] !== null) {
      if (typeof payload["detachSessions"] !== "boolean") throw invalidArgs("detachSessions must be a boolean.");
      detachSessions = payload["detachSessions"];
    }
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    const { stateDir, identitiesDir } = this.dirs();
    const result = hostDeleteIdentity({
      identitiesDir,
      stateDir,
      identityId,
      force,
      detachSessions,
      confirm,
      now: this.now(),
    });
    const state = sessionId === null ? undefined : await this.buildState(sessionId, signal);
    return this.ok({
      ...(state !== undefined ? { state } : {}),
      deleted: {
        identityId: result.identityId,
        backupId: result.backupId,
        detachedLocks: result.detachedLocks,
        detachedPending: result.detachedPending,
      },
    });
  }

  private async handleSelect(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientState>> {
    assertOnlyKeys(payload, ["sessionId", "choice"], "select payload");
    const sessionId = requireSessionId(payload);
    const choice = validateChoiceInput(payload["choice"]);
    const { stateDir, identitiesDir } = this.dirs();
    const rawDefault = await this.workspaceDefaultFor(sessionId, signal);

    // Re-check lock state before writing anything: a locked session can never
    // be changed, even if the Client holds a stale snapshot.
    const before = getSessionChoiceState({
      stateDir,
      identitiesDir,
      sessionId,
      workspaceIdentity: rawDefault.slug,
    });
    if (before.status === "locked") {
      throw new AgentIdentityError(
        "SESSION_IDENTITY_LOCKED",
        "This session is already locked to its identity choice."
      );
    }

    if (choice.mode === "workspace") {
      clearPendingChoice(stateDir, sessionId);
    } else if (choice.mode === "none") {
      writePendingChoice({ stateDir, identitiesDir, sessionId, choice: { mode: "none" } });
    } else {
      // writePendingChoice runs alpha's validateChoice first: an invalid
      // identity or anchor throws before anything is written and any older
      // valid pending record stays in place.
      writePendingChoice({
        stateDir,
        identitiesDir,
        sessionId,
        choice: {
          mode: "identity",
          identityId: choice.identityId,
          anchorId: choice.anchorId,
          ...(choice.personaPack !== undefined ? { personaPack: choice.personaPack } : {}),
        },
      });
    }
    const value = await this.buildState(sessionId, signal);
    return this.ok(value);
  }

  // -------------------------------------------------------------------------
  // createIdentity
  // -------------------------------------------------------------------------

  private async handleCreateIdentity(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientState | ClientCreateIdentityGlobal>> {
    assertOnlyKeys(payload, ["sessionId", "slug", "name", "bio", "definition"], "createIdentity payload");
    const sessionId = optionalSessionId(payload);
    const name = requireName(payload["name"]);
    const bio = optionalBio(payload["bio"]);
    const definition = optionalDefinition(payload["definition"]);
    let slug: string;
    if (payload["slug"] === undefined || payload["slug"] === null || payload["slug"] === "") {
      const derived = slugifyName(name);
      if (derived === null) {
        throw invalidArgs(
          "Cannot derive a slug from this name (needs ASCII letters or digits); provide an explicit slug."
        );
      }
      slug = derived;
    } else {
      slug = requireSlug(payload["slug"], "slug");
    }

    const { stateDir, identitiesDir } = this.dirs();
    if (sessionId !== null) {
      // Lock guard first: never create/attach for a locked session. This also
      // rejects unknown sessions and unavailable workspaces before any write.
      const rawDefault = await this.workspaceDefaultFor(sessionId, signal);
      const before = getSessionChoiceState({
        stateDir,
        identitiesDir,
        sessionId,
        workspaceIdentity: rawDefault.slug,
      });
      if (before.status === "locked") {
        throw new AgentIdentityError(
          "SESSION_IDENTITY_LOCKED",
          "This session is already locked to its identity choice."
        );
      }
    }

    const identityDir = path.join(identitiesDir, slug);
    try {
      fs.mkdirSync(identitiesDir, { recursive: true });
    } catch (error) {
      throw new AgentIdentityError(
        "STATE_IO_ERROR",
        `Cannot prepare identities directory: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    // Exclusive mkdir: a concurrent request for the same slug loses with
    // IDENTITY_ID_CONFLICT instead of overwriting or rolling back our files.
    let createdDir = false;
    try {
      fs.mkdirSync(identityDir);
      createdDir = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw new AgentIdentityError(
          "STATE_IO_ERROR",
          `Cannot create identity directory: ${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    if (!createdDir) {
      // Directory already exists. It is a conflict when it holds an identity
      // record; a bare leftover directory is allowed (CLI init behaves the
      // same: only identity.json marks an existing identity) and its other
      // files are never removed on rollback.
      if (fs.existsSync(path.join(identityDir, "identity.json"))) {
        throw new AgentIdentityError(
          "IDENTITY_ID_CONFLICT",
          `Identity ${JSON.stringify(slug)} already exists.`
        );
      }
    }

    const createdFiles: string[] = [];
    const rollback = (): void => {
      if (createdDir) {
        try {
          fs.rmSync(identityDir, { recursive: true, force: true });
        } catch {
          /* best effort */
        }
        return;
      }
      for (const file of createdFiles) {
        try {
          fs.rmSync(file, { force: true });
        } catch {
          /* best effort */
        }
      }
    };

    try {
      const marker = path.join(identityDir, "identity.json");
      const personaPath = path.join(identityDir, "persona", "00-base.md");
      const handoffPath = path.join(identityDir, "handoff.md");
      const historyPath = path.join(identityDir, DEFINITION_HISTORY_FILENAME);
      const createdAt = this.now().toISOString();
      // Same files and content as CLI `init`, plus the optional bio stored in
      // the existing schema's `description` field. uid/timestamps come from the
      // same generators (uuidv7, ISO now) so wake/session logic is unchanged.
      const identityJson =
        JSON.stringify(
          {
            schema: 1,
            uid: uuidv7(),
            id: slug,
            name,
            ...(bio !== undefined ? { description: bio } : {}),
            ...(definition !== "" ? { definition } : {}),
            created_at: createdAt,
          },
          null,
          2
        ) + "\n";
      const writeExclusive = (file: string, content: string): void => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        try {
          fs.writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
          createdFiles.push(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new AgentIdentityError(
              "IDENTITY_ID_CONFLICT",
              `Identity ${JSON.stringify(slug)} already exists.`
            );
          }
          throw error;
        }
      };
      writeExclusive(marker, identityJson);
      writeExclusive(personaPath, `# ${slug}\n\nYou are ${slug}, a helpful AI assistant.\n`);
      writeExclusive(handoffPath, "");
      const initialRecord =
        definition === "" ? null : initialDefinitionRecord(definition, createdAt, "user");
      if (initialRecord !== null) {
        // Track before writing so a partial/failed history write is rolled back too.
        createdFiles.push(historyPath);
        writeInitialDefinitionHistory(identityDir, initialRecord);
        const warning = definitionSoftLimitWarning(definition);
        if (warning) this.warn(warning);
      }

      // Verify the new identity loads exactly like any other before wiring it
      // into the session's pending selection.
      loadChoiceIdentity(identityDir, slug);

      if (sessionId !== null) {
        writePendingChoice({
          stateDir,
          identitiesDir,
          sessionId,
          choice: { mode: "identity", identityId: slug, anchorId: null },
        });
      }
    } catch (error) {
      rollback();
      if (isAgentIdentityError(error)) throw error;
      throw new AgentIdentityError(
        "STATE_IO_ERROR",
        `Cannot create identity ${JSON.stringify(slug)}: ${error instanceof Error ? error.message : String(error)}`
      );
    }

    if (sessionId === null) {
      // v1.3.0 global mode: no session to wire; return the refreshed snapshot
      // so the settings page updates its store in one round-trip.
      return this.ok({ createdIdentityId: slug, snapshot: this.buildSnapshot() });
    }

    const value: ClientState = {
      ...(await this.buildState(sessionId, signal)),
      createdIdentityId: slug,
    };
    return this.ok(value);
  }

  // -------------------------------------------------------------------------
  // setDefinition
  // -------------------------------------------------------------------------

  /**
   * Update an existing identity's definition from the picker. Author is fixed
   * to "user"; the Client supplies only the definition text/version/reason.
   * Validation, locking and the identity.json + history writes all go through
   * D1a's shared `setDefinition`, so wake reads the new text directly.
   */
  private async handleSetDefinition(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientDefinition>> {
    assertOnlyKeys(
      payload,
      ["sessionId", "identityId", "definition", "expectVersion", "reason"],
      "setDefinition payload"
    );
    const sessionId = optionalSessionId(payload);
    const identityId = requireSlug(payload["identityId"], "identityId");
    const definition = requireDefinitionText(payload["definition"]);
    const expectVersion = requireExpectVersion(payload["expectVersion"]);
    const reason = optionalReason(payload["reason"]);

    if (sessionId !== null) {
      // Legacy session-scoped path: an unknown session is an error.
      let agent: unknown;
      try {
        agent = this.getAgent(sessionId);
      } catch {
        agent = undefined;
      }
      if (agent === undefined || agent === null) {
        throw invalidArgs(`Unknown session: ${sessionId}`);
      }
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }

    const { identitiesDir } = this.dirs();
    const record = await setDefinition(path.join(identitiesDir, identityId), {
      author: "user",
      expectVersion,
      text: definition,
      ...(reason !== undefined ? { reason } : {}),
    });
    const warning = definitionSoftLimitWarning(record.text);
    if (warning) this.warn(warning);
    return this.ok({
      identityId,
      definition: record.text,
      version: record.version,
      updatedAt: record.at,
      author: record.author,
      overSoftLimit: isDefinitionOverSoftLimit(record.text),
      warning,
    });
  }

  // -------------------------------------------------------------------------
  // D4b: definition proposals (list / get / decide)
  // -------------------------------------------------------------------------

  /** Shared session + identity gate for the proposal endpoints; never accepts a path. */
  private proposalTarget(payload: Record<string, unknown>, signal: AbortSignal): { identityId: string; dir: string } {
    const sessionId = optionalSessionId(payload);
    const identityId = requireSlug(payload["identityId"], "identityId");
    if (sessionId === null) {
      // v1.3.0 no-session mode: review proposals for a chosen identity.
      if (signal?.aborted) {
        throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
      }
      const { identitiesDir } = this.dirs();
      return { identityId, dir: path.join(identitiesDir, identityId) };
    }
    let agent: unknown;
    try {
      agent = this.getAgent(sessionId);
    } catch {
      agent = undefined;
    }
    if (agent === undefined || agent === null) {
      throw invalidArgs(`Unknown session: ${sessionId}`);
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { identitiesDir } = this.dirs();
    return { identityId, dir: path.join(identitiesDir, identityId) };
  }

  private async handleListDefinitionProposals(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientDefinitionProposalList>> {
    assertOnlyKeys(payload, ["sessionId", "identityId", "all"], "listDefinitionProposals payload");
    const all = optionalBoolean(payload["all"], "all");
    const { identityId, dir } = this.proposalTarget(payload, signal);
    const full = listDefinitionProposals(dir, { all: true });
    const open = full.proposals.filter((p) => p.status === "open");
    return this.ok({
      identityId,
      currentVersion: full.current_version,
      openCount: open.length,
      proposals: (all ? full.proposals : open).map(toClientProposal),
    });
  }

  private async handleGetDefinitionProposal(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientDefinitionProposalDetail>> {
    assertOnlyKeys(payload, ["sessionId", "identityId", "proposalId"], "getDefinitionProposal payload");
    const proposalId = requireProposalId(payload["proposalId"]);
    const { identityId, dir } = this.proposalTarget(payload, signal);
    const { view, current: info } = getDefinitionProposalDetail(dir, proposalId);
    return this.ok({
      identityId,
      currentVersion: info.version,
      currentDefinition: info.definition,
      proposal: toClientProposal(view),
      ...proposalDecidability(view),
    });
  }

  /**
   * User-only decision. Delegates to D4a accept/reject (version conflict,
   * expired, crash reconciliation); decided_by is always "user". There is no
   * agent tool or automatic caller for this endpoint.
   */
  private async handleDecideDefinitionProposal(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientDefinitionProposalDecision>> {
    assertOnlyKeys(
      payload,
      ["sessionId", "identityId", "proposalId", "action", "note"],
      "decideDefinitionProposal payload"
    );
    const proposalId = requireProposalId(payload["proposalId"]);
    const action = payload["action"];
    if (action !== "accept" && action !== "reject") {
      throw invalidArgs('action must be "accept" or "reject".');
    }
    const note = optionalNote(payload["note"]);
    const { identityId, dir } = this.proposalTarget(payload, signal);
    const opts = note !== undefined ? { note } : {};
    let view: ProposalView;
    let reconciled = false;
    if (action === "accept") {
      const res = await acceptDefinitionProposal(dir, proposalId, opts);
      view = res.proposal;
      reconciled = res.reconciled;
    } else {
      view = (await rejectDefinitionProposal(dir, proposalId, opts)).proposal;
    }
    const info = describeDefinition(dir, loadIdentity(dir));
    const warning = action === "accept" ? definitionSoftLimitWarning(info.definition) : null;
    if (warning) this.warn(warning);
    return this.ok({
      identityId,
      action,
      proposal: toClientProposal(view),
      currentVersion: info.version,
      currentDefinition: info.definition,
      reconciled,
      overSoftLimit: action === "accept" && isDefinitionOverSoftLimit(info.definition),
      warning,
    });
  }

  // -------------------------------------------------------------------------
  // v0.7.0: candidate inbox (list / decide)
  // -------------------------------------------------------------------------

  /**
   * Resolve the identity a session is bound to. A session lock written by the
   * adapter is authoritative; sessions without a lock (legacy single-identity
   * setups) fall back to the same workspace default the picker uses. Never
   * accepts a path from the Client, and every failure message is path-free.
   */
  private async candidateSessionIdentity(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<{ sessionId: string | null; identityId: string }> {
    const sessionId = optionalSessionId(payload);
    const explicit =
      payload["identityId"] !== undefined && payload["identityId"] !== null
        ? requireSlug(payload["identityId"], "identityId")
        : null;
    if (sessionId === null) {
      // v1.3.0 no-session mode: the global settings page reviews candidates
      // for a chosen identity; there is no session lock/workspace to resolve.
      if (explicit === null) {
        throw invalidArgs("identityId is required when no sessionId is given.");
      }
      if (signal?.aborted) {
        throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
      }
      return { sessionId: null, identityId: explicit };
    }
    let agent: unknown;
    try {
      agent = this.getAgent(sessionId);
    } catch {
      agent = undefined;
    }
    if (agent === undefined || agent === null) {
      throw invalidArgs(`Unknown session: ${sessionId}`);
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { stateDir } = this.dirs();
    let lock: ReturnType<typeof readSessionLock>;
    try {
      lock = readSessionLock(stateDir, sessionId);
    } catch {
      throw new AgentIdentityError("STATE_IO_ERROR", "会话状态暂时无法读取，请稍后重试。");
    }
    if (lock !== null) {
      if (lock.mode !== "identity" || typeof lock.identity_id !== "string" || lock.identity_id === "") {
        throw new AgentIdentityError("SESSION_IDENTITY_LOCKED", "当前会话未绑定身份，无法审阅候选。");
      }
      if (!isValidSlug(lock.identity_id)) {
        throw new AgentIdentityError("SESSION_IDENTITY_LOCKED", "当前会话绑定的身份无效。");
      }
      return { sessionId, identityId: lock.identity_id };
    }
    let resolved: { mapped: boolean; slug: string | null; path: string | null };
    try {
      resolved = await this.workspaceDefaultFor(sessionId, signal);
    } catch (error) {
      if (isAgentIdentityError(error) && error.code === "STATE_IO_ERROR") {
        throw new AgentIdentityError("STATE_IO_ERROR", "会话状态暂时无法读取，请稍后重试。");
      }
      throw error;
    }
    const slug = resolved.slug;
    if (slug === null || !isValidSlug(slug)) {
      throw new AgentIdentityError("SESSION_IDENTITY_LOCKED", "当前会话未绑定身份，无法审阅候选。");
    }
    return { sessionId, identityId: slug };
  }

  /**
   * Read-only inbox listing for the session's bound identity. `kind` only
   * filters the returned rows; `openCount` always counts every open candidate
   * (memory + soul) so badges agree regardless of the active tab filter.
   */
  private async handleListCandidates(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientCandidateList>> {
    assertOnlyKeys(payload, ["sessionId", "identityId", "kind"], "listCandidates payload");
    const kindRaw = payload["kind"];
    let kind: "memory" | "soul" | undefined;
    if (kindRaw !== undefined) {
      if (kindRaw !== "memory" && kindRaw !== "soul") {
        throw invalidArgs('kind must be "memory" or "soul" when given.');
      }
      kind = kindRaw;
    }
    const { identityId } = await this.candidateSessionIdentity(payload, signal);
    const { identitiesDir } = this.dirs();
    const dir = path.join(identitiesDir, identityId);
    const open = await listCandidates(dir, {});
    const listed = kind === undefined ? open : open.filter((c) => c.kind === kind);
    let memoryProviderAvailable = false;
    try {
      const providersConfig = loadProvidersFile(dir);
      memoryProviderAvailable =
        providersConfig !== null && selectProviderName(providersConfig) !== null;
    } catch {
      memoryProviderAvailable = false;
    }
    return this.ok({
      identityId,
      openCount: open.length,
      candidates: listed.map(toClientCandidate),
      memoryProviderAvailable,
    });
  }

  /**
   * User-only decision on a candidate. `sessionId` must resolve to the same
   * identity as `identityId`; the candidate store itself re-checks that the
   * candidate is still open (duplicate decisions are errors, never silent).
   * Provider failures are re-raised as fixed, path-free copy.
   */
  private async handleDecideCandidate(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientCandidateDecision>> {
    assertOnlyKeys(
      payload,
      ["sessionId", "identityId", "candidateId", "action", "note"],
      "decideCandidate payload"
    );
    const identityId = requireSlug(payload["identityId"], "identityId");
    const candidateId = requireCandidateId(payload["candidateId"]);
    const action = payload["action"];
    if (action !== "accept" && action !== "reject") {
      throw invalidArgs('action must be "accept" or "reject".');
    }
    const note = optionalNote(payload["note"]);
    const binding = await this.candidateSessionIdentity(payload, signal);
    if (binding.sessionId !== null && binding.identityId !== identityId) {
      throw new AgentIdentityError(
        "SESSION_IDENTITY_LOCKED",
        "会话绑定的身份与所请求的身份不一致。"
      );
    }
    const { identitiesDir } = this.dirs();
    const dir = path.join(identitiesDir, identityId);
    let result;
    try {
      result = await decideCandidate(
        dir,
        candidateId,
        note !== undefined ? { action, note } : { action }
      );
    } catch (error) {
      throw sanitizeCandidateFailure(error);
    }
    return this.ok({
      action: result.action,
      candidate: toClientCandidate(result.candidate),
      warning: result.warnings.length > 0 ? result.warnings.join("；") : null,
    });
  }

  private requireDistillController(): DistillController {
    if (!this.distill) {
      throw new AgentIdentityError("NOT_IMPLEMENTED", "候选整理暂不可用。");
    }
    return this.distill;
  }

  /**
   * v1.2.2: read the effective auto-distill settings. Global (no sessionId):
   * the auto switch and kinds apply plugin-wide.
   */
  private async handleGetDistillSettings(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientDistillSettings>> {
    assertOnlyKeys(payload, [], "getDistillSettings payload");
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    return this.ok(this.requireDistillController().getSettings());
  }

  /**
   * v1.2.2: persist the auto switch + allowed kinds. `mode` is "off"/"idle";
   * `kinds` is a non-empty, deduped subset of memory/definition/soul. The
   * v1.4.0 client may send soul (default off; explicit opt-in in settings).
   */
  private async handleSetDistillSettings(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientDistillSettings>> {
    assertOnlyKeys(payload, ["mode", "kinds"], "setDistillSettings payload");
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const mode = payload["mode"];
    if (mode !== "off" && mode !== "idle") {
      throw invalidArgs('mode must be "off" or "idle".');
    }
    const rawKinds = payload["kinds"];
    if (!Array.isArray(rawKinds) || rawKinds.length === 0) {
      throw invalidArgs("kinds must be a non-empty array.");
    }
    const kinds: Array<"memory" | "definition" | "soul"> = [];
    for (const entry of rawKinds) {
      if (typeof entry !== "string" || !DISTILL_KINDS.includes(entry as (typeof DISTILL_KINDS)[number])) {
        throw invalidArgs('kinds entries must be "memory", "definition" or "soul".');
      }
      const kind = entry as "memory" | "definition" | "soul";
      if (!kinds.includes(kind)) kinds.push(kind);
    }
    return this.ok(this.requireDistillController().setSettings({ mode, kinds }));
  }

  /**
   * v1.2.2: trigger one distill pass immediately for the session's agent.
   * Returns `{ok:false, reason}` when nothing ran (unknown agent, already
   * running, no llm, no new input, …) instead of failing the RPC.
   */
  private async handleRunDistillNow(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientDistillRunResult>> {
    assertOnlyKeys(payload, ["sessionId", "identityId"], "runDistillNow payload");
    const sessionId = requireSessionId(payload);
    const expectedIdentity =
      payload["identityId"] === undefined || payload["identityId"] === null || payload["identityId"] === ""
        ? null
        : requireSlug(payload["identityId"], "identityId");
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    let liveAgent: unknown;
    try {
      liveAgent = this.getAgent(sessionId);
    } catch {
      liveAgent = undefined;
    }
    if (!liveAgent) {
      return this.ok({ ok: false, reason: "该会话当前未在运行，不能整理；请先在侧栏打开它。" });
    }
    if (expectedIdentity !== null) {
      const state = await this.buildState(sessionId, signal);
      const actualIdentity = state.selection.identityId ?? state.workspace.identityId ?? null;
      if (actualIdentity !== expectedIdentity) {
        return this.ok({ ok: false, reason: "当前会话绑定的身份与页面作用身份不一致，已取消整理。" });
      }
    }
    return this.ok(await this.requireDistillController().runNow(sessionId));
  }

  /**
   * v1.3.0: user-facing conversations for the global 「现在整理」 picker.
   * No session is required; subagent sessions are excluded by the adapter.
   */
  private async handleListDistillSessions(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<{ sessions: HostUserSession[]; warnings: string[] }>> {
    assertOnlyKeys(payload, [], "listDistillSessions payload");
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    if (!this.hostSessions) return this.ok({ sessions: [], warnings: ["会话列表不可用"] });
    const value = await this.hostSessions.listUserSessions(signal);
    const runnable = value.sessions.filter((s) => {
      if (s.archived) return false;
      try {
        return !!this.getAgent(s.sessionId);
      } catch {
        return false;
      }
    });
    return this.ok({ sessions: runnable.slice(0, 40), warnings: value.warnings });
  }

  // -------------------------------------------------------------------------
  // v1.3.0: global settings page (no session)
  // -------------------------------------------------------------------------

  /** Build the full settings snapshot from the live config + stateDir. */
  private buildSnapshot(): SettingsSnapshot {
    return buildSettingsSnapshot({
      config: {
        identitiesDir: this.config.identitiesDir,
        stateDir: this.config.stateDir,
        identityByWorkspace: this.config.identityByWorkspace,
        newSessionSelector: this.config.newSessionSelector,
        distill: this.config.distill,
      },
      env: process.env as Record<string, string | undefined>,
    });
  }

  /**
   * v1.3.0: read-only global snapshot. No sessionId, no secrets, never throws.
   */
  private async handleSettingsSnapshot(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, [], "settingsSnapshot payload");
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    return this.ok(this.buildSnapshot());
  }

  /**
   * v1.3.0: copy the (read-only) default persona pack into a new custom pack
   * for the given identity. No session needed — the page passes `identityId`
   * explicitly. Returns the new pack + refreshed list.
   */
  private async handleCopyPersonaPack(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<ClientPersonaPackWriteResult>> {
    assertOnlyKeys(payload, ["identityId", "name", "description"], "copyPersonaPack payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { identitiesDir, stateDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    const cfg = loadChoiceIdentity(identityDir, identityId);

    // Assemble the current default pack text; a copy is a single-block pack.
    const loaded = loadPersonaPack(identityDir, cfg, DEFAULT_PERSONA_PACK_SLUG);
    const name =
      typeof payload["name"] === "string" && payload["name"].trim() !== ""
        ? payload["name"].trim()
        : `${cfg.name ?? identityId} 自定义`;
    const description =
      typeof payload["description"] === "string" ? payload["description"] : "从默认人格包复制而来";
    const written = createPersonaPack(identityDir, cfg, {
      slug: "",
      name,
      description,
      blocks: [{ file: "00-copy.md", text: loaded.text }],
    });
    const detail = getPersonaPackDetail(identityDir, cfg, written.slug);
    return this.ok({
      pack: this.packDto(detail, this.maxCharsFor(identityDir, cfg)),
      list: this.packList(identityId, identityDir, cfg),
    });
  }

  /**
   * v1.3.0: persist global overrides. Accepts a partial overrides object
   * (`biliAdapterEnabled` / `newSessionSelector` / `identityByWorkspace` /
   * `distill`); existing fields are preserved unless the client sends a
   * replacement. Returns the freshly rebuilt snapshot so the store updates
   * in one round-trip.
   */
  private async handleSetGlobalSettings(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(
      payload,
      ["biliAdapterEnabled", "newSessionSelector", "identityByWorkspace", "distill"],
      "setGlobalSettings payload"
    );
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { stateDir } = this.dirs();
    const current = loadSettingsOverrides(stateDir) ?? emptySettingsOverrides();

    const raw: Record<string, unknown> = { schema: SETTINGS_OVERRIDES_SCHEMA };
    if (current.distill !== undefined) raw.distill = current.distill;
    if (current.biliAdapterEnabled !== undefined) raw.biliAdapterEnabled = current.biliAdapterEnabled;
    if (current.newSessionSelector !== undefined) raw.newSessionSelector = current.newSessionSelector;
    if (current.identityByWorkspace !== undefined) raw.identityByWorkspace = current.identityByWorkspace;

    if ("biliAdapterEnabled" in payload) {
      if (typeof payload["biliAdapterEnabled"] !== "boolean") {
        throw invalidArgs("biliAdapterEnabled must be a boolean.");
      }
      raw.biliAdapterEnabled = payload["biliAdapterEnabled"];
    }
    if ("newSessionSelector" in payload) {
      if (typeof payload["newSessionSelector"] !== "boolean") {
        throw invalidArgs("newSessionSelector must be a boolean.");
      }
      raw.newSessionSelector = payload["newSessionSelector"];
    }
    if ("identityByWorkspace" in payload) {
      const map = payload["identityByWorkspace"];
      if (map === null || typeof map !== "object" || Array.isArray(map)) {
        throw invalidArgs("identityByWorkspace must be an object mapping workspace paths to identity slugs.");
      }
      const cleaned: Record<string, string> = {};
      for (const [dir, slug] of Object.entries(map as Record<string, unknown>)) {
        if (typeof dir !== "string" || dir.trim() === "" || dir.includes("\0")) {
          throw invalidArgs("identityByWorkspace keys must be non-empty strings.");
        }
        if (typeof slug !== "string" || slug.trim() === "") {
          throw invalidArgs("identityByWorkspace values must be non-empty strings.");
        }
        if (/[/\\\0]/.test(slug)) {
          throw invalidArgs("identityByWorkspace values must be identity slugs (no path separators).");
        }
        cleaned[dir] = slug;
      }
      raw.identityByWorkspace = cleaned;
    }
    if ("distill" in payload) {
      // The client sends a full effective distill config; validate strictly so
      // an invalid patch can never be persisted.
      const d = normalizeDistillConfig(payload["distill"]);
      raw.distill = d;
    }

    const normalized = normalizeSettingsOverrides(raw);
    if (normalized === null) {
      throw invalidArgs("setGlobalSettings produced invalid overrides.");
    }
    saveSettingsOverrides(stateDir, normalized);
    return this.ok(this.buildSnapshot());
  }

  /**
   * v1.3.0: switch the default memory provider for one identity. The provider
   * name is validated against `providers.json`; nothing else (no env/command/
   * args) is accepted from the client. Returns the rebuilt snapshot.
   */
  private async handleSetDefaultProvider(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["identityId", "provider"], "setDefaultProvider payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    const provider = requireProviderName(payload["provider"], "provider");
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { identitiesDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    loadChoiceIdentity(identityDir, identityId);
    setProviderDefault(identityDir, provider);
    return this.ok(this.buildSnapshot());
  }

  /**
   * v1.3.0: record (or clear) trust for a provider of one identity. Trust is
   * pinned to the current provider fingerprint (command/args/env/...), so a
   * later config change re-arms the prompt. Never accepts config fields from
   * the client.
   */
  private async handleSetProviderTrust(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["identityId", "provider", "trusted"], "setProviderTrust payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    const provider = requireProviderName(payload["provider"], "provider");
    const trusted = payload["trusted"];
    if (typeof trusted !== "boolean") {
      throw invalidArgs("trusted must be a boolean.");
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { identitiesDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    loadChoiceIdentity(identityDir, identityId);
    const config = loadProvidersFile(identityDir);
    if (config === null) {
      throw new AgentIdentityError(
        "PROVIDER_DEFAULT_MISSING",
        `No providers.json in ${identityDir}.`
      );
    }
    const cfg = config.providers[provider];
    if (!cfg) {
      throw invalidArgs(`provider "${provider}" is not defined in providers.json.`);
    }
    if (trusted) {
      applyProviderTrust(cfg, true);
    } else {
      clearProviderTrust(cfg as unknown as Record<string, unknown>);
    }
    saveProvidersFile(identityDir, config);
    return this.ok(this.buildSnapshot());
  }

  /**
   * v1.3.0: toggle the anchor-scoped memory switch ("chain" | "off") of one
   * identity. Persisted to identity.json atomically; returns the rebuilt
   * snapshot.
   */
  private async handleSetAnchorMemory(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["identityId", "anchorMemory"], "setAnchorMemory payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    const anchorMemory = payload["anchorMemory"];
    if (anchorMemory !== "chain" && anchorMemory !== "off") {
      throw invalidArgs('anchorMemory must be "chain" or "off".');
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { identitiesDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    loadChoiceIdentity(identityDir, identityId);
    setAnchorMemory(identityDir, anchorMemory);
    return this.ok(this.buildSnapshot());
  }

  /**
   * v1.3.0: save global wake.document settings (include / max_chars / on_error)
   * into one identity's wake.json. Returns the rebuilt snapshot.
   */
  private async handleSetWakeSettings(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["identityId", "include", "maxChars", "onError"], "setWakeSettings payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    const include = payload["include"];
    if (!Array.isArray(include) || include.some((x) => typeof x !== "string")) {
      throw invalidArgs("include must be an array of wake field names.");
    }
    const maxChars = payload["maxChars"];
    if (typeof maxChars !== "number" || !Number.isInteger(maxChars) || maxChars <= 0) {
      throw invalidArgs("maxChars must be a positive integer.");
    }
    const onError = payload["onError"];
    if (onError !== "degrade" && onError !== "error") {
      throw invalidArgs('onError must be "degrade" or "error".');
    }
    if (signal?.aborted) {
      throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    }
    const { identitiesDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    const cfg = loadChoiceIdentity(identityDir, identityId);
    saveWakeSettings(identityDir, cfg, {
      include: include as ("persona" | "definition" | "soul" | "handoff" | "provider")[],
      maxChars,
      onError,
    });
    return this.ok(this.buildSnapshot());
  }

  /**
   * v1.5.0: write a user-authored soul version (new / edit / delete / clear /
   * revert-as-new). The whole desired entry set is passed; history stays
   * append-only and the version check is optimistic. No session is required.
   */
  private async handleWriteSoul(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["identityId", "expectVersion", "entries", "reason"], "writeSoul payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    const expectVersion = payload["expectVersion"];
    if (typeof expectVersion !== "number" || !Number.isInteger(expectVersion) || expectVersion < 0) {
      throw invalidArgs("expectVersion must be a non-negative integer.");
    }
    const rawEntries = payload["entries"];
    if (!Array.isArray(rawEntries)) throw invalidArgs("entries must be an array.");
    if (rawEntries.length > 200) throw invalidArgs("entries must not exceed 200 items.");
    const entries: SoulEntry[] = rawEntries.map((row, i) => {
      if (!isRecord(row)) throw invalidArgs(`entries[${i}] must be an object.`);
      const id = row["id"];
      const text = row["text"];
      const addedAt = row["added_at"];
      const source = row["source"];
      if (typeof id !== "string" || id.trim() === "") throw invalidArgs(`entries[${i}].id must be a non-empty string.`);
      if (typeof text !== "string") throw invalidArgs(`entries[${i}].text must be a string.`);
      if (text.length > 4000) throw invalidArgs(`entries[${i}].text is too long.`);
      if (typeof addedAt !== "string") throw invalidArgs(`entries[${i}].added_at must be a timestamp string.`);
      if (typeof source !== "string" || source.trim() === "") throw invalidArgs(`entries[${i}].source must be a non-empty string.`);
      const out: SoulEntry = { id, text, added_at: addedAt, source };
      if (row["candidate_id"] !== undefined) {
        if (typeof row["candidate_id"] !== "string") throw invalidArgs(`entries[${i}].candidate_id must be a string.`);
        out.candidate_id = row["candidate_id"];
      }
      return out;
    });
    const reason = payload["reason"];
    if (reason !== undefined && typeof reason !== "string") throw invalidArgs("reason must be a string.");
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    const { identitiesDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    loadChoiceIdentity(identityDir, identityId);
    await writeSoulVersion(identityDir, {
      expectVersion,
      entries,
      ...(reason !== undefined ? { reason } : {}),
    });
    return this.ok(this.buildSnapshot());
  }

  // -------------------------------------------------------------------------
  // v1.3.0: system page actions (recycle bin, package I/O, definition history)
  // -------------------------------------------------------------------------

  private backupIdFromPayload(payload: Record<string, unknown>, key = "backupId"): string {
    const raw = payload[key];
    if (
      typeof raw !== "string" ||
      raw.length === 0 ||
      raw.length > 200 ||
      raw === "." ||
      raw === ".." ||
      raw.includes("..") ||
      !/^[A-Za-z0-9._-]+$/.test(raw)
    ) {
      throw invalidArgs("backupId must be a plain recycle-bin entry name.");
    }
    const { stateDir } = this.dirs();
    const backupDir = path.resolve(resolveBackupDir({ backup: raw, stateDir }));
    const trashRoot = path.resolve(stateDir, "trash", "identities");
    if (path.dirname(backupDir) !== trashRoot) {
      throw invalidArgs("backupId must name an entry in the recycle bin.");
    }
    return backupDir;
  }

  private async handleRestoreIdentityBackup(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["backupId"], "restoreIdentityBackup payload");
    const backupDir = this.backupIdFromPayload(payload);
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    const { identitiesDir, stateDir } = this.dirs();
    hostRestoreIdentity({ backup: backupDir, identitiesDir, stateDir });
    return this.ok(this.buildSnapshot());
  }

  private async handleDeleteIdentityBackup(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["backupId", "confirm"], "deleteIdentityBackup payload");
    const backupDir = this.backupIdFromPayload(payload);
    const backupId = path.basename(backupDir);
    const confirm = payload["confirm"];
    if (typeof confirm !== "string" || confirm !== backupId) {
      throw invalidArgs("confirm must equal backupId to permanently delete a backup.");
    }
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    if (!fs.existsSync(backupDir)) throw invalidArgs("备份不存在或已被移除。");
    fs.rmSync(backupDir, { recursive: true, force: true });
    return this.ok(this.buildSnapshot());
  }

  private async handleExportIdentity(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<{ identityId: string; directory: string; fileCount: number; snapshot: SettingsSnapshot }>> {
    assertOnlyKeys(payload, ["identityId"], "exportIdentity payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    const { identitiesDir, stateDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    loadChoiceIdentity(identityDir, identityId);
    const outRoot = path.join(stateDir, "exports");
    fs.mkdirSync(outRoot, { recursive: true });
    const result = hostExportIdentity(identityDir, { outDir: outRoot });
    return this.ok({
      identityId,
      directory: result.packageDir,
      fileCount: result.fileCount,
      snapshot: this.buildSnapshot(),
    });
  }

  private async handleImportIdentity(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<{ identityId: string; uid: string; snapshot: SettingsSnapshot }>> {
    assertOnlyKeys(payload, ["packagePath", "as", "keepUid"], "importIdentity payload");
    const packagePath = payload["packagePath"];
    if (typeof packagePath !== "string" || packagePath.trim().length === 0 || packagePath.length > 2048) {
      throw invalidArgs("packagePath must be a non-empty absolute directory path.");
    }
    if (!path.isAbsolute(packagePath.trim())) {
      throw invalidArgs("packagePath must be an absolute directory path.");
    }
    const asRaw = payload["as"];
    let as: string | undefined;
    if (asRaw !== undefined && asRaw !== null && asRaw !== "") {
      as = requireSlug(asRaw, "as");
    }
    const keepUid = payload["keepUid"];
    if (keepUid !== undefined && typeof keepUid !== "boolean") {
      throw invalidArgs("keepUid must be a boolean.");
    }
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    const { identitiesDir } = this.dirs();
    const result = hostImportIdentity(packagePath.trim(), {
      ...(as !== undefined ? { as } : {}),
      ...(keepUid === true ? { keepUid: true } : {}),
      env: { ...process.env, WAKEFILE_HOME: path.dirname(identitiesDir) },
    });
    return this.ok({ identityId: result.id, uid: result.uid, snapshot: this.buildSnapshot() });
  }

  private async handleListDefinitionHistory(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<{ versions: Array<{ version: number; at: string; author: string; reason: string | null; text: string }> }>> {
    assertOnlyKeys(payload, ["identityId"], "listDefinitionHistory payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    const { identitiesDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    loadChoiceIdentity(identityDir, identityId);
    let versions: ReturnType<typeof loadDefinitionHistory>;
    try {
      versions = loadDefinitionHistory(identityDir);
    } catch {
      throw new AgentIdentityError("DEFINITION_INVALID", "定义历史无法读取，请检查记录文件。");
    }
    return this.ok({
      versions: versions.map((v) => ({
        version: v.version,
        at: v.at,
        author: v.author,
        reason: v.reason ?? null,
        text: v.text,
      })),
    });
  }

  private async handleRevertDefinition(
    payload: Record<string, unknown>,
    signal: AbortSignal
  ): Promise<RpcResult<SettingsSnapshot>> {
    assertOnlyKeys(payload, ["identityId", "expectVersion", "targetVersion"], "revertDefinition payload");
    const identityId = requireSlug(payload["identityId"], "identityId");
    const expectVersion = payload["expectVersion"];
    const targetVersion = payload["targetVersion"];
    if (typeof expectVersion !== "number" || !Number.isInteger(expectVersion) || expectVersion < 0) {
      throw invalidArgs("expectVersion must be a non-negative integer.");
    }
    if (typeof targetVersion !== "number" || !Number.isInteger(targetVersion) || targetVersion < 0) {
      throw invalidArgs("targetVersion must be a non-negative integer.");
    }
    if (signal?.aborted) throw new AgentIdentityError("STATE_IO_ERROR", "Request was aborted.");
    const { identitiesDir } = this.dirs();
    const identityDir = path.join(identitiesDir, identityId);
    loadChoiceIdentity(identityDir, identityId);
    await revertDefinition(identityDir, targetVersion, {
      author: "user",
      expectVersion,
      reason: "从全局设置页回滚定义",
    });
    return this.ok(this.buildSnapshot());
  }
}

// ---------------------------------------------------------------------------
// D4b proposal DTO helpers
// ---------------------------------------------------------------------------

function toClientProposal(p: ProposalView): ClientDefinitionProposal {
  return {
    id: p.id,
    at: p.at,
    author: p.author,
    baseVersion: p.base_version,
    text: p.text,
    reason: p.reason ?? null,
    evidence: p.evidence.map((e) => ({
      quote: e.quote,
      ref: e.ref ?? null,
      source: e.source ?? null,
      at: e.at ?? null,
      verified: e.verified === true,
    })),
    status: p.status,
    decidedBy: p.decided_by,
    decidedAt: p.decided_at ?? null,
    note: p.note ?? null,
    appliedVersion: p.applied_version ?? null,
    expired: p.expired,
  };
}

function proposalDecidability(
  p: ProposalView
): Pick<ClientDefinitionProposalDetail, "canAccept" | "canReject" | "blockedReason"> {
  if (p.status === "accepted") return { canAccept: false, canReject: false, blockedReason: "该提议已被接受。" };
  if (p.status === "rejected") return { canAccept: false, canReject: false, blockedReason: "该提议已被拒绝。" };
  if (p.expired) {
    return { canAccept: false, canReject: true, blockedReason: "定义已变化，请重新提议；此提议只能拒绝。" };
  }
  return { canAccept: true, canReject: true, blockedReason: null };
}

/** v0.7.0: candidateId is an opaque UUIDv7; reject path-like or oversized input early. */
function requireCandidateId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > 128) {
    throw invalidArgs("candidateId must be a non-empty string of at most 128 characters.");
  }
  if (/[/\\\0]/.test(value)) throw invalidArgs("candidateId must not contain path separators.");
  return value;
}

function toClientCandidate(c: Candidate): ClientCandidate {
  return {
    id: c.id,
    at: c.at,
    kind: c.kind,
    author: c.author,
    text: c.text,
    reason: c.reason ?? null,
    evidence: c.evidence.map((e) => ({
      quote: e.quote,
      ref: e.ref ?? null,
      source: e.source ?? null,
      at: e.at ?? null,
      verified: e.verified === true,
    })),
    window: c.window
      ? { from: c.window.from, to: c.window.to, digest: c.window.digest }
      : null,
    originSession: c.origin_session ?? null,
    origin: c.origin,
    status: c.status,
    decidedBy: c.decided_by,
    decidedAt: c.decided_at ?? null,
    note: c.note ?? null,
    applied: c.applied ? { ...c.applied } : null,
  };
}

/**
 * Provider failures can embed a provider name, command line or directory from
 * the Host config. The Client only ever receives fixed, readable copy.
 */
function sanitizeCandidateFailure(error: unknown): unknown {
  if (!isAgentIdentityError(error)) return error;
  const code = error.code;
  if (code === "PROVIDER_ERROR") {
    if (/未配置 provider|cannot remember/i.test(error.message)) {
      return new AgentIdentityError("PROVIDER_ERROR", "未配置 provider，无法写入记忆。");
    }
    return new AgentIdentityError("PROVIDER_ERROR", "provider 调用失败，未能写入记忆。");
  }
  if (code === "PROVIDER_TIMEOUT") {
    return new AgentIdentityError("PROVIDER_TIMEOUT", "provider 超时，未能写入记忆，请稍后重试。");
  }
  if (code === "PROVIDER_DEFAULT_MISSING") {
    return new AgentIdentityError("PROVIDER_DEFAULT_MISSING", "未配置默认 provider，无法写入记忆。");
  }
  if (code === "PROVIDER_UNTRUSTED") {
    return new AgentIdentityError("PROVIDER_UNTRUSTED", "provider 不可信，已拒绝写入记忆。");
  }
  if (code === "CANDIDATE_INVALID" && PATH_LIKE_MESSAGE_RE.test(error.message)) {
    return new AgentIdentityError("CANDIDATE_INVALID", "候选记录暂时无法读写，请稍后重试。");
  }
  return error;
}

// ---------------------------------------------------------------------------
// DSH connection wiring
// ---------------------------------------------------------------------------

/** Minimal shape of the Connection RPC registry the Host adapter calls. */
export interface HostConnectionRpcLike {
  handle(
    channel: string,
    handler: (
      endpoint: string,
      payload: unknown,
      signal: AbortSignal,
      peer?: unknown
    ) => Promise<RpcResult>
  ): unknown;
}

export interface MountIdentityRpcResult {
  registered: boolean;
  /** Disposer returned by `rpc.handle`, when it returned a function. */
  dispose: (() => unknown) | null;
}

export interface MountIdentityRpcOptions {
  /** Sub-context that carries `connection` (from `ctx.inject([...], cb)`), or the connection service itself. */
  connection: unknown;
  service: IdentityRpcService;
  /** Log prefix caller (keeps the existing `[wakefile]` shape). */
  logWarn?: (message: string) => void;
}

/**
 * Register the channel on the DSH Connection RPC registry.
 *
 * 0.3.0-rc.2's `connection.rpc.handle(channel, handler)` validates the channel,
 * mounts an `auth: 'required'` prefix route on the WebServer and returns an
 * async disposer (it is itself `owner.effect(...)`). Any missing service or
 * registration failure is logged and swallowed so wake/adapter behavior is
 * unaffected.
 */
export function mountIdentityRpc(options: MountIdentityRpcOptions): MountIdentityRpcResult {
  const warn = options.logWarn ?? ((m: string) => console.warn(`[wakefile] ${m}`));
  try {
    const candidate = options.connection as
      | { connection?: { rpc?: HostConnectionRpcLike }; rpc?: HostConnectionRpcLike }
      | null
      | undefined;
    const rpc = candidate?.connection?.rpc ?? candidate?.rpc;
    if (!rpc || typeof rpc.handle !== "function") {
      warn("connection.rpc.handle is unavailable; identity picker RPC is not registered.");
      return { registered: false, dispose: null };
    }
    const dispose = rpc.handle(RPC_CHANNEL, (endpoint, payload, signal) => {
      // Defensive: the 0.3.0-rc.2 handler always provides a signal, but an
      // older/alternative carrier may omit it.
      const effective = signal ?? new AbortController().signal;
      return options.service.call(endpoint, payload, effective);
    });
    return {
      registered: true,
      dispose: typeof dispose === "function" ? (dispose as () => unknown) : null,
    };
  } catch (error) {
    warn(
      `identity picker RPC registration failed: ${error instanceof Error ? error.message : String(error)}`
    );
    return { registered: false, dispose: null };
  }
}

export type { ChoiceProblem };
