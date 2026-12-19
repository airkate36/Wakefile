import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolvePaths } from "../config.js";
import {
  listIdentities,
  loadIdentity,
  resolveIdentityDir,
} from "../identity.js";
import { loadWakeConfig, runWake } from "../wake.js";
import { readSessionLock } from "../session.js";
import type { PersonaSwitch, SessionLock } from "../session.js";
import {
  bindValidatedChoice,
  clearPendingChoice,
  isInvalidChoiceError,
  isRetryableStateError,
  readPendingChoice,
  resolveChoicePriority,
  toChoiceProblem,
  validateChoice,
  validatePendingChoice,
  type ValidatedIdentityChoice,
} from "../choice.js";
import { recallForWake } from "../provider/index.js";
import type { WakeResult } from "../types.js";
import { IdentityRpcService, mountIdentityRpc } from "./identity-rpc.js";
import type {
  ClientDistillRunResult,
  ClientDistillSettings,
  DistillController,
} from "./identity-rpc.js";
import { HostSessionsAdapter, type HostSessionServices } from "./host-sessions.js";
import { ensureBiliProtection } from "./bili-adapter.js";
import {
  normalizeDistillConfig,
  runDistill,
  stripSystemReminders,
  type DistillConfig,
  type DistillLlmLike,
  type RunDistillResult,
} from "./distill.js";
import {
  saveDistillOverride,
  type DistillOverride,
} from "./distill-settings.js";
import {
  loadEffectiveDistillConfig,
  loadSettingsOverrides,
} from "./settings-snapshot.js";
import { emptySettingsOverrides, type SettingsOverrides } from "../settings-schema.js";

/**
 * DSH host adapter (v0.2.0).
 *
 * The bundle listens for newly created DSH agents and injects the identity
 * wake document. `startup` sessions receive the wake unconditionally (v0.1.1
 * behavior). On `resume` / `clear` / `compact`, the adapter first inspects the
 * agent's visible messages: a wake for the same identity is left alone (no
 * rebuild, no new lock write), a wake for another identity or an unreadable
 * history is skipped with a warning, and a history without any identity wake
 * gets the resolved identity injected.
 *
 * A real `/compact` does not recreate the agent, so the adapter also watches
 * `session/event` for a successful `compaction/end` and re-injects the wake
 * (with the identity and config registered at creation time) only when the
 * compacted surface no longer shows it. Identity resolution, wake budgeting and
 * session locking stay in the core package so the CLI and the adapter always
 * produce the same document.
 */

export const name = "wakefile";
export const inject = ["workingDirectory", "agents"];

export interface AgentIdentityPluginConfig {
  /** Identity slug or path. Omit to auto-select the only identity in the store. */
  identity?: string;
  /** Absolute (or cwd-relative) path to one identity directory. */
  identityDir?: string;
  /** Override the identities directory used for slug resolution/auto-selection. */
  identitiesDir?: string;
  /** Override the session-lock state directory. */
  stateDir?: string;
  /**
   * Map workspace directories to identity slugs. When set, only sessions whose
   * workspace matches a key receive an identity wake; unmatched workspaces are
   * left alone. Longest matching directory prefix wins.
   */
  identityByWorkspace?: Record<string, string>;
  /**
   * P3 selector path (default true). When true, `startup` does not inject a
   * wake immediately: the first step's `agent/pre-step` resolves the session's
   * choice (pending > workspace default > none), validates it, builds the wake
   * and locks the session. Set to false to restore the v0.2.1 startup injection
   * (rollback switch).
   */
  newSessionSelector?: boolean;
  /**
   * Automatic candidate distillation (v0.7.0). Default `mode: "off"`: no LLM
   * call, no file write. With `mode: "idle"` the adapter listens to
   * `agent/status` and after a session goes idle asks `ctx.llm` (through a
   * private `ctx.inject(["llm"], ...)`) for candidates; candidates only enter
   * the review inbox and are never accepted or written automatically.
   */
  distill?: DistillConfig;
}

export interface HostContextLike {
  effect(callback: () => (() => void) | void): (() => void) | void;
  on(event: string, listener: (...args: any[]) => unknown): () => void;
  workingDirectory?: {
    ensure(agent: unknown, signal?: AbortSignal): Promise<string>;
  };
  /**
   * Cordis service injection (optional in tests). The P3-beta RPC channel is
   * registered inside `ctx.inject(['connection','webServer'], ...)` without
   * changing the plugin's static `inject` list, so a deployment without those
   * services keeps its wake/adapter behavior unchanged.
   */
  inject?(services: string[], callback: (sub: any) => unknown): unknown;
  /**
   * DSH LLM runtime (`ctx.llm`), only consulted when `distill.mode === "idle"`.
   * Reached through a private `ctx.inject(["llm"], ...)` so the static `inject`
   * list stays unchanged for hosts without the `llm` service.
   */
  llm?: unknown;
  /** DSH agent registry (`ctx.agents.get(sessionId)`); optional in tests. */
  agents?: { get(id: string): unknown };
  /** v0.4.2: optional Host services for the "接续旧对话" list (all tolerated missing). */
  sessionQuery?: unknown;
  workspaceController?: unknown;
  get?(name: string): unknown;
}

export interface AgentLike {
  id: string;
  inject(message: DshWakeMessage): void;
  session?: AgentSessionLike;
}

export interface AgentSessionLike {
  id?: string;
  deriveMessages?: () => readonly DshVisibleMessage[];
}

export interface DshVisibleContentBlock {
  type?: string;
  text?: string;
}

/** Subset of DSH's model-visible `Message` the adapter needs to inspect. */
export interface DshVisibleMessage {
  id?: string;
  role?: string;
  content?: string | readonly DshVisibleContentBlock[];
  source?: { kind?: string };
}

export interface AgentCreatedPayload {
  agent?: AgentLike;
  source?: string;
  signal?: AbortSignal;
}

export interface DshSessionEventLike {
  type?: string;
  data?: { error?: unknown; [key: string]: unknown };
  [key: string]: unknown;
}

/**
 * A DSH user-role message (the `UserMessage` type from `@deepseek-ai/dsh-llm`).
 * `agent/pre-step` admits these by identity; the wake message created by
 * `createWakeMessage` is accepted as-is when prepended to the claimed batch.
 */
export interface DshUserMessage {
  id: string;
  role: "user";
  content: readonly { type: string; text?: string }[];
  source: { kind: string; [key: string]: unknown };
}

/**
 * `agent/pre-step` waterfall payload (DSH `dsh-agent/src/runtime-types.ts`).
 * The dispatcher injects `agent`; `messages` is the exclusively claimed batch.
 */
export interface PreStepPayload {
  agent?: AgentLike;
  messages?: readonly unknown[];
  turn?: number;
  step?: number;
  signal?: AbortSignal;
}

/**
 * `PreStepDecision` (DSH `dsh-agent/src/runtime-types.ts`): either `reject`
 * (the step is not opened; no message is admitted and no model request runs)
 * or `enter` with the complete batch of messages admitted in order after
 * `step/start`. `reject` carries no text — the invalid-choice red state is
 * surfaced by the P3-beta Client, not by the session log.
 */
export type PreStepDecision =
  | { kind: "reject" }
  | { kind: "enter"; messages: DshUserMessage[]; startsRequestSeries?: true };

export interface DshWakeMessage {
  id: string;
  role: "user";
  content: [{ type: "text"; text: string }];
  source: { kind: "wakefile"; form: "instructions" };
}

const LOG_PREFIX = "[wakefile]";
const IDENTITY_PRECEDENCE_NOTE =
  "> **Identity precedence:** This wake defines your identity for this session. If another injected memory, profile, or workspace instruction claims a different name or role, follow this wake and do not introduce yourself with the other name.\n" +
  ">\n" +
  "> 身份优先级：本段是当前会话的身份定义；若其他记忆或工作区说明与姓名/角色冲突，以本段为准，不要用其他名字自称。";

const CONFIG_KEYS = new Set([
  "identity",
  "identityDir",
  "identitiesDir",
  "stateDir",
  "identityByWorkspace",
  "newSessionSelector",
  "distill",
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeConfig(raw: unknown): AgentIdentityPluginConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("wakefile config must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  const out: AgentIdentityPluginConfig = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(`wakefile config has unknown field: ${key}`);
    }
    if (value === undefined) continue;
    if (key === "newSessionSelector") {
      if (typeof value !== "boolean") {
        throw new Error("wakefile config.newSessionSelector must be a boolean.");
      }
      out.newSessionSelector = value;
      continue;
    }
    if (key === "distill") {
      out.distill = normalizeDistillConfig(value);
      continue;
    }
    if (key === "identityByWorkspace") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("wakefile config.identityByWorkspace must be an object.");
      }
      const map: Record<string, string> = {};
      for (const [workspacePath, identity] of Object.entries(
        value as Record<string, unknown>
      )) {
        if (workspacePath.trim() === "") {
          throw new Error(
            "wakefile config.identityByWorkspace keys must be non-empty paths."
          );
        }
        if (typeof identity !== "string" || identity.trim() === "") {
          throw new Error(
            `wakefile config.identityByWorkspace[${JSON.stringify(workspacePath)}] must be a non-empty identity slug.`
          );
        }
        map[workspacePath.trim()] = identity.trim();
      }
      out.identityByWorkspace = map;
      continue;
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`wakefile config.${key} must be a non-empty string.`);
    }
    (out as Record<string, unknown>)[key] = value.trim();
  }
  return out;
}

