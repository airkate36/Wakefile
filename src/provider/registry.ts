import { readFileSync } from "node:fs";
import { join } from "node:path";
import { AgentIdentityError } from "../errors.js";
import type {
  Isolation,
  MemoryProvider,
  ProviderConfig,
  ProvidersConfig
} from "../types.js";
import { LocalProvider } from "./local.js";
import { McpProvider } from "./mcp.js";
import { parseJsonText, writeTextFileAtomic } from "../util/fs.js";

export const DEFAULT_PROVIDERS_FILE = "providers.json";
export const DEFAULT_DATA_DIR = "memory";
export const DEFAULT_RECALL_LIMIT = 5;
export const DEFAULT_TIMEOUT_MS = 3000;

function schema(message: string): AgentIdentityError {
  return new AgentIdentityError("SCHEMA_INVALID", `providers.json: ${message}`);
}

/**
 * Reads providers.json from identityDir. A missing file yields `null` (no
 * provider configured); a present but unreadable/invalid file throws
 * SCHEMA_INVALID, because silently ignoring a broken config hides mistakes.
 */
export function loadProvidersFile(identityDir: string): ProvidersConfig | null {
  const file = join(identityDir, DEFAULT_PROVIDERS_FILE);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return null;
  }
  return parseProvidersConfig(text);
}

/** Atomically persist a providers config back to `identityDir/providers.json`. */
export function saveProvidersFile(
  identityDir: string,
  config: ProvidersConfig
): void {
  writeTextFileAtomic(
    join(identityDir, DEFAULT_PROVIDERS_FILE),
    `${JSON.stringify(config, null, 2)}\n`
  );
}

/**
 * Set the default provider for an identity. Reads, mutates and atomically
 * writes `providers.json`. A single provider needs no `default` (it is
 * resolved implicitly); the flag is only persisted when there is a real
 * choice. Returns the updated config.
 */
export function setProviderDefault(
  identityDir: string,
  name: string
): ProvidersConfig {
  const config = loadProvidersFile(identityDir);
  if (config === null) {
    throw new AgentIdentityError(
      "PROVIDER_DEFAULT_MISSING",
      `No providers.json in ${identityDir}.`
    );
  }
  if (!(name in config.providers)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `provider "${name}" is not defined in providers.json.`
    );
  }
  const next: ProvidersConfig = {
    schema: 1,
    providers: config.providers,
  };
  if (Object.keys(config.providers).length > 1) {
    next.default = name;
  }
  saveProvidersFile(identityDir, next);
  return next;
}

export function parseProvidersConfig(text: string): ProvidersConfig {
  let raw: unknown;
  try {
    raw = parseJsonText(text);
  } catch {
    throw schema("not valid JSON");
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw schema("root must be an object");
  }
  const obj = raw as Record<string, unknown>;

  if (obj.schema !== 1) {
    throw schema(`unsupported schema (expected 1, got ${String(obj.schema)})`);
  }

  const providers = obj.providers;
  if (
    providers === null ||
    typeof providers !== "object" ||
    Array.isArray(providers)
  ) {
    throw schema("`providers` must be an object");
  }

  const entries = providers as Record<string, unknown>;
  for (const [name, value] of Object.entries(entries)) {
    validateProviderConfig(name, value);
  }

  if (obj.default !== undefined && obj.default !== null) {
    if (typeof obj.default !== "string") {
      throw schema("`default` must be a string");
    }
    if (!(obj.default in entries)) {
      throw schema(`default provider "${obj.default}" is not defined`);
    }
  }

  return {
    schema: 1,
    default: typeof obj.default === "string" ? obj.default : undefined,
    providers: entries as ProvidersConfig["providers"]
  };
}

function validateProviderConfig(name: string, value: unknown): void {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw schema(`provider "${name}" must be an object`);
  }
  const cfg = value as Record<string, unknown>;

  if (cfg.type !== "local" && cfg.type !== "mcp") {
    throw schema(
      `provider "${name}" has unknown type "${String(cfg.type)}"`
    );
  }

  if (cfg.data_dir !== undefined && typeof cfg.data_dir !== "string") {
    throw schema(`provider "${name}" data_dir must be a string`);
  }
  if (cfg.command !== undefined && typeof cfg.command !== "string") {
    throw schema(`provider "${name}" command must be a string`);
  }
  if (cfg.args !== undefined) {
    if (
      !Array.isArray(cfg.args) ||
      !cfg.args.every((a) => typeof a === "string")
    ) {
      throw schema(`provider "${name}" args must be a string array`);
    }
  }
  if (cfg.env !== undefined) {
    if (
      cfg.env === null ||
      typeof cfg.env !== "object" ||
      Array.isArray(cfg.env) ||
      !Object.values(cfg.env).every((v) => typeof v === "string")
    ) {
      throw schema(`provider "${name}" env must map names to string values`);
    }
  }
  if (cfg.isolation !== undefined) {
    const allowed: Isolation[] = [
      "per-identity-dir",
      "per-process-env",
      "namespace-arg",
      "none"
    ];
    if (!allowed.includes(cfg.isolation as Isolation)) {
      throw schema(
        `provider "${name}" has unknown isolation "${String(cfg.isolation)}"`
      );
    }
  }
  if (cfg.trusted !== undefined && typeof cfg.trusted !== "boolean") {
    throw schema(`provider "${name}" trusted must be a boolean`);
  }
  if (
    cfg.trusted_fingerprint !== undefined &&
    typeof cfg.trusted_fingerprint !== "string"
  ) {
    throw schema(`provider "${name}" trusted_fingerprint must be a string`);
  }
  if (cfg.timeout_ms !== undefined) {
    if (typeof cfg.timeout_ms !== "number" || !Number.isFinite(cfg.timeout_ms)) {
      throw schema(`provider "${name}" timeout_ms must be a number`);
    }
  }
  if (cfg.tools !== undefined) {
    if (
      cfg.tools === null ||
      typeof cfg.tools !== "object" ||
      Array.isArray(cfg.tools)
    ) {
      throw schema(`provider "${name}" tools must be an object`);
    }
  }
}

/**
 * Picks the active provider name from a validated config.
 * A single provider needs no `default`; several providers require one.
 */
export function selectProviderName(config: ProvidersConfig): string | null {
  const names = Object.keys(config.providers);
  if (names.length === 0) {
    return null;
  }
  if (config.default !== undefined) {
    return config.default;
  }
  if (names.length === 1) {
    return names[0]!;
  }
  throw new AgentIdentityError(
    "PROVIDER_DEFAULT_MISSING",
    "multiple providers configured but no `default` is set"
  );
}

/**
 * Builds a MemoryProvider for the named provider. Local and mcp backends run
 * their own safety validation (trust / isolation / env) in their constructors,
 * so an untrusted or unsupported provider never gets a child process.
 */
export function buildProvider(
  identityDir: string,
  name: string,
  config: ProvidersConfig
): MemoryProvider {
  const cfg = config.providers[name];
  if (!cfg) {
    throw schema(`provider "${name}" is not defined`);
  }
  if (cfg.type === "local") {
    const iso: Isolation = cfg.isolation ?? "per-identity-dir";
    if (iso !== "per-identity-dir") {
      throw new AgentIdentityError(
        "ISOLATION_UNSUPPORTED",
        `local provider "${name}" only supports "per-identity-dir" isolation (got "${iso}")`
      );
    }
    return new LocalProvider(identityDir, cfg.data_dir ?? DEFAULT_DATA_DIR);
  }
  return new McpProvider(identityDir, name, cfg);
}
