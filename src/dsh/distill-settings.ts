import fs from "node:fs";
import path from "node:path";
import { writeTextFileAtomic } from "../util/fs.js";
import { DISTILL_KINDS, type DistillKind } from "./distill.js";

/**
 * v1.2.2 runtime override for automatic candidate distillation.
 *
 * The Host plugin config (`config.distill`) sets the initial values; the
 * Client's 「候选整理」 tool persists a small override file in the plugin
 * stateDir so the auto switch and the "整理哪些内容" choices survive restarts
 * without rewriting the Host config. `loadDistillOverride` returns null when
 * the file is absent or invalid, falling back to `config.distill`.
 */

export const DISTILL_OVERRIDE_FILENAME = "distill-override.json";

export interface DistillOverride {
  /** Automatic distillation on/off. Matches `DistillConfig["mode"]`. */
  mode: "off" | "idle";
  /** Kinds the automatic pass is allowed to produce (order preserved, deduped). */
  kinds: DistillKind[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize an override payload; returns null when it cannot be valid. */
export function normalizeDistillOverride(
  mode: unknown,
  kinds: unknown
): DistillOverride | null {
  if (mode !== "off" && mode !== "idle") return null;
  if (!Array.isArray(kinds) || kinds.length === 0) return null;
  const valid: DistillKind[] = [];
  for (const entry of kinds) {
    if (typeof entry !== "string") return null;
    if (!DISTILL_KINDS.includes(entry as DistillKind)) return null;
    if (!valid.includes(entry as DistillKind)) valid.push(entry as DistillKind);
  }
  if (valid.length === 0) return null;
  return { mode, kinds: valid };
}

export function distillOverridePath(stateDir: string): string {
  return path.join(path.resolve(stateDir), DISTILL_OVERRIDE_FILENAME);
}

/** Load and validate the persisted override; null when absent or invalid. */
export function loadDistillOverride(stateDir: string): DistillOverride | null {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(distillOverridePath(stateDir), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(raw)) return null;
  return normalizeDistillOverride(raw["mode"], raw["kinds"]);
}

/** Atomically persist the override into the stateDir. */
export function saveDistillOverride(stateDir: string, override: DistillOverride): void {
  writeTextFileAtomic(
    distillOverridePath(stateDir),
    `${JSON.stringify(override, null, 2)}\n`
  );
}
