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
 * Resolve the identity root and its subdirectories.
 *
 * - `home`        = `AGENT_IDENTITY_HOME` or `~/.agent-identity`
 * - `identitiesDir` = `<home>/identities` (override with `--identities-dir`)
 * - `stateDir`      = `<home>/state`       (override with `--state-dir`)
 */
export function resolvePaths(opts: ResolvePathsOptions = {}): ResolvedPaths {
  const env = opts.env ?? process.env;
  const home =
    (env["AGENT_IDENTITY_HOME"] ?? "").trim() ||
    path.join(os.homedir(), ".agent-identity");
  const identitiesDir =
    opts.identitiesDir?.trim() || path.join(home, "identities");
  const stateDir = opts.stateDir?.trim() || path.join(home, "state");
  return {
    home: path.resolve(home),
    identitiesDir: path.resolve(identitiesDir),
    stateDir: path.resolve(stateDir),
  };
}
