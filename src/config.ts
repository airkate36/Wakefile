import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export interface ResolvedPaths {
  home: string;
  identitiesDir: string;
  stateDir: string;
}

export interface ResolvePathsOptions {
  env?: Record<string, string | undefined>;
  identitiesDir?: string;
  stateDir?: string;
}

/** Notice returned when both default homes hold identities. */
export interface DualHomeNotice {
  newHome: string;
  legacyHome: string;
  legacyCount: number;
}

/**
 * Sorted slugs of identities under `<home>/identities` (subdirectories holding
 * an `identity.json`). Never throws: a missing/unreadable identities dir
 * yields an empty list.
 */
export function listIdentitySlugs(home: string): string[] {
  const identitiesDir = path.join(home, "identities");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(identitiesDir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter(
      (e) =>
        e.isDirectory() &&
        fs.existsSync(path.join(identitiesDir, e.name, "identity.json"))
    )
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** True when `<home>/identities` lists at least one identity. */
export function hasListableIdentities(home: string): boolean {
  return listIdentitySlugs(home).length > 0;
}

function explicitHome(
  env: Record<string, string | undefined>
): string | undefined {
  const explicit =
    (env["WAKEFILE_HOME"] ?? "").trim() ||
    (env["AGENT_IDENTITY_HOME"] ?? "").trim();
  return explicit || undefined;
}

/**
 * Resolve the identity root directory.
 *
 * Priority:
 *   1. `WAKEFILE_HOME` (canonical env)
 *   2. `AGENT_IDENTITY_HOME` (legacy env, still honored)
 *   3. `~/.wakefile` (new default) — with a legacy fallback: if `~/.wakefile`
 *      exists but lists no identities while `~/.agent-identity` does, the
 *      legacy directory is used so existing identities are never orphaned
 *      (e.g. after an empty `~/.wakefile` is accidentally created). When both
 *      homes hold identities the new directory still wins; callers can surface
 *      that via `detectDualHome`.
 */
export function resolveHome(
  env: Record<string, string | undefined> = process.env
): string {
  const explicit = explicitHome(env);
  if (explicit) return explicit;

  const newDefault = path.join(os.homedir(), ".wakefile");
  const legacyDefault = path.join(os.homedir(), ".agent-identity");

  if (!fs.existsSync(newDefault)) {
    return fs.existsSync(legacyDefault) ? legacyDefault : newDefault;
  }

  // New dir exists but lists no identities while the legacy dir does: keep
  // serving the legacy identities instead of silently showing an empty list.
  if (
    !hasListableIdentities(newDefault) &&
    hasListableIdentities(legacyDefault)
  ) {
    return legacyDefault;
  }

  return newDefault;
}

/**
 * Detect the "both default homes hold identities" situation for the default
 * (no explicit env) case. When `~/.wakefile` and `~/.agent-identity` both
 * list at least one identity, `resolveHome` keeps the new directory but the
 * legacy identities remain on disk; the caller should surface a one-time
 * stderr hint (never stdout, which may carry JSON).
 */
export function detectDualHome(
  env: Record<string, string | undefined> = process.env
): DualHomeNotice | null {
  if (explicitHome(env)) return null;

  const newDefault = path.join(os.homedir(), ".wakefile");
  const legacyDefault = path.join(os.homedir(), ".agent-identity");
  if (!hasListableIdentities(newDefault)) return null;
  if (!hasListableIdentities(legacyDefault)) return null;
  return {
    newHome: newDefault,
    legacyHome: legacyDefault,
    legacyCount: listIdentitySlugs(legacyDefault).length,
  };
}

/**
 * Resolve the identity root and its subdirectories.
 *
 * - `home`          = `WAKEFILE_HOME` or `AGENT_IDENTITY_HOME` or `~/.wakefile`
 *                     (falling back to `~/.agent-identity` when it holds data)
 * - `identitiesDir` = `<home>/identities` (override with `--identities-dir`)
 * - `stateDir`      = `<home>/state`       (override with `--state-dir`)
 */
export function resolvePaths(opts: ResolvePathsOptions = {}): ResolvedPaths {
  const env = opts.env ?? process.env;
  const home = resolveHome(env);
  const identitiesDir =
    opts.identitiesDir?.trim() || path.join(home, "identities");
  const stateDir = opts.stateDir?.trim() || path.join(home, "state");
  return {
    home: path.resolve(home),
    identitiesDir: path.resolve(identitiesDir),
    stateDir: path.resolve(stateDir),
  };
}
