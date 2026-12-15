import path from "node:path";
import type { IdentityConfig } from "./types.js";
import { pathExists, readTextFile } from "./util/fs.js";
import {
  assertNoSymlinkEscape,
  resolveWithin,
  toPosixPath,
} from "./util/paths.js";

export interface HandoffResult {
  text: string;
  source: string | null;
}

/**
 * Load handoff content. The default path is `handoff.md`; a missing file or an
 * empty (after trimming) file yields an empty handoff with no source.
 */
export function loadHandoff(
  identityDir: string,
  cfg: IdentityConfig
): HandoffResult {
  const dir = path.resolve(identityDir);
  const rel = cfg.handoff ?? "handoff.md";
  const abs = resolveWithin(dir, rel);
  assertNoSymlinkEscape(dir, abs);
  if (!pathExists(abs)) return { text: "", source: null };
  const text = readTextFile(abs).trimEnd();
  if (text === "") return { text: "", source: null };
  return { text, source: toPosixPath(path.relative(dir, abs)) };
}
