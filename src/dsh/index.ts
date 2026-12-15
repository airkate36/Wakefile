import { randomUUID } from "node:crypto";
import path from "node:path";
import { resolvePaths } from "../config.js";
import {
  listIdentities,
  loadIdentity,
  resolveIdentityDir,
} from "../identity.js";
import { loadWakeConfig, runWake } from "../wake.js";
import { recallForWake } from "../provider/index.js";
import type { WakeResult } from "../types.js";

/**
 * DSH host adapter (v0.1.1).
 *
 * The bundle listens for newly created DSH agents and injects the identity
 * wake document for `startup` sessions. It deliberately does not inject on
 * `resume`, `clear` or `compact`; those lifecycle events need their own design
 * (v0.3). Identity resolution, wake budgeting and session locking stay in the
 * core package so the CLI and the adapter always produce the same document.
 */

export const name = "agent-identity";

export interface AgentIdentityPluginConfig {
  /** Identity slug or path. Omit to auto-select the only identity in the store. */
  identity?: string;
  /** Absolute (or cwd-relative) path to one identity directory. */
  identityDir?: string;
  /** Override the identities directory used for slug resolution/auto-selection. */
  identitiesDir?: string;
  /** Override the session-lock state directory. */
  stateDir?: string;
}

export interface HostContextLike {
  effect(callback: () => (() => void) | void): (() => void) | void;
  on(event: string, listener: (...args: any[]) => unknown): () => void;
}

export interface AgentLike {
  id: string;
  inject(message: DshWakeMessage): void;
}

export interface AgentCreatedPayload {
  agent?: AgentLike;
  source?: string;
  signal?: AbortSignal;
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
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`agent-identity config.${key} must be a non-empty string.`);
    }
    out[key as keyof AgentIdentityPluginConfig] = value.trim();
  }
  return out;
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
  const handler = async (payload?: AgentCreatedPayload): Promise<void> => {
    if (!payload || payload.source !== "startup") return;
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

    let result: WakeResult;
    try {
      result = await buildWakeForAgent(agent.id, config);
    } catch (error) {
      console.warn(`${LOG_PREFIX} wake skipped for session ${agent.id}: ${errorMessage(error)}`);
      return;
    }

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
}
