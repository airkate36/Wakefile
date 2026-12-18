/**
 * Settings snapshot (v1.3.0) — the single read-only payload behind the
 * `settingsSnapshot` RPC and the global 「Wakefile 设置」 page.
 *
 * This module is deliberately self-contained and pure-ish: given resolved
 * paths plus the plugin config it reads identities, persona packs, providers
 * (name + trust state only, never env/command/args), wake settings, the
 * distill audit log, the persistent `settings-overrides.json` and the identity
 * trash. It requires no session id and exposes no secret:
 *
 *   - provider `env` / MCP env values are NEVER read into the snapshot;
 *   - provider `command` / `args` / `tools` are omitted (they may embed tokens);
 *   - only provider name, type, trust state and the default flag are exposed.
 *
 * `buildSettingsSnapshot` never throws for a missing/corrupt file: each section
 * degrades to an explicit empty/default shape so the page always renders.
 */

import fs from "node:fs";
import path from "node:path";
import { resolvePaths } from "../config.js";
import {
  listChoiceIdentities,
  loadChoiceIdentity,
  type ChoiceIdentitySummary,
} from "../choice.js";
import { describeDefinition } from "../definition.js";
import { listPersonaPacks, loadPersonaPack } from "../persona-pack.js";
import {
  DEFAULT_DATA_DIR,
  loadProvidersFile,
  selectProviderName,
} from "../provider/registry.js";
import { providerTrustState, type TrustState } from "../provider/trust.js";
import { loadWakeConfig, resolveWakeSettings } from "../wake.js";
import { VERSION } from "../version.js";
import { readDistillAuditLog, type DistillAuditRecord } from "./distill.js";
import { loadDistillOverride } from "./distill-settings.js";
import { writeTextFileAtomic } from "../util/fs.js";
import {
  DEFAULT_DISTILL_CONFIG,
  DISTILL_FIELD_SPECS,
  DEFAULT_WAKE_INCLUDE,
  DEFAULT_WAKE_MAX_CHARS,
  WAKE_INCLUDES,
  WAKE_INCLUDE_LABELS,
  normalizeSettingsOverrides,
  emptySettingsOverrides,
  type DistillConfig,
  type DistillFieldRenderSpec,
  type SettingsOverrides,
  type WakeInclude,
} from "../settings-schema.js";
import { BILI_PROTECTED_PATTERNS, readBiliStatus } from "./bili-adapter.js";
import { readSoulHistory, readSoulState } from "../soul.js";

// ---------------------------------------------------------------------------
// Shapes
// ---------------------------------------------------------------------------

export interface SnapshotProvider {
  /** Provider name as configured (e.g. `local`, `my-mcp`); null when none. */
  name: string | null;
  type: "local" | "mcp" | null;
  trust: TrustState | null;
  /** True when this provider is the resolved default (single or explicit default). */
  isDefault: boolean;
  /** Resolved local data dir (local providers only); null for mcp/unset. */
  dataDir: string | null;
  /** MCP summary — never command/args/env values: argument count + env key names. */
  mcp: { argCount: number; envKeys: string[] } | null;
}

export interface SnapshotPersonaPack {
  slug: string;
  name: string;
  description: string;
  isDefault: boolean;
  /** Unicode code-point count of the assembled text. */
  chars: number;
}

export interface SnapshotIdentity {
  id: string;
  name: string | null;
  uid: string | null;
  valid: boolean;
  error?: { code: string; message: string };
  /** Current definition text ("" when unset); never a filesystem path. */
  definition: string;
  definitionVersion: number;
  provider: SnapshotProvider | null;
  /** Full configured provider list (safe summaries only, no secrets). */
  providers: SnapshotProvider[];
  personaPacks: SnapshotPersonaPack[];
  wake: { include: WakeInclude[]; maxChars: number; onError: "degrade" | "error" };
  /** Effective anchor-scoped memory switch ("chain" default, "off" disables). */
  anchorMemory: "chain" | "off" | null;
  /** v1.5.0 soul layer; read-only summary for the global settings UI. */
  soul: SnapshotSoul;
}

export interface SnapshotSoulEntry {
  id: string;
  text: string;
  addedAt: string;
  source: string;
}

export interface SnapshotSoulVersion {
  version: number;
  at: string;
  action: "accept" | "revert" | "migrate" | "edit";
  author: "user" | "legacy";
  reason?: string;
  revertedFrom?: number;
  entries: SnapshotSoulEntry[];
}

export interface SnapshotSoul {
  version: number;
  entries: SnapshotSoulEntry[];
  legacyCount: number;
  versions: SnapshotSoulVersion[];
  /** Set when soul state/history is unreadable; the rest of the page stays usable. */
  problem?: { code: string; message: string };
}