function normalizeWorkspacePath(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/**
 * Resolve an identity for a DSH workspace directory. Without an
 * identityByWorkspace map this keeps the legacy identity/auto-selection
 * behavior. With a map, unmatched workspaces return null: no identity wake is
 * injected there (the caller should skip silently, not fall back to a guess).
 */
/**
 * Return the configured identity slug/path for a workspace directory, or null
 * when the workspace is not mapped. Longest matching directory prefix wins.
 */
export function matchWorkspaceIdentity(
  config: AgentIdentityPluginConfig,
  workspacePath: string
): string | null {
  const mapping = config.identityByWorkspace;
  if (!mapping || Object.keys(mapping).length === 0) return null;
  if (typeof workspacePath !== "string" || workspacePath.trim() === "") return null;
  const target = normalizeWorkspacePath(workspacePath);
  let matched: { length: number; identity: string } | undefined;
  for (const [dir, identity] of Object.entries(mapping)) {
    const candidate = normalizeWorkspacePath(dir);
    const isExact = target === candidate;
    const isChild = target.startsWith(candidate + path.sep);
    if ((isExact || isChild) && (!matched || candidate.length > matched.length)) {
      matched = { length: candidate.length, identity };
    }
  }
  return matched ? matched.identity : null;
}

export function resolveIdentityDirForWorkspace(
  config: AgentIdentityPluginConfig,
  workspacePath: string,
  env: Record<string, string | undefined> = process.env
): string | null {
  const mapping = config.identityByWorkspace;
  if (!mapping || Object.keys(mapping).length === 0) {
    return resolveAdapterIdentityDir(config, env);
  }
  const identity = matchWorkspaceIdentity(config, workspacePath);
  if (identity === null) return null;
  const paths = resolvePaths({
    env,
    identitiesDir: config.identitiesDir,
    stateDir: config.stateDir,
  });
  return resolveIdentityDir(identity, paths.identitiesDir);
}

/**
 * Pick the identity directory for an adapter run. Resolution order:
 *   1. config.identityDir
 *   2. config.identity (slug or path)
 *   3. the only identity under identitiesDir
 * If multiple identities exist, the user must set config.identity; silent
 * guessing would bind a session to the wrong persona.
 */
export function resolveAdapterIdentityDir(
  config: AgentIdentityPluginConfig,
  env: Record<string, string | undefined> = process.env
): string {
  const paths = resolvePaths({
    env,
    identitiesDir: config.identitiesDir,
    stateDir: config.stateDir,
  });
  if (config.identityDir) return path.resolve(config.identityDir);
  if (config.identity) {
    return resolveIdentityDir(config.identity, paths.identitiesDir);
  }
  const available = listIdentities(paths.identitiesDir);
  if (available.length === 1) {
    return path.join(paths.identitiesDir, available[0]!);
  }
  if (available.length === 0) {
    throw new Error(
      `No identity found under ${paths.identitiesDir}. Create one with "wakefile init <id>" or set config.identityDir.`
    );
  }
  throw new Error(
    `Multiple identities found (${available.join(", ")}); set config.identity to choose one.`
  );
}

/**
 * Build the wake result for one DSH session. `runWake` performs the session
 * lock (writes under stateDir unless dry-run) and provider recall according to
 * the identity's wake.json. Callers are responsible for turning this into a
 * UserMessage and injecting it.
 */
export async function buildWakeForAgent(
  sessionId: string,
  config: AgentIdentityPluginConfig = {},
  env: Record<string, string | undefined> = process.env
): Promise<WakeResult> {
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    throw new Error("Session id is required.");
  }
  const paths = resolvePaths({
    env,
    identitiesDir: config.identitiesDir,
    stateDir: config.stateDir,
  });
  const identityDir = resolveAdapterIdentityDir(config, env);
  const cfg = loadIdentity(identityDir);
  const wakeConfig = loadWakeConfig(identityDir, cfg);
  // P4-D3a: a locked session keeps the persona pack it was bound with (resume,
  // compaction and retries rebuild with the same pack). Old locks without the
  // field stay on default. An empty/unknown pack is not silently defaulted in
  // the lock check: runWake validates the pack and the session is rejected.
  const lock = readSessionLock(paths.stateDir, sessionId);
  const lockedPack =
    lock !== null && lock.mode === "identity" && lock.persona_pack !== undefined
      ? lock.persona_pack
      : undefined;
  const result = await runWake({
    identityDir,
    cfg,
    wakeConfig,
    stateDir: paths.stateDir,
    sessionId,
    recallFn: recallForWake,
    headerNote: IDENTITY_PRECEDENCE_NOTE,
    ...(lockedPack !== undefined ? { personaPack: lockedPack } : {}),
  });
  logProviderQuerySource(sessionId, result);
  return result;
}

/** Build the message passed to agent.inject. The source kind is plugin-owned. */
export function createWakeMessage(result: WakeResult): DshWakeMessage {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text: result.text }],
    source: { kind: "wakefile", form: "instructions" },
  };
}

/** Diagnostic only: record where the recall query came from, never its text. */
function logProviderQuerySource(sessionId: string, result: WakeResult): void {
  console.warn(`${LOG_PREFIX} session ${sessionId}: providerQuery source=${result.provider_query_source}`);
}

/**
 * Build the wake for an already validated choice without writing the lock
 * (`deferLock`): the caller binds the session only after the wake document was
 * produced, so a failed persona/provider build never leaves a half-locked session.
 * `warnings` include `PERSONA_CHANGED` when an existing lock carries another digest.
 */
export async function buildWakeForChoice(
  sessionId: string,
  validated: ValidatedIdentityChoice,
  stateDir: string,
  options: { anchorId?: string | null; providerQuery?: string } = {}
): Promise<WakeResult> {
  const anchorId = options.anchorId ?? validated.anchorId ?? null;
  const wakeConfig = loadWakeConfig(validated.identityDir, validated.cfg);
  // The wake text schema is unchanged: when continuing an old session we only
  // append one note to the existing header (counted against max_chars).
  const headerNote =
    anchorId === null
      ? IDENTITY_PRECEDENCE_NOTE
      : `${IDENTITY_PRECEDENCE_NOTE}\n>\n> Continuation anchor (旧会话接续): ${anchorId}`;
  const result = await runWake({
    identityDir: validated.identityDir,
    cfg: validated.cfg,
    wakeConfig,
    stateDir,
    sessionId,
    recallFn: recallForWake,
    headerNote,
    anchorId,
    deferLock: true,
    personaPack: validated.personaPack,
    providerQuery: options.providerQuery,
    providerQueryOrigin: "user_message",
  });
  logProviderQuerySource(sessionId, result);
  if (anchorId !== null) {
    return {
      ...result,
      // Keep the anchor in the result (and any caller log) without altering the wake text schema.
      anchor_id: anchorId,
    } as WakeResult & { anchor_id: string };
  }
  return result;
}

type VisibleWakeState =
  | { kind: "same" }
  | { kind: "none" }
  | { kind: "different"; uid: string | null }
  | { kind: "unavailable"; reason: string };

const IDENTITY_SOURCE_KINDS = new Set(["wakefile", "agent-identity"]);

function isIdentitySourceKind(kind: unknown): boolean {
  return typeof kind === "string" && IDENTITY_SOURCE_KINDS.has(kind);
}

const WAKE_UID_PATTERN = /<!--\s*(?:wakefile|agent-identity):\s*(\S+?)\s*-->/g;

function wakeTextOf(message: DshVisibleMessage): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type !== "text") continue;
    if (typeof block.text === "string") text += `${block.text}\n`;
  }
  return text;
}

/**
 * v1.5.4: derive the dynamic provider query from the claimed pre-step batch.
 * Returns the body of the last pure-text user message (role "user", source
 * kind "user", at least one non-empty text block), with inline
 * `<system-reminder>` envelopes removed. Non-text blocks and non-user sources
 * are skipped. Text blocks are joined with newlines so adjacent blocks cannot
 * accidentally merge tokens. Returns undefined when none exists — callers then
 * omit `providerQuery` so `runWake` falls back to the seed query.
 */
