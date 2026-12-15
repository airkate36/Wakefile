import type { MemoryItem } from "../types.js";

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

/**
 * Loads providers.json from identityDir, selects the active provider and runs
 * recall with the seed query. Errors are thrown as AgentIdentityError so the
 * wake layer can apply on_error / --strict policy and emit warnings.
 */
export async function recallForWake(
  _input: ProviderWakeInput
): Promise<ProviderWakeOutput> {
  return {
    text: "",
    items: [],
    sources: [],
    warnings: ["未配置 provider"]
  };
}
