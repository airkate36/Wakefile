/**
 * Settings schema (v1.3.0) — the SINGLE source of truth for every field the
 * global "Wakefile 设置" page renders or writes: defaults, ranges and enums.
 *
 * Host uses this for validation; Client uses the snapshot's `distillSpec` /
 * `wakeSpec` to render without hard-coding ranges or labels. Nothing in
 * client/client.js may redefine a default, range or enum defined here.
 *
 * The distill config block is moved here from `src/dsh/distill.ts` and is
 * re-exported by that module so every existing importer keeps working.
 */

// ---------------------------------------------------------------------------
// Distill config — types, enums, defaults, strict validation
// ---------------------------------------------------------------------------

export type DistillMode = "off" | "idle";
export const DISTILL_MODES: readonly DistillMode[] = ["off", "idle"];
export const DISTILL_KINDS = ["memory", "definition", "soul"] as const;
export type DistillKind = (typeof DISTILL_KINDS)[number];

export interface DistillConfig {
  mode: DistillMode;
  /** Required (with `model`) when `mode === "idle"`; always paired when given. */
  provider?: string;
  model?: string;
  /** Candidate kinds the prompt output is allowed to produce. Default [memory]. */
  kinds: DistillKind[];
  windowMessages: number;
  maxInputChars: number;
  maxOutputTokens: number;
  timeoutMs: number;
  idleDelayMs: number;
  minNewUserMessages: number;
  maxRunsPerHour: number;
  maxRunsPerDay: number;
  maxCandidatesPerRun: number;
  /** 0 or 1: at most one backoff retry, only on RATE_LIMIT. */
  maxRetries: 0 | 1;
}

/** Integer field metadata — the single definition of each numeric range. */
export interface DistillIntFieldSpec {
  key: Exclude<
    keyof DistillConfig,
    "mode" | "provider" | "model" | "kinds" | "maxRetries"
  >;
  label: string;
  min: number;
  max: number;
  default: number;
  advanced?: boolean;
  help?: string;
}

export const DISTILL_INT_FIELDS: readonly DistillIntFieldSpec[] = [
  {
    key: "windowMessages",
    label: "窗口消息数",
    min: 1,
    max: 500,
    default: 40,
    help: "取最近多少条会话消息作为蒸馏输入",
  },
  {
    key: "maxInputChars",
    label: "输入字符上限",
    min: 1,
    max: 1_000_000,
    default: 12000,
  },
  {
    key: "maxOutputTokens",
    label: "输出 token 上限",
    min: 1,
    max: 100_000,
    default: 1500,
  },
  {
    key: "timeoutMs",
    label: "请求超时 (ms)",
    min: 1,
    max: 600_000,
    default: 45000,
    advanced: true,
  },
  {
    key: "idleDelayMs",
    label: "空闲延迟 (ms)",
    min: 0,
    max: 600_000,
    default: 1500,
    advanced: true,
  },
  {
    key: "minNewUserMessages",
    label: "最少新用户消息",
    min: 1,
    max: 1000,
    default: 1,
  },
  {
    key: "maxRunsPerHour",
    label: "每小时次数上限",
    min: 1,
    max: 1000,
    default: 4,
  },
  {
    key: "maxRunsPerDay",
    label: "每天次数上限",
    min: 1,
    max: 10000,
    default: 20,
  },
  {
    key: "maxCandidatesPerRun",
    label: "每次候选上限",
    min: 1,
    max: 10,
    default: 10,
  },
];

export const MAX_RETRIES_DEFAULT: 0 | 1 = 0;

export const DEFAULT_DISTILL_CONFIG: DistillConfig = {
  mode: "off",
  kinds: ["memory"],
  ...Object.fromEntries(
    DISTILL_INT_FIELDS.map((f) => [f.key, f.default])
  ),
  maxRetries: MAX_RETRIES_DEFAULT,
} as DistillConfig;

const DISTILL_CONFIG_KEYS = new Set([
  "mode",
  "provider",
  "model",
  "kinds",
  "windowMessages",
  "maxInputChars",
  "maxOutputTokens",
  "timeoutMs",
  "idleDelayMs",
  "minNewUserMessages",
  "maxRunsPerHour",
  "maxRunsPerDay",
  "maxCandidatesPerRun",
  "maxRetries",
]);

