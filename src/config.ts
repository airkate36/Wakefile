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

/**
 * Resolve the identity root directory.
 *
 * Priority:
 *   1. `WAKEFILE_HOME` (canonical env)
 *   2. `AGENT_IDENTITY_HOME` (legacy env, still honored)
 *   3. `~/.wakefile` (new default) — but if it does not exist while the legacy
 *      `~/.agent-identity` does, fall back to the legacy directory so existing
 *      identities are never orphaned.
 */
export function resolveHome(
  env: Record<string, string | undefined> = process.env
): string {
  const explicit =
    (env["WAKEFILE_HOME"] ?? "").trim() ||
    (env["AGENT_IDENTITY_HOME"] ?? "").trim();
  if (explicit) return explicit;

  const newDefault = path.join(os.homedir(), ".wakefile");
  const legacyDefault = path.join(os.homedir(), ".agent-identity");
  if (!fs.existsSync(newDefault) && fs.existsSync(legacyDefault)) {
    return legacyDefault;
  }
  return newDefault;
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
