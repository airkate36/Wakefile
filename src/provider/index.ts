import { isAbsolute } from "node:path";
import { AgentIdentityError } from "../errors.js";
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
  timeoutMs?: number;
}

export interface ProviderWakeOutput {
  text: string;
  items: MemoryItem[];
  sources: string[];
  warnings: string[];
  providerName?: string;
}

export type { MemoryItem, MemoryProvider, ProviderInfo, RecallRequest } from "../types.js";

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
    const items = await provider.recall({
      namespace: { identity_uid: input.uid, scope: "private" },
      query: input.query,
      limit,
      session_id: input.sessionId,
      signal: controller.signal
    });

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