export interface SnapshotBackup {
  backupId: string;
  slug: string;
  uid: string;
  deletedAt: string;
  forced: boolean;
}

export interface SettingsSnapshot {
  schema: 1;
  version: string;
  paths: { home: string; identitiesDir: string; stateDir: string };
  /** Effective persistent global overrides (never session-bound). */
  overrides: SettingsOverrides;
  bili: {
    /** True when the env switch `WAKEFILE_BILI_ADAPTER=off` disables the adapter. */
    envOff: boolean;
    /** Effective adapter switch: env off always wins, else the override (default on). */
    adapterEnabled: boolean;
    protectedPatterns: string[];
    /** Actual local bili config summary (read-only; never exposes other bili settings). */
    actual: ReturnType<typeof readBiliStatus>;
  };
  /** Effective auto-distill config (override over host config). */
  distill: {
    config: DistillConfig;
    specs: readonly DistillFieldRenderSpec[];
    audit: DistillAuditRecord[];
  };
  wakeSpec: {
    includes: readonly WakeInclude[];
    labels: Record<WakeInclude, string>;
    defaultInclude: readonly WakeInclude[];
    defaultMaxChars: number;
  };
  identities: SnapshotIdentity[];
  /** Effective workspace mapping (config merged with overrides; override wins). */
  identityByWorkspace: Record<string, string>;
  /** Effective selector switch. */
  newSessionSelector: boolean;
  backups: SnapshotBackup[];
}

// ---------------------------------------------------------------------------
// Overrides load (single source for the runtime reload in index.ts too)
// ---------------------------------------------------------------------------

export function settingsOverridesPath(stateDir: string): string {
  return path.join(path.resolve(stateDir), "settings-overrides.json");
}

/** Load + normalize the persisted overrides; `null` when absent or invalid. */
export function loadSettingsOverrides(stateDir: string): SettingsOverrides | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(settingsOverridesPath(stateDir), "utf8"));
  } catch {
    return null;
  }
  try {
    return normalizeSettingsOverrides(raw);
  } catch {
    return null;
  }
}

/** Atomically persist the overrides object into the stateDir. */
export function saveSettingsOverrides(stateDir: string, overrides: SettingsOverrides): void {
  writeTextFileAtomic(
    settingsOverridesPath(stateDir),
    `${JSON.stringify(overrides, null, 2)}\n`
  );
}

// ---------------------------------------------------------------------------
// Effective distill config — single precedence shared by the runtime and the
// snapshot. Precedence (low→high):
//   DEFAULT_DISTILL_CONFIG  <  host config.distill  <  distill-override.json
//   (legacy mode/kinds)  <  settings-overrides.json.distill (full patch).
// ---------------------------------------------------------------------------

/**
 * Effective auto-distill config. `hostDistill` is the plugin config's
 * `distill` block; both persisted override layers are read from `stateDir`.
 */
export function loadEffectiveDistillConfig(
  hostDistill: DistillConfig | undefined,
  stateDir: string
): DistillConfig {
  const base: DistillConfig = {
    ...DEFAULT_DISTILL_CONFIG,
    kinds: [...DEFAULT_DISTILL_CONFIG.kinds],
    ...(hostDistill ?? {}),
  };
  const legacy = loadDistillOverride(stateDir);
  if (legacy) {
    base.mode = legacy.mode;
    base.kinds = [...legacy.kinds];
  }
  const overrides = loadSettingsOverrides(stateDir);
  if (overrides?.distill) {
    return { ...base, ...overrides.distill, kinds: [...(overrides.distill.kinds ?? base.kinds)] };
  }
  return base;
}

// ---------------------------------------------------------------------------
// Builder
// ---------------------------------------------------------------------------

export interface BuildSettingsSnapshotOptions {
  config: {
    identitiesDir?: string;
    stateDir?: string;
    identityByWorkspace?: Record<string, string>;
    newSessionSelector?: boolean;
    distill?: DistillConfig;
  };
  env?: Record<string, string | undefined>;
}

function emptyProvider(): SnapshotProvider | null {
  return null;
}

