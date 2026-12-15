import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolvePaths } from "../config.js";
import {
  listIdentities,
  loadIdentity,
  resolveIdentityDir,
} from "../identity.js";
import { loadWakeConfig, runWake } from "../wake.js";
import { readSessionLock } from "../session.js";
import { recallForWake } from "../provider/index.js";
import type { WakeResult } from "../types.js";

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

export const name = "agent-identity";
export const inject = ["workingDirectory"];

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
}

export interface HostContextLike {
  effect(callback: () => (() => void) | void): (() => void) | void;
  on(event: string, listener: (...args: any[]) => unknown): () => void;
  workingDirectory?: {
    ensure(agent: unknown, signal?: AbortSignal): Promise<string>;
  };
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

export interface DshWakeMessage {
  id: string;
  role: "user";
  content: [{ type: "text"; text: string }];
  source: { kind: "agent-identity"; form: "instructions" };
}

const LOG_PREFIX = "[agent-identity]";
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
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeConfig(raw: unknown): AgentIdentityPluginConfig {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("agent-identity config must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  const out: AgentIdentityPluginConfig = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(`agent-identity config has unknown field: ${key}`);
    }
    if (value === undefined) continue;
    if (key === "identityByWorkspace") {
      if (value === null || typeof value !== "object" || Array.isArray(value)) {
        throw new Error("agent-identity config.identityByWorkspace must be an object.");
      }
      const map: Record<string, string> = {};
      for (const [workspacePath, identity] of Object.entries(
        value as Record<string, unknown>
      )) {
        if (workspacePath.trim() === "") {
          throw new Error(
            "agent-identity config.identityByWorkspace keys must be non-empty paths."
          );
        }
        if (typeof identity !== "string" || identity.trim() === "") {
          throw new Error(
            `agent-identity config.identityByWorkspace[${JSON.stringify(workspacePath)}] must be a non-empty identity slug.`
          );
        }
        map[workspacePath.trim()] = identity.trim();
      }
      out.identityByWorkspace = map;
      continue;
    }
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`agent-identity config.${key} must be a non-empty string.`);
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
export function resolveIdentityDirForWorkspace(
  config: AgentIdentityPluginConfig,
  workspacePath: string,
  env: Record<string, string | undefined> = process.env
): string | null {
  const mapping = config.identityByWorkspace;
  if (!mapping || Object.keys(mapping).length === 0) {
    return resolveAdapterIdentityDir(config, env);
  }
  if (typeof workspacePath !== "string" || workspacePath.trim() === "") {
    return null;
  }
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
  if (!matched) return null;
  const paths = resolvePaths({
    env,
    identitiesDir: config.identitiesDir,
    stateDir: config.stateDir,
  });
  return resolveIdentityDir(matched.identity, paths.identitiesDir);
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
      `No identity found under ${paths.identitiesDir}. Create one with "agent-id init <id>" or set config.identityDir.`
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
  return runWake({
    identityDir,
    cfg,
    wakeConfig,
    stateDir: paths.stateDir,
    sessionId,
    recallFn: recallForWake,
    headerNote: IDENTITY_PRECEDENCE_NOTE,
  });
}

/** Build the message passed to agent.inject. The source kind is plugin-owned. */
export function createWakeMessage(result: WakeResult): DshWakeMessage {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text: result.text }],
    source: { kind: "agent-identity", form: "instructions" },
  };
}

type VisibleWakeState =
  | { kind: "same" }
  | { kind: "none" }
  | { kind: "different"; uid: string | null }
  | { kind: "unavailable"; reason: string };

const WAKE_UID_PATTERN = /<!--\s*agent-identity:\s*(\S+?)\s*-->/g;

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

function wakeUidsOf(message: DshVisibleMessage): string[] {
  const text = wakeTextOf(message);
  const uids: string[] = [];
  for (const match of text.matchAll(WAKE_UID_PATTERN)) {
    if (match[1]) uids.push(match[1]);
  }
  return uids;
}

/**
 * Inspect the model-visible surface for agent-identity wakes. A missing or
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
    if (!source || typeof source !== "object" || source.kind !== "agent-identity") {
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

interface LiveAgentEntry {
  key: string;
  agent: AgentLike;
  session: unknown;
  effectiveConfig: AgentIdentityPluginConfig;
  identityUid: string;
  busy: boolean;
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
  const liveAgents = new Map<string, LiveAgentEntry>();
  const disposedAgents = new WeakSet<object>();
  const disposedSessions = new WeakSet<object>();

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

  const onAgentDisposed = (payload: unknown): void => {
    try {
      const candidate =
        payload && typeof payload === "object" && "agent" in payload
          ? (payload as { agent?: unknown }).agent
          : payload;
      if (!candidate || typeof candidate !== "object") return;
      disposedAgents.add(candidate);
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
          liveAgents.delete(key);
          continue;
        }
        const agentSession = entry.agent.session;
        if (
          agentSession &&
          typeof agentSession === "object" &&
          agentSession === candidate
        ) {
          liveAgents.delete(key);
          continue;
        }
        if (typeof sid === "string" && sid.length > 0) {
          if (key === sid) {
            liveAgents.delete(key);
            continue;
          }
          if (
            agentSession &&
            typeof agentSession === "object" &&
            agentSession.id === sid
          ) {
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
        `${LOG_PREFIX} compaction wake skipped for session ${label}: visible agent-identity wake belongs to another identity.`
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
    try {
      agent.inject(createWakeMessage(result));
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

    let effectiveConfig = config;
    if (config.identityByWorkspace && Object.keys(config.identityByWorkspace).length > 0) {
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
        identityDir = resolveIdentityDirForWorkspace(config, workspacePath);
      } catch (error) {
        console.warn(
          `${LOG_PREFIX} workspace identity lookup failed for session ${agent.id}: ${errorMessage(error)}`
        );
        return;
      }
      if (!identityDir) return;
      effectiveConfig = { ...config, identityDir };
    }

    if (!isStartup) {
      // resume / clear / compact: the agent may be re-created over an existing
      // history. Never inject blindly; inspect the model-visible surface first.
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
          `${LOG_PREFIX} wake skipped for session ${agent.id}: visible agent-identity wake belongs to another identity.`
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

  ctx.effect(() => ctx.on("agent/created", handler));
  ctx.effect(() => ctx.on("agent/disposed", onAgentDisposed));
  ctx.effect(() => ctx.on("session/disposed", onSessionDisposed));
  ctx.effect(() => {
    const dispose = ctx.on("session/event", onSessionEvent);
    return () => {
      try {
        if (typeof dispose === "function") dispose();
      } finally {
        liveAgents.clear();
      }
    };
  });
}
