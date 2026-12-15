import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "../errors.js";

/**
 * Resolve a relative path strictly inside `root` and return its absolute form.
 * Rejects absolute paths and any relative path that escapes the root (`..`,
 * empty, or resolving to a sibling).
 */
export function resolveWithin(root: string, rel: string): string {
  if (path.isAbsolute(rel)) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `Absolute path not allowed: ${rel}`
    );
  }
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, rel);
  const relative = path.relative(rootAbs, abs);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `Path escapes identity directory: ${rel}`
    );
  }
  return abs;
}

/**
 * For a path that already passed lexical containment, also reject a symlink that
 * points outside the identity directory. No-op when either path does not exist.
 */
export function assertNoSymlinkEscape(root: string, target: string): void {
  let rootReal: string;
  try {
    rootReal = fs.realpathSync(root);
  } catch {
    return;
  }
  let targetReal: string;
  try {
    targetReal = fs.realpathSync(target);
  } catch {
    return;
  }
  const relative = path.relative(rootReal, targetReal);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `Path points outside the identity directory via symlink: ${target}`
    );
  }
}

/** Normalize a path to forward-slash form (for `sources` output). */
export function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}