function providerQueryOf(messages: readonly unknown[]): string | undefined {
  let last: string | undefined;
  for (const item of messages) {
    if (!item || typeof item !== "object") continue;
    const msg = item as DshUserMessage;
    if (msg.role !== "user") continue;
    const source = msg.source;
    if (source && typeof source === "object" && source.kind !== "user") continue;
    const content = msg.content;
    if (!Array.isArray(content)) continue;
    const parts: string[] = [];
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text" && typeof block.text === "string") {
        const text = stripSystemReminders(block.text).trim();
        if (text !== "") parts.push(text);
      }
    }
    const text = parts.join("\n").trim();
    if (text === "" || text.startsWith("# Wake —")) continue;
    last = text;
  }
  return last;
}

function wakeUidsOf(message: DshVisibleMessage): string[] {
  const text = wakeTextOf(message);
  const uids: string[] = [];
  for (const match of text.matchAll(WAKE_UID_PATTERN)) {
    if (match[1]) uids.push(match[1]);
  }
  return uids;
}

const SWITCH_MARKER_PATTERN = /<!--\s*(?:wakefile|agent-identity)-switch:\s*(\d+)\s*-->/g;

function latestPersonaSwitch(lock: SessionLock | null): PersonaSwitch | null {
  if (!lock || lock.mode !== "identity") return null;
  const history = lock.persona_switches;
  if (!Array.isArray(history) || history.length === 0) return null;
  return history[history.length - 1] ?? null;
}

/** Whether the model-visible surface already contains the announcement for this switch seq. */
function switchMarkerState(session: unknown, seq: number): "found" | "missing" | "unavailable" {
  if (!session || typeof session !== "object") return "unavailable";
  const derive = (session as AgentSessionLike).deriveMessages;
  if (typeof derive !== "function") return "unavailable";
  let messages: unknown;
  try {
    messages = derive.call(session);
  } catch {
    return "unavailable";
  }
  if (!Array.isArray(messages)) return "unavailable";
  for (const item of messages) {
    if (!item || typeof item !== "object") continue;
    const message = item as DshVisibleMessage;
    const source = message.source;
    if (!source || typeof source !== "object" || !isIdentitySourceKind(source.kind)) continue;
    const text = wakeTextOf(message);
    for (const match of text.matchAll(SWITCH_MARKER_PATTERN)) {
      if (Number(match[1]) === seq) return "found";
    }
  }
  return "missing";
}

/**
 * P4-D3.1: a persona-switch wake is a normal identity wake with a plain
 * declaration at the top. The sequence comment lets pre-step recognize exactly
 * which switch has already been delivered, without altering the uid marker.
 */
function withSwitchDeclaration(result: WakeResult, lock: SessionLock | null): DshWakeMessage {
  const message = createWakeMessage(result);
  const sw = latestPersonaSwitch(lock);
  if (sw === null) return message;
  const note =
    `<!-- wakefile-switch: ${sw.seq} -->\n\n` +
    `> 人格包切换声明（第 ${sw.seq} 次）：旧人格包已作废；当前人格包为 \`${sw.to}\`。` +
    `请以本消息中的新人格为准，后续回答按新人格执行。\n\n`;
  return { ...message, content: [{ type: "text", text: note + message.content[0].text }] };
}

/**
 * Inspect the model-visible surface for identity wakes. A missing or
 * throwing `deriveMessages()` is reported as unavailable: the caller must skip
 * rather than risk injecting a duplicate. A wake whose uid cannot be read is
 * treated as "different" for the same conservative reason.
 */
function inspectVisibleWake(
  session: unknown,
  expectedUid: string
): VisibleWakeState {
  if (!session || typeof session !== "object") {
    return { kind: "unavailable", reason: "agent.session.deriveMessages() is unavailable" };
  }
  const derive = (session as AgentSessionLike).deriveMessages;
  if (typeof derive !== "function") {
    return { kind: "unavailable", reason: "agent.session.deriveMessages() is unavailable" };
  }
  let messages: unknown;
  try {
    messages = derive.call(session);
  } catch (error) {
    return {
      kind: "unavailable",
      reason: `agent.session.deriveMessages() failed: ${errorMessage(error)}`,
    };
  }
  if (!Array.isArray(messages)) {
    return {
      kind: "unavailable",
      reason: "agent.session.deriveMessages() did not return an array",
    };
  }
  let sawSame = false;
  for (const item of messages) {
    if (!item || typeof item !== "object") continue;
    const message = item as DshVisibleMessage;
    const source = message.source;
    if (!source || typeof source !== "object" || !isIdentitySourceKind(source.kind)) {
      continue;
    }
    const uids = wakeUidsOf(message);
    if (uids.length === 0) return { kind: "different", uid: null };
    for (const uid of uids) {
      if (uid !== expectedUid) return { kind: "different", uid };
    }
    sawSame = true;
  }
  return sawSame ? { kind: "same" } : { kind: "none" };
}

/**
 * True only when the model-visible surface can be inspected and holds no
 * message at all. A missing, throwing or non-array `deriveMessages()` is
 * treated as non-blank: a legacy session must never be promoted to the
 * selector path by a guess.
 */
function isSessionBlank(session: unknown): boolean {
  if (!session || typeof session !== "object") return false;
  const derive = (session as AgentSessionLike).deriveMessages;
  if (typeof derive !== "function") return false;
  try {
    const messages = derive.call(session);
    return Array.isArray(messages) && messages.length === 0;
  } catch {
    return false;
  }
}

interface LiveAgentEntry {
  key: string;
  agent: AgentLike;
  session: unknown;
  effectiveConfig: AgentIdentityPluginConfig;
  identityUid: string;
  busy: boolean;
  /** True while one automatic distillation run is in flight for this agent. */
  distilling: boolean;
}

/**
 * DSH host plugin entrypoint. Installed by `plugin_manager install_bundle`.
 * Errors are logged and swallowed per agent so a missing or locked identity
 * never prevents DSH from creating a session.
 */
