import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import type { IdentityConfig } from "./types.js";
import {
  pathExists,
  readTextFile,
  listDirectories,
  writeTextFileAtomic,
} from "./util/fs.js";
import { resolveWithin } from "./util/paths.js";
import { isUuid } from "./util/uuid.js";
import { parseJsonText, stripBom } from "./util/fs.js";

const IDENTITY_KEYS = new Set([
  "schema",
  "uid",
  "id",
  "name",
  "description",
  "persona",
  "definition",
  "handoff",
  "wake",
  "providers",
  "anchor_memory",
  "created_at",
]);

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

export function isValidSlug(value: unknown): value is string {
  return typeof value === "string" && SLUG_RE.test(value);
}

/**
 * Resolve a CLI `<id|path>` argument to an identity directory. An argument that
 * looks like a path (absolute, or containing a separator) is used as-is;
 * otherwise it is a slug resolved under `identitiesDir`.
 */
export function resolveIdentityDir(arg: string, identitiesDir: string): string {
  if (!arg) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      "Missing identity id or path."
    );
  }
  const looksLikePath =
    path.isAbsolute(arg) || arg.includes("/") || arg.includes("\\");
  if (looksLikePath) return path.resolve(arg);
  return path.join(identitiesDir, arg);
}

export function validateIdentity(data: unknown): IdentityConfig {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      "identity.json must be a JSON object."
    );
  }
  const obj = data as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!IDENTITY_KEYS.has(key)) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `identity.json has unknown field: ${key}`
      );
    }
  }
  if (obj["schema"] !== 1) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `identity.json schema must be 1, got ${JSON.stringify(obj["schema"])}`
    );
  }
  if (!isUuid(obj["uid"])) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      "identity.json uid must be a valid UUID."
    );
  }
  if (!isValidSlug(obj["id"])) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `identity.json id must match [a-z0-9][a-z0-9-]{0,47}, got ${JSON.stringify(obj["id"])}`
    );
  }
  if (typeof obj["name"] !== "string" || obj["name"].trim() === "") {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      "identity.json name must be a non-empty string."
    );
  }
  if (
    obj["description"] !== undefined &&
    typeof obj["description"] !== "string"
  ) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      "identity.json description must be a string."
    );
  }
  if (obj["persona"] !== undefined) {
    if (!Array.isArray(obj["persona"])) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        "identity.json persona must be an array of paths."
      );
    }
    for (const p of obj["persona"]) {
      if (typeof p !== "string" || p.trim() === "") {
        throw new AgentIdentityError(
          "SCHEMA_INVALID",
          "identity.json persona entries must be non-empty strings."
        );
      }
    }
  }
  if (obj["definition"] !== undefined && typeof obj["definition"] !== "string") {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      "identity.json definition must be a string."
    );
  }
  for (const field of ["handoff", "wake", "providers"] as const) {
    const v = obj[field];
    if (v !== undefined && (typeof v !== "string" || v.trim() === "")) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `identity.json ${field} must be a non-empty string path.`
      );
    }
  }
  if (
    obj["anchor_memory"] !== undefined &&
    obj["anchor_memory"] !== "chain" &&
    obj["anchor_memory"] !== "off"
  ) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      'identity.json anchor_memory must be "chain" or "off".'
    );
  }
  if (
    obj["created_at"] !== undefined &&
    typeof obj["created_at"] !== "string"
  ) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      "identity.json created_at must be a string."
    );
  }
  return obj as unknown as IdentityConfig;
}

/** Validate that every path field in the config stays inside the identity dir. */
export function validateIdentityPaths(
  identityDir: string,
  cfg: IdentityConfig
): void {
  const dir = path.resolve(identityDir);
  if (cfg.persona) {
    for (const p of cfg.persona) resolveWithin(dir, p);
  }
  if (cfg.handoff) resolveWithin(dir, cfg.handoff);
  if (cfg.wake) resolveWithin(dir, cfg.wake);
  if (cfg.providers) resolveWithin(dir, cfg.providers);
}

export function parseIdentityJson(raw: string): IdentityConfig {
  let data: unknown;
  try {
    data = parseJsonText(raw);
  } catch (err) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `identity.json is not valid JSON: ${(err as Error).message}`
    );
  }
  return validateIdentity(data);
}

export function loadIdentity(identityDir: string): IdentityConfig {
  const file = path.join(identityDir, "identity.json");
  if (!pathExists(file)) {
    throw new AgentIdentityError(
      "IDENTITY_MISSING",
      `No identity.json in ${identityDir}`
    );
  }
  const cfg = parseIdentityJson(readTextFile(file));
  validateIdentityPaths(identityDir, cfg);
  return cfg;
}

/**
 * Set the `anchor_memory` field ("chain" | "off") of an identity, persisting
 * identity.json atomically. The value is validated first; a missing file is
 * an error. Returns the updated config.
 */
export function setAnchorMemory(
  identityDir: string,
  value: "chain" | "off"
): IdentityConfig {
  if (value !== "chain" && value !== "off") {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      'anchor_memory must be "chain" or "off".'
    );
  }
  const file = path.join(identityDir, "identity.json");
  if (!pathExists(file)) {
    throw new AgentIdentityError(
      "IDENTITY_MISSING",
      `No identity.json in ${identityDir}`
    );
  }
  const cfg = validateIdentity(JSON.parse(stripBom(readTextFile(file))));
  const next: IdentityConfig = { ...cfg, anchor_memory: value };
  writeTextFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

/** Sorted slugs of identities (subdirectories containing an identity.json). */
export function listIdentities(identitiesDir: string): string[] {
  if (!pathExists(identitiesDir)) return [];
  return listDirectories(identitiesDir)
    .filter((d) => pathExists(path.join(d, "identity.json")))
    .map((d) => path.basename(d))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
