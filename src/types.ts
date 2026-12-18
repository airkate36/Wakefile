export type Isolation =
  | "per-identity-dir"
  | "per-process-env"
  | "namespace-arg"
  | "none";

export type WakeInclude = "persona" | "definition" | "soul" | "handoff" | "provider";
export type WakeOnError = "degrade" | "error";

export interface IdentityConfig {
  schema: 1;
  uid: string;
  id: string;
  name: string;
  description?: string;
  persona?: string[];
  /** Stable "who am I" statement. Stored inline in identity.json; blank = absent. */
  definition?: string;
  handoff?: string;
  wake?: string;
  providers?: string;
  /** P3-gamma: anchor-scoped memory. Defaults to "chain"; "off" disables it. */
  anchor_memory?: "chain" | "off";
  created_at?: string;
}

export interface WakeEventConfig {
  include?: WakeInclude[];
  max_chars?: number;
}

export interface WakeConfig {
  schema: 1;
  defaults?: {
    max_chars?: number;
    on_error?: WakeOnError;
  };
  events?: Record<string, WakeEventConfig>;
}

export interface ProviderToolBinding {
  tool: string;
  args?: Record<string, string>;
}

export interface ProviderConfig {
  type: "local" | "mcp";
  data_dir?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  isolation?: Isolation;
  trusted?: boolean;
  /** sha256 of the provider config (minus trust fields) the user confirmed. */
  trusted_fingerprint?: string;
  timeout_ms?: number;
  tools?: {
    recall?: ProviderToolBinding;
    remember?: ProviderToolBinding;
  };
}

export interface ProvidersConfig {
  schema: 1;
  default?: string;
  providers: Record<string, ProviderConfig>;
}

export type WakeSectionKind = WakeInclude | "anchor";

export interface WakeSection {
  kind: WakeSectionKind;
  chars: number;
  truncated: boolean;
  sources: string[];
}

export interface WakeResult {
  identity_uid: string;
  identity_id: string;
  session_id?: string;
  text: string;
  digest: string;
  sections: WakeSection[];
  warnings: string[];
}

export interface Namespace {
  identity_uid: string;
  scope: "private";
}

export interface MemoryItem {
  id?: string;
  text: string;
  source?: string;
  created_at?: string;
  score?: number;
  meta?: Record<string, unknown>;
}

export type MemoryItemInput = Omit<MemoryItem, "id">;

export interface ProviderInfo {
  api: 1;
  capabilities: Array<"recall" | "remember" | "forget">;
  isolation: Isolation;
}

export interface RecallRequest {
  namespace: Namespace;
  query: string;
  limit: number;
  session_id?: string;
  anchor_scope?: string[];
  signal: AbortSignal;
}

export interface RememberOptions {
  idempotencyKey: string;
  signal: AbortSignal;
}

export interface ForgetOptions {
  signal: AbortSignal;
}

export interface MemoryProvider {
  info(): Promise<ProviderInfo>;
  recall(req: RecallRequest): Promise<MemoryItem[]>;
  remember?(
    namespace: Namespace,
    item: MemoryItemInput,
    options: RememberOptions
  ): Promise<{ id?: string; warnings?: string[] } | void>;
  forget?(
    namespace: Namespace,
    id: string,
    options: ForgetOptions
  ): Promise<void>;
}