/** Full provider list with trust state + safe summaries; never env/command/args values. */
function buildProviders(identityDir: string): SnapshotProvider[] {
  let providersConfig;
  try {
    providersConfig = loadProvidersFile(identityDir);
  } catch {
    return [];
  }
  if (providersConfig === null) return [];
  let defaultName: string | null;
  try {
    defaultName = selectProviderName(providersConfig);
  } catch {
    defaultName = null;
  }
  const out: SnapshotProvider[] = [];
  for (const [name, cfg] of Object.entries(providersConfig.providers)) {
    let trust: TrustState;
    try {
      trust = providerTrustState(cfg);
    } catch {
      trust = "untrusted";
    }
    const isMcp = cfg.type === "mcp";
    out.push({
      name,
      type: cfg.type,
      trust,
      isDefault: name === defaultName,
      dataDir:
        cfg.type === "local"
          ? path.join(identityDir, cfg.data_dir ?? DEFAULT_DATA_DIR)
          : null,
      mcp: isMcp
        ? {
            argCount: Array.isArray(cfg.args) ? cfg.args.length : 0,
            envKeys: Object.keys(cfg.env ?? {}),
          }
        : null,
    });
  }
  return out;
}

/** Resolved default provider (single, or the one flagged isDefault), else null. */
function buildProvider(identityDir: string): SnapshotProvider | null {
  const all = buildProviders(identityDir);
  for (const p of all) if (p.isDefault) return p;
  return all.length === 1 ? (all[0] ?? null) : null;
}

function buildPersonaPacks(identityDir: string, cfg: { persona?: string[] }): SnapshotPersonaPack[] {
  let packs;
  try {
    packs = listPersonaPacks(identityDir, cfg);
  } catch {
    return [];
  }
  const out: SnapshotPersonaPack[] = [];
  for (const p of packs) {
    let chars = 0;
    try {
      chars = loadPersonaPack(identityDir, cfg, p.slug).chars;
    } catch {
      chars = 0;
    }
    out.push({
      slug: p.slug,
      name: p.name,
      description: p.description,
      isDefault: p.isDefault,
      chars,
    });
  }
  return out;
}

function buildSoul(identityDir: string): SnapshotSoul {
  try {
    const read = readSoulState(identityDir);
    const history = readSoulHistory(identityDir);
    const state = read.state;
    return {
      version: state?.version ?? 0,
      entries: (state?.entries ?? []).map((e) => ({
        id: e.id,
        text: e.text,
        addedAt: e.added_at,
        source: e.source,
      })),
      legacyCount: read.legacyFiles.length,
      versions: history.map((r) => ({
        version: r.version,
        at: r.at,
        action: r.action,
        author: r.author,
        ...(r.reason !== undefined ? { reason: r.reason } : {}),
        ...(r.reverted_from !== undefined ? { revertedFrom: r.reverted_from } : {}),
        entries: r.entries.map((e) => ({
          id: e.id,
          text: e.text,
          addedAt: e.added_at,
          source: e.source,
        })),
      })),
    };
  } catch (err) {
    const e = err as { code?: unknown; message?: unknown };
    return {
      version: 0,
      entries: [],
      legacyCount: 0,
      versions: [],
      problem: {
        code: typeof e.code === "string" ? e.code : "SOUL_STATE_INVALID",
        message: typeof e.message === "string" ? e.message : "soul 状态无法读取",
      },
    };
  }
}

function buildIdentity(
  identitiesDir: string,
  summary: ChoiceIdentitySummary
): SnapshotIdentity {
  if (!summary.valid) {
    return {
      id: summary.id,
      name: summary.name,
      uid: summary.uid,
      valid: false,
      error: summary.error
        ? { code: summary.error.code, message: summary.error.message }
        : { code: "IDENTITY_INVALID", message: "identity record is invalid" },
      definition: "",
      definitionVersion: 0,
      provider: null,
      providers: [],
      personaPacks: [],
      wake: { include: [...DEFAULT_WAKE_INCLUDE], maxChars: DEFAULT_WAKE_MAX_CHARS, onError: "degrade" },
      anchorMemory: null,
      soul: { version: 0, entries: [], legacyCount: 0, versions: [] },
    };
  }
  const dir = path.join(identitiesDir, summary.id);
  let cfg: ReturnType<typeof loadChoiceIdentity>;
  try {
    cfg = loadChoiceIdentity(dir, summary.id);
  } catch {
    return {
      id: summary.id,
      name: summary.name,
      uid: summary.uid,
      valid: false,
      error: { code: "IDENTITY_INVALID", message: "identity record is invalid" },
      definition: "",
      definitionVersion: 0,
      provider: null,
      providers: [],
      personaPacks: [],
      wake: { include: [...DEFAULT_WAKE_INCLUDE], maxChars: DEFAULT_WAKE_MAX_CHARS, onError: "degrade" },
      anchorMemory: null,
      soul: { version: 0, entries: [], legacyCount: 0, versions: [] },
    };
  }
  let definition = "";
  let definitionVersion = 0;
  try {
    const info = describeDefinition(dir, cfg);
    definition = info.definition;
    definitionVersion = info.version;
  } catch {
    definition = "";
    definitionVersion = 0;
  }
  let wake: SnapshotIdentity["wake"];
  try {
    const settings = resolveWakeSettings(loadWakeConfig(dir, cfg));
    wake = { include: [...settings.include], maxChars: settings.maxChars, onError: settings.onError };
  } catch {
    wake = { include: [...DEFAULT_WAKE_INCLUDE], maxChars: DEFAULT_WAKE_MAX_CHARS, onError: "degrade" };
  }
  return {
    id: summary.id,
    name: summary.name,
    uid: summary.uid,
    valid: true,
    definition,
    definitionVersion,
    provider: buildProvider(dir),
    providers: buildProviders(dir),
    personaPacks: buildPersonaPacks(dir, cfg),
    wake,
    anchorMemory: cfg.anchor_memory ?? "chain",
    soul: buildSoul(dir),
  };
}