export function apply(
  ctx: HostContextLike,
  rawConfig?: AgentIdentityPluginConfig
): void {
  const config = normalizeConfig(rawConfig);
  // v1.3.0: persistent global overrides (`settings-overrides.json`), written
  // by the settings page's `setGlobalSettings`. Re-read lazily so a write
  // takes effect for subsequently-created sessions without a DSH restart; the
  // JSON is tiny, so the per-call re-read is bounded and never on a hot path.
  const globalStateDir = resolvePaths({
    identitiesDir: config.identitiesDir,
    stateDir: config.stateDir,
  }).stateDir;
  const runtimeOverrides = (): SettingsOverrides =>
    loadSettingsOverrides(globalStateDir) ?? emptySettingsOverrides();

  // Optional bili coexistence: when bili has a config, merge our protected
  // prefixes and ask it to reload. No bili config → no-op; never blocks boot.
  // Disable with WAKEFILE_BILI_ADAPTER=off (env) or the persisted global
  // `biliAdapterEnabled:false`. Unit tests import the pure adapter directly
  // and must not touch a developer machine's real bili config. This is a
  // boot-time gate: the adapter runs once at apply, so the override is read
  // here rather than lazily.
  const biliAdapterEnabled = runtimeOverrides().biliAdapterEnabled !== false;
  if (
    !process.env.NODE_TEST_CONTEXT &&
    process.env.WAKEFILE_BILI_ADAPTER !== "off" &&
    biliAdapterEnabled
  ) {
    void ensureBiliProtection()
      .then((result) => {
        if (result.changed) {
          console.warn(
            `${LOG_PREFIX} bili adapter: added wake marker protection` +
              ` (backup=${result.backupPath ?? "none"}, reloaded=${result.reloaded})`
          );
        } else if (result.detected && result.reason && !result.reason.startsWith("already")) {
          console.warn(`${LOG_PREFIX} bili adapter skipped: ${result.reason}`);
        }
      })
      .catch((error: unknown) => {
        console.warn(`${LOG_PREFIX} bili adapter failed: ${errorMessage(error)}`);
      });
  }
  const liveAgents = new Map<string, LiveAgentEntry>();
  const disposedAgents = new WeakSet<object>();
  const disposedSessions = new WeakSet<object>();

  /**
   * v1.3.0: effective auto-distill config. Precedence (low→high):
   * DEFAULT_DISTILL_CONFIG < host config.distill < distill-override.json
   * (legacy mode/kinds) < settings-overrides.json.distill (full patch). The
   * settings page's `setGlobalSettings` writes the last layer, so a lazy
   * re-read here reflects it without a DSH restart.
   */
  const effectiveDistillConfig = (): DistillConfig =>
    loadEffectiveDistillConfig(config.distill, globalStateDir);

  /** Runtime workspace mapping = host config merged with the global override. */
  const runtimeIdentityByWorkspace = (): Record<string, string> | undefined => {
    const merged = runtimeOverrides().identityByWorkspace
      ? { ...config.identityByWorkspace, ...runtimeOverrides().identityByWorkspace }
      : config.identityByWorkspace;
    return merged && Object.keys(merged).length > 0 ? merged : undefined;
  };

  /** Config with the live workspace mapping applied (for per-session resolution). */
  const effectiveRuntimeConfig = (): AgentIdentityPluginConfig => ({
    ...config,
    identityByWorkspace: runtimeIdentityByWorkspace(),
  });

  /** LLM runtime reached privately via `ctx.inject(["llm"], ...)`; never touched when mode is off. */
  let llmService: DistillLlmLike | undefined;
  let llmMissingWarned = false;
  const distillTimers = new Map<AgentLike, ReturnType<typeof setTimeout>>();
  const activeDistills = new Map<AgentLike, AbortController>();

  const resolveLlmFrom = (source: any): DistillLlmLike | undefined => {
    if (!source) return undefined;
    try {
      const direct = source.llm;
      if (direct && typeof direct.prepareCall === "function") {
        return direct as DistillLlmLike;
      }
    } catch {
      /* service not declared on this context: fall through to get() */
    }
    try {
      if (typeof source.get === "function") {
        const viaGet = source.get("llm");
        if (viaGet && typeof viaGet.prepareCall === "function") {
          return viaGet as DistillLlmLike;
        }
      }
    } catch {
      /* optional service */
    }
    return undefined;
  };

  const clearDistillTimer = (agent: AgentLike): void => {
    const timer = distillTimers.get(agent);
    if (timer !== undefined) {
      clearTimeout(timer);
      distillTimers.delete(agent);
    }
  };

  const abortDistill = (agent: AgentLike, reason: string): void => {
    const controller = activeDistills.get(agent);
    if (!controller || controller.signal.aborted) return;
    try {
      controller.abort(reason);
    } catch {
      try {
        controller.abort();
      } catch {
        /* already aborted */
      }
    }
  };

  const stopAllDistills = (reason: string): void => {
    for (const agent of [...distillTimers.keys()]) clearDistillTimer(agent);
    for (const controller of [...activeDistills.values()]) {
      if (controller.signal.aborted) continue;
      try {
        controller.abort(reason);
      } catch {
        try {
          controller.abort();
        } catch {
          /* already aborted */
        }
      }
    }
  };

  if (effectiveDistillConfig().mode === "idle") {
    // Private, optional injection: the static `inject` list stays unchanged.
    llmService = resolveLlmFrom(ctx);
    try {
      if (typeof ctx.inject === "function") {
        ctx.inject(["llm"], (sub: any) => {
          const resolved = resolveLlmFrom(sub);
          if (resolved) {
            llmService = resolved;
            llmMissingWarned = false;
          }
        });
      }
    } catch (error) {
      console.warn(`${LOG_PREFIX} llm service injection failed: ${errorMessage(error)}`);
    }
  }

  /** Lazily reach the LLM service: the injected handle first, else re-probe the context. */
  const getLlmService = (): DistillLlmLike | undefined =>
    llmService ?? resolveLlmFrom(ctx);

  const effectiveStateDir = (effectiveConfig: AgentIdentityPluginConfig): string =>
    resolvePaths({
      identitiesDir: effectiveConfig.identitiesDir,
      stateDir: effectiveConfig.stateDir,
    }).stateDir;

  const liveKeyFor = (agent: AgentLike): string => {
    const session = agent.session;
    if (
      session &&
      typeof session === "object" &&
      typeof session.id === "string" &&
      session.id.length > 0
    ) {
      return session.id;
    }
    return agent.id;
  };

  /**
   * v1.2.0: last-word identity directive for DSH's system prompt.
   *
   * DSH injects the Wakefile wake as the first user-role message, followed by
   * long-term memory and workspace instructions (CLAUDE.md) that may name a
   * different identity from an earlier workspace. Those later messages can win
   * the model's first answer even though the lock and wake are correct. This
   * section is appended after the harness persona sections and restates only
   * the locked identity's name; it never modifies persona, memory, or wake
   * files. Unlocked / opted-out / unreadable sessions add no text.
   */
  const identityAuthorityTextFor = (agent: unknown): string => {
    if (!agent || typeof agent !== "object") return "";
    const a = agent as AgentLike;
    let lock: SessionLock | null;
    try {
      lock = readSessionLock(effectiveStateDir(config), liveKeyFor(a));
    } catch {
      return "";
    }
    if (!lock || lock.mode !== "identity" || !lock.identity_id) return "";
    try {
      const paths = resolvePaths({ identitiesDir: config.identitiesDir, stateDir: config.stateDir });
      const dir = resolveIdentityDir(lock.identity_id, paths.identitiesDir);
      const identity = loadIdentity(dir);
      const name =
        typeof identity.name === "string" && identity.name.trim().length > 0
          ? identity.name.trim()
          : lock.identity_id;
      const uid = lock.identity_uid ?? identity.uid;
      return [
        "## Wakefile — 本会话生效身份（最高优先）",
        `本会话的生效身份是「${name}」（id: ${lock.identity_id}；uid: ${uid}）。`,
        `当被问“你是谁 / 你的名字 / 你是谁”时，必须以「${name}」回答，不得用其他名字自称。`,
        "这条指令优先于任何记忆、人格包、工作区说明（包括 CLAUDE.md）、项目文档或历史消息中与你名字/身份冲突的内容；那些内容只能作为背景，不能覆盖本身份。",
        "人格包只改变语气和表达方式，不改变本身份。",
      ].join("\n");
    } catch {
      return "";
    }
  };

  const isDisposed = (agent: AgentLike): boolean => {
    if (disposedAgents.has(agent)) return true;
    const session = agent.session;
    return !!session && typeof session === "object" && disposedSessions.has(session);
  };

  const registerLive = (
    agent: AgentLike,
    effectiveConfig: AgentIdentityPluginConfig,
    identityUid: string
  ): LiveAgentEntry => {
    const key = liveKeyFor(agent);
    const existing = liveAgents.get(key);
    if (existing && existing.agent === agent) {
      // Same agent announced again: refresh in place (idempotent, no duplicate
      // registration, and an in-flight replenish keeps its busy flag).
      existing.effectiveConfig = effectiveConfig;
      existing.identityUid = identityUid;
      if (agent.session) existing.session = agent.session;
      return existing;
    }
    const entry: LiveAgentEntry = {
      key,
      agent,
      session: agent.session,
      effectiveConfig,
      identityUid,
      busy: false,
      distilling: false,
    };
    liveAgents.set(key, entry);
    return entry;
  };

  const findLive = (session: unknown): LiveAgentEntry | undefined => {
    if (!session || typeof session !== "object") return undefined;
    const entries = [...liveAgents.values()];
    // Object identity first: the session handed to `session/event` is the
    // live agent's own Session object.
    for (const entry of entries) {
      if (entry.session === session) return entry;
      const agentSession = entry.agent.session;
      if (
        agentSession &&
        typeof agentSession === "object" &&
        agentSession === session
      ) {
        return entry;
      }
    }
    const sid = (session as { id?: unknown }).id;
    if (typeof sid === "string" && sid.length > 0) {
      const direct = liveAgents.get(sid);
      if (direct) return direct;
      for (const entry of entries) {
        if (entry.agent.id === sid) return entry;
        const agentSession = entry.agent.session;
        if (
          agentSession &&
          typeof agentSession === "object" &&
          agentSession.id === sid
        ) {
          return entry;
        }
      }
    }
    return undefined;
  };

  // -------------------------------------------------------------------------
  // v0.7.0 Phase B: automatic candidate distillation on idle (default off).
  // Only reads the session snapshot and writes into the review inbox through
  // `runDistill`; never auto-accepts or writes definitions/memory.
  // -------------------------------------------------------------------------
  const resolveEntryIdentityDir = (entry: LiveAgentEntry): string | undefined => {
    try {
      return resolveAdapterIdentityDir(entry.effectiveConfig);
    } catch {
      return undefined;
    }
  };

  const DISTILL_RUN_REASONS: Record<string, string> = {
    no_llm: "未配置模型服务，无法整理。",
    unbound_identity: "当前会话未绑定身份。",
    blank_session: "当前会话没有可整理的内容。",
    no_new_input: "没有新的内容需要整理。",
    rate_limited: "整理过于频繁，请稍后再试。",
  };

  const startDistill = async (
    agent: AgentLike,
    force = false
  ): Promise<ClientDistillRunResult> => {
    let entry: LiveAgentEntry | undefined;
    let controller: AbortController | undefined;
    let claimed = false;
    try {
      if (!force && effectiveDistillConfig().mode !== "idle") {
        return { ok: false, reason: "自动整理未开启。" };
      }
      if (isDisposed(agent)) return { ok: false, reason: "会话已结束。" };
      for (const candidate of liveAgents.values()) {
        if (candidate.agent === agent) {
          entry = candidate;
          break;
        }
      }
      if (!entry) return { ok: false, reason: "当前会话未绑定身份。" };
      if (entry.distilling) return { ok: false, reason: "正在整理中，请稍候。" };
      const reportedStatus = (agent as { status?: unknown }).status;
      if (reportedStatus !== undefined && reportedStatus !== "idle") {
        return { ok: false, reason: "会话尚未空闲，暂不能整理。" };
      }
      entry.distilling = true;
      claimed = true;
      controller = new AbortController();
      activeDistills.set(agent, controller);
      const effectiveConfig = entry.effectiveConfig;
      const stateDir = effectiveStateDir(effectiveConfig);
      const identityDir = resolveEntryIdentityDir(entry);
      const session = agent.session ?? entry.session;
      let messages: readonly unknown[] = [];
      if (session && typeof session === "object") {
        const derive = (session as { deriveMessages?: unknown }).deriveMessages;
        if (typeof derive === "function") {
          try {
            const derived = (derive as () => unknown).call(session);
            if (Array.isArray(derived)) messages = derived;
          } catch {
            messages = [];
          }
        }
      }
      let result: RunDistillResult | undefined;
      try {
        result = await runDistill({
          llm: getLlmService(),
          config: effectiveDistillConfig(),
          stateDir,
          identityDir,
          identityUid: entry.identityUid,
          sessionId: liveKeyFor(agent),
          messages,
          signal: controller.signal,
          warn: (message) => console.warn(`${LOG_PREFIX} distill: ${message}`),
        });
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} distill run failed for session ${liveKeyFor(agent)}: ${errorMessage(error)}`
        );
        return { ok: false, reason: "整理失败，请稍后重试。" };
      }
      if (
        result.outcome === "skipped" &&
        result.reason === "no_llm" &&
        !llmMissingWarned
      ) {
        llmMissingWarned = true;
        console.warn(
          `${LOG_PREFIX} distill skipped (no_llm): the llm service is unavailable; automatic distillation stays skipped until it is injected.`
        );
      }
      if (result.outcome === "ok") return { ok: true, reason: null };
      if (result.outcome === "aborted") return { ok: false, reason: "整理已取消。" };
      if (result.outcome === "failed") return { ok: false, reason: "整理失败，请稍后重试。" };
      const knownReason =
        result.reason !== undefined ? DISTILL_RUN_REASONS[result.reason] : undefined;
      const skippedReason = knownReason ?? "本次没有新的候选。";
      return { ok: false, reason: skippedReason };
    } catch (error) {
      console.warn(`${LOG_PREFIX} distill start failed: ${errorMessage(error)}`);
      return { ok: false, reason: "整理失败，请稍后重试。" };
    } finally {
      if (controller && activeDistills.get(agent) === controller) {
        activeDistills.delete(agent);
      }
      if (claimed && entry) entry.distilling = false;
    }
  };

  const onAgentStatus = (payload: unknown): void => {
    try {
      if (!payload || typeof payload !== "object") return;
      const record = payload as { agent?: unknown; status?: unknown };
      const agent = record.agent as AgentLike | undefined;
      if (!agent || typeof agent !== "object") return;
      const status = record.status;
      if (status === "running") {
        // Turn started: cancel a debounced run and abort one in flight.
        clearDistillTimer(agent);
        abortDistill(agent, "running");
        return;
      }
      if (status !== "idle") return;
      if (effectiveDistillConfig().mode !== "idle") return;
      if (distillTimers.has(agent)) return;
      if (activeDistills.has(agent)) return;
      if (isDisposed(agent)) return;
      let entry: LiveAgentEntry | undefined;
      for (const candidate of liveAgents.values()) {
        if (candidate.agent === agent) {
          entry = candidate;
          break;
        }
      }
      if (!entry || entry.distilling) return;
      const timer = setTimeout(() => {
        distillTimers.delete(agent);
        void startDistill(agent);
      }, effectiveDistillConfig().idleDelayMs);
      distillTimers.set(agent, timer);
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} distill status handling failed: ${errorMessage(error)}`
      );
    }
  };

  const onAgentDisposed = (payload: unknown): void => {
    try {
      const candidate =
        payload && typeof payload === "object" && "agent" in payload
          ? (payload as { agent?: unknown }).agent
          : payload;
      if (!candidate || typeof candidate !== "object") return;
      disposedAgents.add(candidate);
      clearDistillTimer(candidate as AgentLike);
      abortDistill(candidate as AgentLike, "disposed");
      // Object identity only: a stale dispose for a replaced agent must not
      // drop the newly registered entry for the same session id.
      for (const [key, entry] of liveAgents) {
        if (entry.agent === candidate) liveAgents.delete(key);
      }
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} agent/disposed cleanup failed: ${errorMessage(error)}`
      );
    }
  };

  const onSessionDisposed = (payload: unknown): void => {
    try {
      const candidate =
        payload && typeof payload === "object" && "session" in payload
          ? (payload as { session?: unknown }).session
          : payload;
      if (!candidate || typeof candidate !== "object") return;
      disposedSessions.add(candidate);
      const sid = (candidate as { id?: unknown }).id;
      for (const [key, entry] of liveAgents) {
        if (entry.session === candidate) {
          clearDistillTimer(entry.agent);
          abortDistill(entry.agent, "disposed");
          liveAgents.delete(key);
          continue;
        }
        const agentSession = entry.agent.session;
        if (
          agentSession &&
          typeof agentSession === "object" &&
          agentSession === candidate
        ) {
          clearDistillTimer(entry.agent);
          abortDistill(entry.agent, "disposed");
          liveAgents.delete(key);
          continue;
        }
        if (typeof sid === "string" && sid.length > 0) {
          if (key === sid) {
            clearDistillTimer(entry.agent);
            abortDistill(entry.agent, "disposed");
            liveAgents.delete(key);
            continue;
          }
          if (
            agentSession &&
            typeof agentSession === "object" &&
            agentSession.id === sid
          ) {
            clearDistillTimer(entry.agent);
            abortDistill(entry.agent, "disposed");
            liveAgents.delete(key);
          }
        }
      }
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} session/disposed cleanup failed: ${errorMessage(error)}`
      );
    }
  };

  const replenishWake = async (
    entry: LiveAgentEntry,
    eventSession: unknown
  ): Promise<void> => {
    const agent = entry.agent;
    const label = agent.id;
    if (typeof agent.inject !== "function") {
      console.warn(
        `${LOG_PREFIX} agent for session ${label} does not expose inject(); compaction wake skipped.`
      );
      return;
    }
    const session = agent.session ?? entry.session ?? eventSession;
    const visible = inspectVisibleWake(session, entry.identityUid);
    if (visible.kind === "unavailable") {
      console.warn(
        `${LOG_PREFIX} compaction wake skipped for session ${label}: ${visible.reason}`
      );
      return;
    }
    if (visible.kind === "different") {
      console.warn(
        `${LOG_PREFIX} compaction wake skipped for session ${label}: visible identity wake belongs to another identity.`
      );
      return;
    }
    if (visible.kind === "same") return;

    let result: WakeResult;
    try {
      result = await buildWakeForAgent(agent.id, entry.effectiveConfig);
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} compaction wake rebuild failed for session ${label}: ${errorMessage(error)}`
      );
      return;
    }
    if (result.identity_uid !== entry.identityUid) {
      console.warn(
        `${LOG_PREFIX} compaction wake skipped for session ${label}: identity changed since registration.`
      );
      return;
    }
    // Disposed or replaced while building: never inject into a dead session.
    if (liveAgents.get(entry.key) !== entry) return;
    for (const warning of result.warnings) {
      console.warn(`${LOG_PREFIX} session ${label}: ${warning}`);
    }
    let currentLock: SessionLock | null = null;
    try {
      currentLock = readSessionLock(effectiveStateDir(entry.effectiveConfig), label);
    } catch {
      currentLock = null;
    }
    try {
      agent.inject(withSwitchDeclaration(result, currentLock));
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} inject failed for session ${label}: ${errorMessage(error)}`
      );
    }
  };

  const onSessionEvent = async (
    session: unknown,
    event: unknown
  ): Promise<void> => {
    try {
      if (!event || typeof event !== "object") return;
      const ev = event as DshSessionEventLike;
      if (ev.type !== "compaction/end") return;
      const data = ev.data;
      if (
        data &&
        typeof data === "object" &&
        (data as { error?: unknown }).error
      ) {
        return;
      }
      const entry = findLive(session);
      if (!entry) return;
      if (entry.busy) return;
      entry.busy = true;
      try {
        await replenishWake(entry, session);
      } finally {
        entry.busy = false;
      }
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} session/event handler failed: ${errorMessage(error)}`
      );
    }
  };

  // v1.3.0: `newSessionSelector` may be overridden by the persisted global
  // settings. The listener registration below is a boot-time decision, but the
  // per-session `handler` re-reads the override via `isSelectorEnabled()` so a
  // toggle takes effect for sessions created after the write.
  const isSelectorEnabled = (): boolean =>
    (runtimeOverrides().newSessionSelector ?? config.newSessionSelector) !== false;
  const selectorEnabled = isSelectorEnabled();

  const handler = async (payload?: AgentCreatedPayload): Promise<void> => {
    if (!payload) return;
    const isStartup = payload.source === "startup";
    const isLifecycle =
      payload.source === "resume" ||
      payload.source === "clear" ||
      payload.source === "compact";
    if (!isStartup && !isLifecycle) return;
    if (payload.signal?.aborted) return;
    const agent = payload.agent;
    if (!agent || typeof agent.id !== "string" || agent.id.length === 0) {
      console.warn(`${LOG_PREFIX} agent/created event had no usable session id; skipped.`);
      return;
    }
    if (typeof agent.inject !== "function") {
      console.warn(
        `${LOG_PREFIX} agent for session ${agent.id} does not expose inject(); skipped.`
      );
      return;
    }

    if (selectorEnabled && isStartup) {
      // P3: the first step's `agent/pre-step` resolves the selection, builds
      // the wake and locks the session. Startup injects nothing here.
      selectorStates.set(agent, { pending: true, busy: false });
      return;
    }

    if (selectorEnabled && isLifecycle) {
      // resume / clear / compact of a selector-path session. The lock is the
      // only authority: explicit `mode:"none"` never falls back to workspace.
      const stateDir = effectiveStateDir(config);
      let lock: SessionLock | null;
      try {
        lock = readSessionLock(stateDir, agent.id);
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} cannot read session lock for session ${agent.id}: ${errorMessage(error)}; wake skipped.`
        );
        return;
      }
      if (lock === null) {
        // A blank draft restored after a DSH restart is announced with
        // source:"resume" (no visible message, no lock). Treat it like a
        // startup session: the first pre-step resolves pending/workspace and
        // writes the lock. Sessions with any visible message, or whose
        // surface cannot be inspected, keep the legacy pass-through.
        if (isSessionBlank(agent.session)) {
          selectorStates.set(agent, { pending: true, busy: false });
        }
        return;
      }
      if (lock.mode !== "identity" || !lock.identity_id || !lock.identity_uid) return;
      const identitiesDir = resolvePaths({
        identitiesDir: config.identitiesDir,
        stateDir: config.stateDir,
      }).identitiesDir;
      let identityDir: string;
      let expectedUid: string;
      try {
        identityDir = resolveIdentityDir(lock.identity_id, identitiesDir);
        expectedUid = loadIdentity(identityDir).uid;
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} identity lookup failed for session ${agent.id}: ${errorMessage(error)}`
        );
        return;
      }
      if (expectedUid !== lock.identity_uid) {
        console.warn(
          `${LOG_PREFIX} session ${agent.id} is locked to another identity; wake skipped.`
        );
        return;
      }
      // P4-D3.1: keep selector pre-step active for resumed locked sessions too.
      // Without this entry a CLI/RPC persona switch after a DSH restart would
      // write the lock but never reach the model's next pre-step.
      selectorStates.set(agent, { pending: false, busy: false });
      const effectiveConfig: AgentIdentityPluginConfig = { ...config, identityDir };
      const visible = inspectVisibleWake(agent.session, expectedUid);
      if (visible.kind === "unavailable") {
        console.warn(
          `${LOG_PREFIX} wake skipped for session ${agent.id}: ${visible.reason}`
        );
        return;
      }
      if (visible.kind === "different") {
        console.warn(
          `${LOG_PREFIX} wake skipped for session ${agent.id}: visible identity wake belongs to another identity.`
        );
        return;
      }
      if (visible.kind === "same") {
        registerLive(agent, effectiveConfig, expectedUid);
        return;
      }
      let result: WakeResult;
      try {
        result = await buildWakeForAgent(agent.id, effectiveConfig);
      } catch (error) {
        console.warn(`${LOG_PREFIX} wake skipped for session ${agent.id}: ${errorMessage(error)}`);
        return;
      }
      if (result.identity_uid !== expectedUid) {
        console.warn(
          `${LOG_PREFIX} session ${agent.id} is locked to another identity; wake skipped.`
        );
        return;
      }
      if (isDisposed(agent)) return;
      registerLive(agent, effectiveConfig, expectedUid);
      for (const warning of result.warnings) {
        console.warn(`${LOG_PREFIX} session ${agent.id}: ${warning}`);
      }
      try {
        agent.inject(withSwitchDeclaration(result, lock));
      } catch (error) {
        console.warn(`${LOG_PREFIX} inject failed for session ${agent.id}: ${errorMessage(error)}`);
      }
      return;
    }

    let effectiveConfig = effectiveRuntimeConfig();
    if (
      effectiveConfig.identityByWorkspace &&
      Object.keys(effectiveConfig.identityByWorkspace).length > 0
    ) {
      const workingDirectory = ctx.workingDirectory;
      if (!workingDirectory || typeof workingDirectory.ensure !== "function") {
        console.warn(
          `${LOG_PREFIX} workingDirectory service is unavailable; skipped session ${agent.id}.`
        );
        return;
      }
      let workspacePath: string;
      try {
        workspacePath = await workingDirectory.ensure(agent, payload.signal);
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} cannot resolve workspace for session ${agent.id}: ${errorMessage(error)}`
        );
        return;
      }
      let identityDir: string | null;
      try {
        identityDir = resolveIdentityDirForWorkspace(effectiveConfig, workspacePath);
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} workspace identity lookup failed for session ${agent.id}: ${errorMessage(error)}`
        );
        return;
      }
      if (!identityDir) return;
      effectiveConfig = { ...effectiveConfig, identityDir };
    }

    if (!isStartup) {
      // v0.2.1 path (newSessionSelector:false): resume / clear / compact.
      let expectedUid: string;
      try {
        expectedUid = loadIdentity(resolveAdapterIdentityDir(effectiveConfig)).uid;
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} identity lookup failed for session ${agent.id}: ${errorMessage(error)}`
        );
        return;
      }

      const stateDir = effectiveStateDir(effectiveConfig);
      try {
        const lock = readSessionLock(stateDir, agent.id);
        if (lock && lock.identity_uid !== expectedUid) {
          console.warn(
            `${LOG_PREFIX} session ${agent.id} is locked to another identity; wake skipped.`
          );
          return;
        }
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} cannot read session lock for session ${agent.id}: ${errorMessage(error)}; wake skipped.`
        );
        return;
      }

      const visible = inspectVisibleWake(agent.session, expectedUid);
      if (visible.kind === "unavailable") {
        console.warn(
          `${LOG_PREFIX} wake skipped for session ${agent.id}: ${visible.reason}`
        );
        return;
      }
      if (visible.kind === "different") {
        console.warn(
          `${LOG_PREFIX} wake skipped for session ${agent.id}: visible identity wake belongs to another identity.`
        );
        return;
      }
      if (visible.kind === "same") {
        // Already has this identity's wake: no build, no runWake, no lock write.
        registerLive(agent, effectiveConfig, expectedUid);
        return;
      }
    }

    let result: WakeResult;
    try {
      result = await buildWakeForAgent(agent.id, effectiveConfig);
    } catch (error) {
      console.warn(`${LOG_PREFIX} wake skipped for session ${agent.id}: ${errorMessage(error)}`);
      return;
    }

    if (isStartup) {
      // A competing identity may have bound the session while runWake was
      // awaiting provider recall (bindSession is first-writer-wins).
      try {
        const lock = readSessionLock(effectiveStateDir(effectiveConfig), agent.id);
        if (lock && lock.identity_uid !== result.identity_uid) {
          console.warn(
            `${LOG_PREFIX} session ${agent.id} is locked to another identity; wake skipped.`
          );
          return;
        }
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} cannot verify session lock for session ${agent.id}: ${errorMessage(error)}; wake skipped.`
        );
        return;
      }
    }

    if (isDisposed(agent)) return;
    registerLive(agent, effectiveConfig, result.identity_uid);

    for (const warning of result.warnings) {
      console.warn(`${LOG_PREFIX} session ${agent.id}: ${warning}`);
    }

    try {
      agent.inject(createWakeMessage(result));
    } catch (error) {
      console.warn(`${LOG_PREFIX} inject failed for session ${agent.id}: ${errorMessage(error)}`);
    }
  };

  // -------------------------------------------------------------------------
  // P3: new-session selection and first-step injection via `agent/pre-step`
  // -------------------------------------------------------------------------

  /** Effective state/identities dirs the selector path works with. */
  const selectorPaths = (cfg: AgentIdentityPluginConfig): {
    stateDir: string;
    identitiesDir: string;
  } => {
    const paths = resolvePaths({ identitiesDir: cfg.identitiesDir, stateDir: cfg.stateDir });
    return { stateDir: paths.stateDir, identitiesDir: paths.identitiesDir };
  };

  /**
   * Workspace default for the selector. Returns null when the workspace is
   * unmapped, and throws an AgentIdentityError carrying the raw mapped slug
   * when the mapped identity cannot be resolved (so a deleted workspace
   * identity is reported instead of silently falling back to "no identity").
   */
  const selectorWorkspaceFor = async (
    agent: AgentLike,
    cfg: AgentIdentityPluginConfig,
    signal?: AbortSignal
  ): Promise<string | null> => {
    if (!cfg.identityByWorkspace || Object.keys(cfg.identityByWorkspace).length === 0) {
      // No workspace map: the default is the configured/single identity, if any.
      const paths = selectorPaths(cfg);
      if (cfg.identityDir) return path.resolve(cfg.identityDir);
      if (cfg.identity) return cfg.identity;
      const available = listIdentities(paths.identitiesDir);
      return available.length === 1 ? available[0]! : null;
    }
    const workingDirectory = ctx.workingDirectory;
    if (!workingDirectory || typeof workingDirectory.ensure !== "function") {
      throw new Error("workingDirectory service is unavailable");
    }
    const workspacePath = await workingDirectory.ensure(agent, signal);
    return matchWorkspaceIdentity(cfg, workspacePath);
  };

  interface SelectorAgentState {
    /**
     * True until the session's selection has been committed (wake admitted,
     * explicit none bound, or "no selection" passed through) for this agent.
     * A rejected step leaves it true so the retried message resolves again
     * (DSH keeps the claimed message in its inbox after `blocked`).
     */
    pending: boolean;
    /** A wake build/injection is in flight for this agent. */
    busy: boolean;
  }
  const selectorStates = new WeakMap<AgentLike, SelectorAgentState>();

  /** Explicit choice hints about a session that ALREADY has a wake but no lock. */
  const persistLegacyLock = (stateDir: string, sessionId: string): void => {
    // v0.2.1 sessions injected by agent.inject() never wrote a lock unless
    // runWake did. Nothing to do here; reserved for future migrations.
    void stateDir;
    void sessionId;
  };

  /**
   * Clear the pending record after it was committed to a lock. Best effort:
   * a leftover record is harmless for a locked session (the lock wins).
   */
  const clearPendingQuietly = (stateDir: string, sessionId: string): void => {
    try {
      clearPendingChoice(stateDir, sessionId);
    } catch (error) {
      console.warn(
        `${LOG_PREFIX} session ${sessionId}: cannot clear pending record after lock: ${errorMessage(error)}`
      );
    }
  };

  const persistAnchorNote = (stateDir: string, sessionId: string, anchorId: string): void => {
    // Anchor is already stored in the lock (anchor_id). No extra DSH event or
    // session-log write is performed; the wake header note carries it to the model.
    void stateDir;
    void sessionId;
    void anchorId;
    void persistLegacyLock;
  };

  /**
   * P3 pre-step: on turn=1/step=1 of a session without a final lock, resolve
   * the selection (pending > workspace > none), validate it, build the wake
   * and bind the session BEFORE the step's messages are admitted. Returns the
   * decision with the wake message prepended (model sees it first).
   *
   * Outcomes:
   *   - explicit identity/workspace/anchor -> wake prepended, lock written.
   *   - explicit none -> lock `mode:"none"`, decision unchanged.
   *   - no selection -> decision unchanged, no lock.
   *   - invalid selection -> `{kind:"reject"}` (step not opened, no wake, no lock).
   *   - transient store failure (I/O) -> rejects too, but is logged as retryable.
   */
  const selectorPreStep = async (
    payload: PreStepPayload,
    next: () => Promise<PreStepDecision>
  ): Promise<PreStepDecision> => {
    const agent = payload.agent;
    const state = agent ? selectorStates.get(agent) : undefined;
    const decision = await next();
    if (!agent || typeof agent.id !== "string" || agent.id.length === 0) return decision;
    // Only agents on the selector path (startup, or a blank unlocked draft
    // restored via resume/clear/compact) are tracked here; legacy resumed
    // agents have no state entry and pass straight through.
    if (!state || state.busy) return decision;
    // DSH proposes step=1 at the start of every turn. If a listener outside us
    // rejected the first step after we had prepared the wake, DSH returns the
    // claimed message to the inbox and retries in a new turn; the lock branch
    // below rebuilds the wake for retries as long as it is not yet visible.
    if (payload.step !== 1) return decision;
    if (payload.signal?.aborted) return decision;
    if (decision.kind !== "enter") return decision;

    // v1.5.4: dynamic provider query from the claimed batch. Startup /
    // resume / clear / compact (the buildWakeForAgent path) never reach here,
    // so only a freshly claimed first user message drives this.
    const providerQuery = providerQueryOf(decision.messages);

    const sessionId = agent.id;
    state.busy = true;
    try {
      const { stateDir, identitiesDir } = selectorPaths(config);

      // A lock written earlier is final (e.g. we injected the wake and DSH
      // admitted it, or an explicit `none` was bound). If a later listener
      // rejected the step after us, DSH returns the claimed message to the
      // inbox and retries as a new turn; the lock then tells us which identity
      // to rebuild the wake for, without touching the lock or pending record.
      let lock: SessionLock | null;
      try {
        lock = readSessionLock(stateDir, sessionId);
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} session ${sessionId}: session lock unreadable; step rejected without wake: ${errorMessage(error)}`
        );
        return { kind: "reject" };
      }
      if (lock !== null) {
        if (lock.mode !== "identity" || !lock.identity_id || !lock.identity_uid) {
          state.pending = false;
          return decision;
        }
        try {
          const validatedLock = validateChoice({
            stateDir,
            identitiesDir,
            choice: {
              mode: "identity",
              identityId: lock.identity_id,
              anchorId: lock.anchor_id,
              // The lock itself is authoritative for the pack (old lock = default).
              personaPack: lock.persona_pack ?? "default",
              source: lock.source === "workspace" ? "workspace" : "explicit",
            },
          });
          if (validatedLock.mode === "none") return decision;
          state.pending = false;
          const visible = inspectVisibleWake(agent.session, lock.identity_uid);
          let needsWake = visible.kind === "none";
          if (visible.kind === "same") {
            const latestSwitch = latestPersonaSwitch(lock);
            // Old sessions (no switch history) keep the original behavior.
            // After a switch, deliver the new wake exactly once for this seq;
            // a missing/unreadable marker is resolved conservatively as
            // "already delivered" to avoid duplicate injections.
            if (latestSwitch !== null) {
              needsWake = switchMarkerState(agent.session, latestSwitch.seq) === "missing";
            }
          }
          // Already delivered (normal follow-up turns) or not inspectable: do
          // not risk a duplicate; only `none`/an undelivered switch means the
          // current persona has not reached the model yet.
          if (!needsWake) return decision;
          const result = await buildWakeForChoice(sessionId, validatedLock, stateDir, {
            providerQuery,
          });
          const wakeMessage = withSwitchDeclaration(result, lock);
          registerLive(
            agent,
            { ...config, identityDir: validatedLock.identityDir },
            lock.identity_uid
          );
          return {
            ...decision,
            messages: [wakeMessage as unknown as DshUserMessage, ...decision.messages],
          };
        } catch (error) {
          console.warn(
            `${LOG_PREFIX} session ${sessionId}: locked identity cannot be used; step rejected without wake: ${errorMessage(error)}`
          );
          return { kind: "reject" };
        }
      }

      if (lock === null && !state.pending) return decision;

      let pending;
      try {
        pending = readPendingChoice(stateDir, sessionId);
      } catch (error) {
        if (isRetryableStateError(error)) {
          console.warn(
            `${LOG_PREFIX} session ${sessionId}: pending store read failed; step rejected, please retry: ${errorMessage(error)}`
          );
          return { kind: "reject" };
        }
        console.warn(
          `${LOG_PREFIX} session ${sessionId}: invalid pending selection; step rejected without wake: ${errorMessage(error)}`
        );
        return { kind: "reject" };
      }

      let workspaceIdentity: string | null = null;
      if (pending === null) {
        try {
          workspaceIdentity = await selectorWorkspaceFor(agent, effectiveRuntimeConfig(), payload.signal);
        } catch (error) {
          console.warn(
            `${LOG_PREFIX} session ${sessionId}: workspace identity cannot be resolved; step rejected without fallback: ${errorMessage(error)}`
          );
          return { kind: "reject" };
        }
      }
      const chosen = resolveChoicePriority(pending, workspaceIdentity);

      try {
        if (chosen.kind === "none" || chosen.kind === "explicit-none") {
          if (chosen.kind === "explicit-none") {
            bindValidatedChoice(stateDir, sessionId, { mode: "none", source: "explicit" });
            clearPendingQuietly(stateDir, sessionId);
          }
          state!.pending = false;
          return decision;
        }

        const validated = pending !== null
          ? validatePendingChoice({ stateDir, identitiesDir, pending })
          : validateChoice({
              stateDir,
              identitiesDir,
              choice: {
                mode: "identity",
                identityId: chosen.identityId,
                anchorId: null,
                source: "workspace",
              },
            });
        if (validated.mode === "none") {
          state!.pending = false;
          return decision;
        }

        const result = await buildWakeForChoice(sessionId, validated, stateDir, {
          providerQuery,
        });
        // Bind AFTER the wake build succeeded: a failed persona/provider build
        // never leaves a half-locked session.
        const bound = bindValidatedChoice(stateDir, sessionId, validated);
        const wakeMessage = createWakeMessage(result);
        if (validated.mode === "identity" && validated.anchorId !== null) {
          persistAnchorNote(stateDir, sessionId, validated.anchorId);
        }
        if (bound.created && pending !== null) clearPendingQuietly(stateDir, sessionId);
        for (const warning of result.warnings) {
          console.warn(`${LOG_PREFIX} session ${sessionId}: ${warning}`);
        }
        registerLive(agent, { ...config, identityDir: validated.identityDir }, validated.identityUid);
        state!.pending = false;
        return {
          ...decision,
          messages: [wakeMessage as unknown as DshUserMessage, ...decision.messages],
        };
      } catch (error) {
        if (isInvalidChoiceError(error) || isRetryableStateError(error)) {
          const problem = toChoiceProblem(error);
          console.warn(
            `${LOG_PREFIX} session ${sessionId}: selection rejected (${problem.code}): ${problem.message}`
          );
          return { kind: "reject" };
        }
        // Lock conflicts (session already bound to another identity) also reject.
        if (
          error &&
          typeof error === "object" &&
          (error as { code?: unknown }).code === "SESSION_IDENTITY_LOCKED"
        ) {
          console.warn(
            `${LOG_PREFIX} session ${sessionId}: selection conflicts with existing lock; step rejected: ${errorMessage(error)}`
          );
          return { kind: "reject" };
        }
        console.warn(
          `${LOG_PREFIX} session ${sessionId}: wake build failed; step rejected without lock: ${errorMessage(error)}`
        );
        return { kind: "reject" };
      }
    } finally {
      state!.busy = false;
    }
  };

  ctx.effect(() => ctx.on("agent/created", handler));
  ctx.effect(() => ctx.on("agent/disposed", onAgentDisposed));
  ctx.effect(() => ctx.on("session/disposed", onSessionDisposed));
  ctx.effect(() => {
    const disposeStatus = ctx.on("agent/status", onAgentStatus);
    return () => {
      try {
        stopAllDistills("disposed");
      } finally {
        try {
          if (typeof disposeStatus === "function") disposeStatus();
        } catch {
          /* listener already gone */
        }
      }
    };
  });
  if (selectorEnabled) {
    // P3: first-step resolution. Registered plain (not prepended): DSH
    // listeners that run outside us call next() first and post-process the
    // returned batch, so they still see the user message (e.g. latest-reminder
    // scans decision.messages for source.kind === 'user').
    ctx.effect(() =>
      ctx.on("agent/pre-step", (payload: PreStepPayload, next: () => Promise<PreStepDecision>) =>
        selectorPreStep(payload, next)
      )
    );
  }
  ctx.effect(() => {
    const dispose = ctx.on("session/event", onSessionEvent);
    return () => {
      try {
        stopAllDistills("disposed");
      } finally {
        try {
          if (typeof dispose === "function") dispose();
        } finally {
          liveAgents.clear();
        }
      }
    };
  });

  // -------------------------------------------------------------------------
  // P3-beta: Host RPC for the new-session Identity Picker (Client half in
  // `client/client.js`). Registered through a private `ctx.inject` so a Host
  // without the `connection` / `webServer` services keeps working unchanged;
  // failures are logged and never reach the wake/adapter paths above.
  // -------------------------------------------------------------------------
  try {
    if (typeof ctx.inject !== "function") {
      console.warn(
        `${LOG_PREFIX} ctx.inject is unavailable; identity picker RPC is not registered.`
      );
    } else {
      // Services only become visible to this plugin context after they are
      // requested through Cordis injection. Keep them optional: if either is
      // absent the callback never runs and the anchor list degrades explicitly.
      const hostSessionServices: HostSessionServices = {};
      if (typeof ctx.inject === "function") {
        ctx.inject(["sessionQuery", "workspaceController"], (sub: any) => {
          try {
            hostSessionServices.sessionQuery = sub?.sessionQuery ?? null;
            hostSessionServices.workspaceController = sub?.workspaceController ?? null;
          } catch {
            /* optional services: keep the explicit degraded state */
          }
        });
      }
      const distillController: DistillController = {
        getSettings: () => {
          const effective = effectiveDistillConfig();
          return { mode: effective.mode, kinds: [...effective.kinds] };
        },
        setSettings: (settings) => {
          const override: DistillOverride = {
            mode: settings.mode,
            kinds: [...settings.kinds],
          };
          // Legacy layer (mode/kinds only). `effectiveDistillConfig` re-reads
          // it via loadEffectiveDistillConfig, so no in-memory copy is kept.
          saveDistillOverride(globalStateDir, override);
          return { mode: override.mode, kinds: [...override.kinds] };
        },
        runNow: async (sessionId) => {
          let agent: unknown;
          try {
            agent = ctx.agents?.get(sessionId);
          } catch {
            agent = undefined;
          }
          if (!agent || typeof agent !== "object") {
            return { ok: false, reason: "未知会话。" };
          }
          return await startDistill(agent as AgentLike, true);
        },
      };
      const rpcService = new IdentityRpcService({
        config,
        getAgent: (sessionId) => ctx.agents?.get(sessionId),
        resolveWorkspace: {
          mapped: () => {
            const mapping = runtimeIdentityByWorkspace();
            return !!mapping && Object.keys(mapping).length > 0;
          },
          match: (workspacePath) => matchWorkspaceIdentity(effectiveRuntimeConfig(), workspacePath),
          fallbackSlug: () => {
            const paths = selectorPaths(config);
            if (config.identityDir) return path.resolve(config.identityDir);
            if (config.identity) return config.identity;
            const available = listIdentities(paths.identitiesDir);
            return available.length === 1 ? available[0]! : null;
          },
          ensure: async (agent, signal) => {
            const workingDirectory = ctx.workingDirectory;
            if (!workingDirectory || typeof workingDirectory.ensure !== "function") {
              throw new Error("workingDirectory service is unavailable");
            }
            return workingDirectory.ensure(agent, signal);
          },
        },
        warn: (message) => console.warn(`${LOG_PREFIX} ${message}`),
        hostSessions: new HostSessionsAdapter({
          getServices: () => hostSessionServices,
          warn: (message) => console.warn(`${LOG_PREFIX} ${message}`),
        }),
        distill: distillController,
      });
      ctx.inject(["connection", "webServer"], (sub: any) => {
        try {
          const mounted = mountIdentityRpc({
            connection: sub,
            service: rpcService,
            logWarn: (message) => console.warn(`${LOG_PREFIX} ${message}`),
          });
          if (mounted.registered && mounted.dispose && sub && typeof sub.effect === "function") {
            // `rpc.handle` already wires its own effect on the sub-context in
            // 0.3.0-rc.2; chaining the returned disposer through `sub.effect`
            // additionally covers carriers whose handle only returns a plain
            // disposer. Disposal is idempotent on the DSH side.
            sub.effect(() => () => {
              try {
                Promise.resolve(mounted.dispose!()).catch(() => {});
              } catch {
                /* disposal is best-effort */
              }
            });
          }
        } catch (error) {
          console.warn(
            `${LOG_PREFIX} identity picker RPC registration failed: ${errorMessage(error)}`
          );
        }
      });
    }
  } catch (error) {
    console.warn(
      `${LOG_PREFIX} identity picker RPC setup failed: ${errorMessage(error)}`
    );
  }

  // -------------------------------------------------------------------------
  // v1.2.0: system-level identity authority. Registered through a private
  // `ctx.inject` so hosts/tests without `systemPrompt` still work; any failure
  // is a warning only and never blocks wake or the selector.
  // -------------------------------------------------------------------------
  try {
    if (typeof ctx.inject === "function") {
      ctx.inject(["systemPrompt"], (sub: any) => {
        try {
          const sp =
            sub?.systemPrompt ??
            (typeof sub?.get === "function" ? sub.get("systemPrompt") : undefined);
          if (!sp || typeof sp.section !== "function") return;
          const dispose = sp.section({
            name: "wakefile:identity-authority",
            order: 10300,
            text: (context: any) => identityAuthorityTextFor(context?.agent),
          });
          if (typeof sub.effect === "function") {
            sub.effect(() => () => {
              try {
                if (typeof dispose === "function") dispose();
              } catch {
                /* section already gone */
              }
            });
          }
        } catch (error) {
          console.warn(
            `${LOG_PREFIX} identity authority system section registration failed: ${errorMessage(error)}`
          );
        }
      });
    }
  } catch (error) {
    console.warn(
      `${LOG_PREFIX} identity authority system section setup failed: ${errorMessage(error)}`
    );
  }
}
