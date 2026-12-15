import { readFileSync } from "node:fs";

function readPackageVersion(): string {
  const raw = readFileSync(new URL("../../package.json", import.meta.url), "utf8");
  const pkg = JSON.parse(raw) as { version?: unknown };
  if (typeof pkg.version !== "string" || pkg.version.trim() === "") {
    throw new Error("package.json is missing a version");
  }
  return pkg.version;
}

/**
 * Single source of truth for the version reported by `agent-id --version` and
 * by the MCP clientInfo sent during initialize. Compiled code lives in
 * dist/src/version.js, so `../../package.json` is the repository package.json.
 */
export const VERSION: string = readPackageVersion();