function buildBackups(stateDir: string): SnapshotBackup[] {
  const root = path.join(stateDir, "trash", "identities");
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return [];
  }
  const out: SnapshotBackup[] = [];
  for (const name of names) {
    if (name === "." || name === "..") continue;
    const manifestPath = path.join(root, name, "manifest.json");
    try {
      const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
        schema?: unknown;
        slug?: unknown;
        uid?: unknown;
        deletedAt?: unknown;
        forced?: unknown;
      };
      if (parsed.schema !== 1) continue;
      if (typeof parsed.slug !== "string" || typeof parsed.uid !== "string") continue;
      out.push({
        backupId: name,
        slug: parsed.slug,
        uid: parsed.uid,
        deletedAt: typeof parsed.deletedAt === "string" ? parsed.deletedAt : "",
        forced: parsed.forced === true,
      });
    } catch {
      continue;
    }
  }
  out.sort((a, b) => (a.deletedAt < b.deletedAt ? 1 : a.deletedAt > b.deletedAt ? -1 : 0));
  return out;
}

/**
 * Build the full snapshot. Never throws: each section degrades to its empty
 * shape on a missing/corrupt file so the page renders with a real empty state
 * instead of a blank spinner.
 */
export function buildSettingsSnapshot(options: BuildSettingsSnapshotOptions): SettingsSnapshot {
  const config = options.config ?? {};
  const env = options.env ?? {};
  const paths = resolvePaths({
    env: env as Record<string, string | undefined>,
    identitiesDir: config.identitiesDir,
    stateDir: config.stateDir,
  });

  const overrides = loadSettingsOverrides(paths.stateDir) ?? emptySettingsOverrides();

  // Effective values (override wins over config; env off always wins for bili).
  const identityByWorkspace: Record<string, string> = {
    ...(config.identityByWorkspace ?? {}),
    ...(overrides.identityByWorkspace ?? {}),
  };
  const newSessionSelector =
    overrides.newSessionSelector ?? config.newSessionSelector ?? true;

  const envOff = (env["WAKEFILE_BILI_ADAPTER"] ?? "").trim() === "off";
  const adapterEnabled = envOff ? false : overrides.biliAdapterEnabled ?? true;

  let identities: SnapshotIdentity[] = [];
  try {
    identities = listChoiceIdentities({ identitiesDir: paths.identitiesDir }).map((s) =>
      buildIdentity(paths.identitiesDir, s)
    );
  } catch {
    identities = [];
  }

  let audit: DistillAuditRecord[] = [];
  try {
    audit = readDistillAuditLog(paths.stateDir);
  } catch {
    audit = [];
  }

  const distillConfig: DistillConfig = loadEffectiveDistillConfig(
    config.distill,
    paths.stateDir
  );

  return {
    schema: 1,
    version: VERSION,
    paths: { home: paths.home, identitiesDir: paths.identitiesDir, stateDir: paths.stateDir },
    overrides,
    bili: {
      envOff,
      adapterEnabled,
      protectedPatterns: [...BILI_PROTECTED_PATTERNS],
      actual: readBiliStatus({ env }),
    },
    distill: {
      config: distillConfig,
      specs: DISTILL_FIELD_SPECS,
      audit,
    },
    wakeSpec: {
      includes: WAKE_INCLUDES,
      labels: { ...WAKE_INCLUDE_LABELS },
      defaultInclude: DEFAULT_WAKE_INCLUDE,
      defaultMaxChars: DEFAULT_WAKE_MAX_CHARS,
    },
    identities,
    identityByWorkspace,
    newSessionSelector,
    backups: buildBackups(paths.stateDir),
  };
}