function readInteger(
  key: string,
  value: unknown,
  min: number,
  max: number
): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < min ||
    value > max
  ) {
    throw new Error(
      `wakefile config.distill.${key} must be an integer between ${min} and ${max}.`
    );
  }
  return value;
}

/**
 * Strict validation of the `distill` block. Unknown keys, wrong types,
 * out-of-range integers, unpaired provider/model and a missing route in idle
 * mode all throw at startup so a misconfiguration is never silent.
 */
export function normalizeDistillConfig(raw: unknown): DistillConfig {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("wakefile config.distill must be an object.");
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!DISTILL_CONFIG_KEYS.has(key)) {
      throw new Error(`wakefile config.distill has unknown field: ${key}`);
    }
  }
  const out: DistillConfig = {
    ...DEFAULT_DISTILL_CONFIG,
    kinds: [...DEFAULT_DISTILL_CONFIG.kinds],
  };

  if (obj["mode"] !== undefined) {
    if (obj["mode"] !== "off" && obj["mode"] !== "idle") {
      throw new Error('wakefile config.distill.mode must be "off" or "idle".');
    }
    out.mode = obj["mode"];
  }

  const readRoutePart = (key: "provider" | "model"): string | undefined => {
    const value = obj[key];
    if (value === undefined) return undefined;
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`wakefile config.distill.${key} must be a non-empty string.`);
    }
    return value.trim();
  };
  const provider = readRoutePart("provider");
  const model = readRoutePart("model");
  if ((provider === undefined) !== (model === undefined)) {
    throw new Error(
      "wakefile config.distill.provider and config.distill.model must be configured together."
    );
  }
  if (out.mode === "idle" && provider === undefined) {
    throw new Error(
      'wakefile config.distill.provider and config.distill.model are required when mode is "idle".'
    );
  }
  if (provider !== undefined) out.provider = provider;
  if (model !== undefined) out.model = model;

  if (obj["kinds"] !== undefined) {
    const kinds = obj["kinds"];
    if (!Array.isArray(kinds)) {
      throw new Error('wakefile config.distill.kinds must be an array of "memory" | "definition" | "soul".');
    }
    const seen = new Set<DistillKind>();
    for (const kind of kinds) {
      if (kind !== "memory" && kind !== "definition" && kind !== "soul") {
        throw new Error(
          'wakefile config.distill.kinds entries must be "memory", "definition" or "soul".'
        );
      }
      if (seen.has(kind)) {
        throw new Error(`wakefile config.distill.kinds repeats ${JSON.stringify(kind)}.`);
      }
      seen.add(kind);
    }
    out.kinds = [...seen];
  }

  for (const field of DISTILL_INT_FIELDS) {
    if (obj[field.key] !== undefined) {
      out[field.key] = readInteger(field.key, obj[field.key], field.min, field.max);
    }
  }
  if (obj["maxRetries"] !== undefined) {
    const retries = obj["maxRetries"];
    if (retries !== 0 && retries !== 1) {
      throw new Error("wakefile config.distill.maxRetries must be 0 or 1.");
    }
    out.maxRetries = retries;
  }
  return out;
}

/**
 * Render metadata for the client "整理" tab: enum + int field specs in one
 * list, plus the provider/model pairing note. Serialized in the snapshot.
 */
export interface DistillFieldRenderSpec {
  key: string;
  label: string;
  kind: "enum" | "int" | "string" | "kinds";
  enum?: readonly string[];
  min?: number;
  max?: number;
  default: unknown;
  advanced?: boolean;
  help?: string;
}

