import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { AgentIdentityError, isAgentIdentityError } from "../errors.js";
import type { MemoryItem } from "../types.js";
import {
  DEFAULT_RECALL_LIMIT,
  DEFAULT_TIMEOUT_MS,
  buildProvider,
  loadProvidersFile,
  selectProviderName
} from "./registry.js";

export interface ProviderWakeInput {
  identityDir: string;
  uid: string;
  query: string;
  limit?: number;
  sessionId?: string;
  /** P3-gamma: ids of the anchor chain to filter recall by. */
  anchorScope?: string[];
  timeoutMs?: number;
}

export interface ProviderWakeOutput {
  text: string;
  items: MemoryItem[];
  sources: string[];
  warnings: string[];
  providerName?: string;
  /** P3-gamma: explicitly false when the active provider cannot filter by anchor. */
  anchorSupported?: boolean;
}

export interface ProviderRememberInput {
  identityDir: string;
  uid: string;
  text: string;
  /** P3-gamma: write meta.session_id for this conversation (optional). */
  sessionId?: string;
  /**
   * Optional caller-supplied idempotency key. Providers that dedupe by key
   * (the local provider) return the existing record instead of writing a
   * second one, so a retry after a crash cannot double-write. Omitting it
   * keeps today's behaviour: a fresh random key per call.
   */
  idempotencyKey?: string;
  timeoutMs?: number;
  /** v1.5.4: optional keywords to write with the memory item. */
  keywords?: string[];
  /** v1.5.4: optional importance score to write with the memory item. */
  importance?: number;
}

export interface ProviderRememberOutput {
  providerName: string;
  id?: string;
  warnings?: string[];
}

export type { MemoryItem, MemoryProvider, ProviderInfo, RecallRequest } from "../types.js";

export const ANCHOR_UNSUPPORTED_WARNING =
  "provider 不支持锚点过滤，接续记忆段已省略";
export const ANCHOR_EMPTY_WARNING =
  "锚点过滤未命中可归属该对话的记忆，接续记忆段已省略";

/**
 * Reads providers.json from identityDir, selects the active provider and runs
 * recall with the seed query.
 *
 * - No provider config (missing file / empty `providers`) → empty result plus a
 *   "未配置 provider" warning. This is NOT an error.
 * - Provider failures (untrusted, unsupported isolation, bad env, timeout,
 *   MCP error) are re-thrown as `AgentIdentityError` so the wake layer can
 *   apply its `on_error` / `--strict` policy.
 * - `text` carries only the provider's memory text (no `## Memory` heading —
 *   the caller wraps it). `sources` never contains absolute paths.
 */
export async function recallForWake(
  input: ProviderWakeInput
): Promise<ProviderWakeOutput> {
  const config = loadProvidersFile(input.identityDir);
  if (config === null || Object.keys(config.providers).length === 0) {
    return {
      text: "",
      items: [],
      sources: [],
      warnings: ["未配置 provider"]
    };
  }

  const name = selectProviderName(config);
  if (name === null) {
    return {
      text: "",
      items: [],
      sources: [],
      warnings: ["未配置 provider"]
    };
  }

  const provider = buildProvider(input.identityDir, name, config);
  const limit = input.limit ?? DEFAULT_RECALL_LIMIT;
  const timeoutMs =
    input.timeoutMs ??
    config.providers[name]?.timeout_ms ??
    DEFAULT_TIMEOUT_MS;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new AgentIdentityError(
        "PROVIDER_TIMEOUT",
        `provider "${name}" timed out after ${timeoutMs}ms`
      )
    );
  }, timeoutMs);

  try {
    const request: import("../types.js").RecallRequest = {
      namespace: { identity_uid: input.uid, scope: "private" },
      query: input.query,
      limit,
      session_id: input.sessionId,
      signal: controller.signal
    };
    if (input.anchorScope !== undefined) {
      request.anchor_scope = [...input.anchorScope];
    }
    let items: MemoryItem[];
    try {
      items = await provider.recall(request);
    } catch (error) {
      if (
        input.anchorScope !== undefined &&
        isAgentIdentityError(error) &&
        error.code === "ANCHOR_UNSUPPORTED"
      ) {
        return {
          text: "",
          items: [],
          sources: [],
          warnings: [ANCHOR_UNSUPPORTED_WARNING],
          providerName: name,
          anchorSupported: false
        };
      }
      throw error;
    }

    const text = items.map((item) => item.text).join("\n");
    const sources = collectSources(items);

    return {
      text,
      items,
      sources,
      warnings: [],
      providerName: name
    };
  } finally {
    clearTimeout(timer);
  }
}

function collectSources(items: MemoryItem[]): string[] {
  const seen = new Set<string>();
  for (const item of items) {
    const source = item.source;
    if (typeof source !== "string" || source.length === 0) {
      continue;
    }
    // Never expose absolute paths to the caller.
    if (isAbsolute(source)) {
      continue;
    }
    seen.add(source);
  }
  return [...seen];
}

/**
 * Writes one memory to the single active provider (same selection as recall:
 * `default`, or the only configured provider). Never fans out to other
 * providers. A missing provider or one without `remember` is a hard error —
 * callers must not pretend the write succeeded.
 */
export async function rememberWithProvider(
  input: ProviderRememberInput
): Promise<ProviderRememberOutput> {
  if (typeof input.text !== "string" || input.text.trim().length === 0) {
    throw new AgentIdentityError("INVALID_ARGS", "Memory text must not be empty.");
  }
  const config = loadProvidersFile(input.identityDir);
  if (config === null || Object.keys(config.providers).length === 0) {
    throw new AgentIdentityError("PROVIDER_ERROR", "未配置 provider: cannot remember");
  }
  const name = selectProviderName(config);
  if (name === null) {
    throw new AgentIdentityError("PROVIDER_ERROR", "未配置 provider: cannot remember");
  }
  const provider = buildProvider(input.identityDir, name, config);
  const info = await provider.info();
  if (typeof provider.remember !== "function" || !info.capabilities.includes("remember")) {
    throw new AgentIdentityError(
      "PROVIDER_ERROR",
      `provider "${name}" does not support remember (capabilities: ${info.capabilities.join(", ") || "none"})`
    );
  }

  const timeoutMs =
    input.timeoutMs ??
    config.providers[name]?.timeout_ms ??
    DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new AgentIdentityError(
        "PROVIDER_TIMEOUT",
        `provider "${name}" timed out after ${timeoutMs}ms`
      )
    );
  }, timeoutMs);

  try {
    const item: import("../types.js").MemoryItemInput = { text: input.text };
    if (input.sessionId !== undefined) {
      item.meta = { session_id: input.sessionId };
    }
    if (input.keywords !== undefined) {
      item.keywords = input.keywords;
    }
    if (input.importance !== undefined) {
      item.importance = input.importance;
    }
    const result = await provider.remember(
      { identity_uid: input.uid, scope: "private" },
      item,
      { idempotencyKey: input.idempotencyKey ?? randomUUID(), signal: controller.signal }
    );
    const out: ProviderRememberOutput = { providerName: name };
    if (result && typeof result.id === "string") {
      out.id = result.id;
    }
    if (result && Array.isArray(result.warnings) && result.warnings.length > 0) {
      out.warnings = [...result.warnings];
    }
    return out;
  } finally {
    clearTimeout(timer);
  }
}