export const DISTILL_FIELD_SPECS: readonly DistillFieldRenderSpec[] = [
  { key: "mode", label: "模式", kind: "enum", enum: DISTILL_MODES, default: "off", help: "off=关闭；idle=空闲时自动蒸馏" },
  { key: "provider", label: "Provider", kind: "string", default: undefined, help: "与 model 成对配置" },
  { key: "model", label: "模型", kind: "string", default: undefined, help: "与 provider 成对配置" },
  { key: "kinds", label: "候选类型", kind: "kinds", enum: DISTILL_KINDS, default: ["memory"] },
  ...DISTILL_INT_FIELDS.map((f) => ({
    key: f.key,
    label: f.label,
    kind: "int" as const,
    min: f.min,
    max: f.max,
    default: f.default,
    advanced: f.advanced,
    help: f.help,
  })),
  { key: "maxRetries", label: "重试上限", kind: "int", min: 0, max: 1, default: 0, advanced: true, help: "仅 RATE_LIMIT 退避重试，0 或 1" },
];

// ---------------------------------------------------------------------------
// Wake settings — include / maxChars spec (single source for the "会话" tab)
// ---------------------------------------------------------------------------

export type WakeInclude = "persona" | "definition" | "soul" | "handoff" | "provider";
export const WAKE_INCLUDES: readonly WakeInclude[] = [
  "persona",
  "definition",
  "soul",
  "handoff",
  "provider",
];
export const WAKE_INCLUDE_LABELS: Record<WakeInclude, string> = {
  persona: "人格",
  definition: "定义",
  soul: "灵魂",
  handoff: "交接",
  provider: "记忆 provider",
};
export const DEFAULT_WAKE_INCLUDE: readonly WakeInclude[] = [
  "persona",
  "definition",
  "soul",
  "handoff",
];
export const DEFAULT_WAKE_MAX_CHARS = 2400;

// ---------------------------------------------------------------------------
// Global overrides — persistent global settings that are NOT session-bound.
// Stored as `settings-overrides.json` under stateDir (atomic write).
// ---------------------------------------------------------------------------

export const SETTINGS_OVERRIDES_FILENAME = "settings-overrides.json";
export const SETTINGS_OVERRIDES_SCHEMA = 1;

export interface SettingsOverrides {
  schema: 1;
  /** Full distill config patch merged over config.distill (and distill-override.json mode/kinds). */
  distill?: Partial<DistillConfig>;
  /** bili adapter: persistent global switch (env WAKEFILE_BILI_ADAPTER=off still wins). */
  biliAdapterEnabled?: boolean;
  /** newSessionSelector: global default (per-session config.distill still wins). */
  newSessionSelector?: boolean;
  /** identityByWorkspace: workspace dir -> identity slug (no trailing sep). */
  identityByWorkspace?: Record<string, string>;
}

export const SETTINGS_OVERRIDES_KEYS = new Set([
  "schema",
  "distill",
  "biliAdapterEnabled",
  "newSessionSelector",
  "identityByWorkspace",
]);

export function emptySettingsOverrides(): SettingsOverrides {
  return { schema: SETTINGS_OVERRIDES_SCHEMA };
}

/**
 * Validate + normalize an overrides object read from disk. Returns `null` when
 * the input is not a usable overrides object (missing/wrong schema, etc.) so
 * the caller can fall back to `emptySettingsOverrides()`.
 */
export function normalizeSettingsOverrides(raw: unknown): SettingsOverrides | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (obj["schema"] !== SETTINGS_OVERRIDES_SCHEMA) return null;
  const out = emptySettingsOverrides();

  if (obj["distill"] !== undefined) {
    const d = normalizeDistillConfig({
      ...DEFAULT_DISTILL_CONFIG,
      ...(obj["distill"] as Record<string, unknown>),
    });
    out.distill = d;
  }
  if (typeof obj["biliAdapterEnabled"] === "boolean") {
    out.biliAdapterEnabled = obj["biliAdapterEnabled"];
  }
  if (typeof obj["newSessionSelector"] === "boolean") {
    out.newSessionSelector = obj["newSessionSelector"];
  }
  if (obj["identityByWorkspace"] !== null && typeof obj["identityByWorkspace"] === "object" && !Array.isArray(obj["identityByWorkspace"])) {
    const map: Record<string, string> = {};
    for (const [dir, slug] of Object.entries(obj["identityByWorkspace"] as Record<string, unknown>)) {
      if (typeof slug === "string" && slug.trim() !== "") map[dir] = slug;
    }
    out.identityByWorkspace = map;
  }
  return out;
}
