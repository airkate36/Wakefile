import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import { isValidSlug } from "./identity.js";
import { isSafeRelativePath } from "./export.js";
import { loadPersona } from "./persona.js";
import type { IdentityConfig } from "./types.js";
import {
  assertNoSymlinkEscape,
  resolveWithin,
  toPosixPath,
} from "./util/paths.js";
import { codePointLength } from "./util/text.js";
import { parseJsonText, stripBom } from "./util/fs.js";

/**
 * Persona packs (v0.4.0 / P4-D2, data layer only).
 *
 * A pack lives in `identityDir/persona-packs/<slug>/` with a UTF-8 `pack.json`
 * (schema 1) naming its `.md` blocks in assembly order. The legacy persona
 * (`persona/*.md` or `identity.persona`) is exposed as the implicit, reserved
 * `default` pack. Everything here is read-only: no state, locks or writes.
 */

export const PERSONA_PACKS_DIRNAME = "persona-packs";
export const PERSONA_PACK_MANIFEST = "pack.json";
export const PERSONA_PACK_SCHEMA = 1;
export const DEFAULT_PERSONA_PACK_SLUG = "default";
export const DEFAULT_PERSONA_PACK_NAME = "默认";
export const DEFAULT_PERSONA_PACK_DESCRIPTION =
  "legacy persona/ 或 identity.persona（隐含默认包）";

/** Parsed `pack.json`. Unknown top-level fields are ignored (forward compatible). */
export interface PersonaPackManifest {
  schema: 1;
  slug: string;
  name: string;
  description?: string;
  blocks: string[];
}

/**
 * Summary returned by `listPersonaPacks`.
 * `blocks` = manifest entries as written in `pack.json` (for `default`: the
 * legacy identity-relative sources); `sources` = resolved identity-relative
 * posix paths in assembly order.
 */
export interface PersonaPackInfo {
  slug: string;
  name: string;
  description: string;
  blocks: string[];
  sources: string[];
  isDefault: boolean;
}

/** A fully loaded pack: manifest metadata + assembled text. */
export interface PersonaPack {
  slug: string;
  name: string;
  description: string;
  isDefault: boolean;
  /** Manifest `blocks` entries in order (for `default`: the legacy sources). */
  blocks: string[];
  text: string;
  /** Unicode code-point count of `text` (`Array.from(text).length`). */
  chars: number;
  /** Resolved identity-relative posix source paths, in assembly order. */
  sources: string[];
  warnings: string[];
}

const utf8Strict = new TextDecoder("utf-8", { fatal: true });

export function decodeUtf8Strict(buf: Uint8Array, what: string): string {
  try {
    return utf8Strict.decode(buf);
  } catch {
    throw new AgentIdentityError("SCHEMA_INVALID", `${what} 不是合法 UTF-8`);
  }
}

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Validate a parsed `pack.json` against the directory name `dirSlug`.
 * Required: `schema: 1`, `slug` (valid identity slug, equal to the directory
 * name), `name` (non-blank string), `blocks` (non-empty array of non-blank
 * strings). Optional: `description` (string). Other top-level fields are
 * ignored. Empty `blocks` entries are rejected; block validity (path/extension/
 * existence/UTF-8) is checked when the pack is loaded.
 */
export function validatePersonaPackManifest(
  data: unknown,
  dirSlug: string
): PersonaPackManifest {
  const where = `persona 包 "${dirSlug}" 的 pack.json`;
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new AgentIdentityError("SCHEMA_INVALID", `${where} 必须是对象`);
  }
  const obj = data as Record<string, unknown>;
  if (obj.schema !== PERSONA_PACK_SCHEMA) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `${where} schema 必须为 ${PERSONA_PACK_SCHEMA}`
    );
  }
  if (typeof obj.slug !== "string" || obj.slug === "") {
    throw new AgentIdentityError("SCHEMA_INVALID", `${where} 缺少 slug`);
  }
  if (!isValidSlug(obj.slug)) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `${where} slug 非法: ${JSON.stringify(obj.slug)}（须匹配 [a-z0-9][a-z0-9-]{0,47}）`
    );
  }
  if (obj.slug !== dirSlug) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `${where} slug ${JSON.stringify(obj.slug)} 与目录名 "${dirSlug}" 不一致`
    );
  }
  if (typeof obj.name !== "string" || obj.name.trim() === "") {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `${where} name 必须是非空字符串`
    );
  }
  if (obj.description !== undefined && typeof obj.description !== "string") {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `${where} description 必须是字符串`
    );
  }
  if (!Array.isArray(obj.blocks) || obj.blocks.length === 0) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `${where} blocks 必须是非空字符串数组`
    );
  }
  const blocks: string[] = [];
  for (let i = 0; i < obj.blocks.length; i++) {
    const b = obj.blocks[i];
    if (typeof b !== "string" || b.trim() === "") {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `${where} blocks[${i}] 必须是非空字符串`
      );
    }
    blocks.push(b);
  }
  const manifest: PersonaPackManifest = {
    schema: 1,
    slug: obj.slug,
    name: obj.name,
    blocks,
  };
  if (typeof obj.description === "string") manifest.description = obj.description;
  return manifest;
}

function readPackManifest(
  identityDir: string,
  slug: string
): PersonaPackManifest {
  const packDir = path.join(identityDir, PERSONA_PACKS_DIRNAME, slug);
  const file = path.join(packDir, PERSONA_PACK_MANIFEST);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `persona 包 "${slug}" 缺少 ${PERSONA_PACK_MANIFEST}`
      );
    }
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `persona 包 "${slug}" 的 ${PERSONA_PACK_MANIFEST} 是符号链接`
    );
  }
  if (!lst.isFile()) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `persona 包 "${slug}" 的 ${PERSONA_PACK_MANIFEST} 不是普通文件`
    );
  }
  assertNoSymlinkEscape(identityDir, file);
  const raw = decodeUtf8Strict(
    fs.readFileSync(file),
    `persona 包 "${slug}" 的 ${PERSONA_PACK_MANIFEST}`
  );
  let data: unknown;
  try {
    data = parseJsonText(raw);
  } catch {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `persona 包 "${slug}" 的 ${PERSONA_PACK_MANIFEST} 不是合法 JSON`
    );
  }
  return validatePersonaPackManifest(data, slug);
}

/**
 * Resolve one manifest block entry to a regular `.md` file inside the pack
 * directory. Rejects anything that is not a safe relative `.md` path, any
 * `..`/absolute/drive-letter form, any symlink along the path, and missing
 * non-regular targets (errors name the pack slug).
 */
export function resolveBlockFile(
  identityDir: string,
  packDir: string,
  slug: string,
  rel: string
): { abs: string; rel: string } {
  if (!isSafeRelativePath(rel)) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `persona 包 "${slug}" 的积木路径非法: ${JSON.stringify(rel)}`
    );
  }
  const norm = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!norm.endsWith(".md")) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `persona 包 "${slug}" 的积木必须是 .md 文件: ${JSON.stringify(rel)}`
    );
  }
  const abs = resolveWithin(packDir, norm);
  const parts = norm.split("/");
  let cur = packDir;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]!);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(cur);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        throw new AgentIdentityError(
          "SCHEMA_INVALID",
          `persona 包 "${slug}" 的积木不存在: ${rel}`
        );
      }
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new AgentIdentityError(
        "PATH_OUTSIDE_IDENTITY",
        `persona 包 "${slug}" 的积木路径含符号链接: ${rel}`
      );
    }
    const last = i === parts.length - 1;
    if (!last && !lst.isDirectory()) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `persona 包 "${slug}" 的积木路径非法: ${rel}`
      );
    }
    if (last && !lst.isFile()) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `persona 包 "${slug}" 的积木不是普通文件: ${rel}`
      );
    }
  }
  // Belt and braces: the lexical containment above plus the per-component
  // lstat already rule out escapes; keep the realpath check as well.
  assertNoSymlinkEscape(identityDir, abs);
  assertNoSymlinkEscape(packDir, abs);
  return { abs, rel: norm };
}

/** Load a new-style pack from `persona-packs/<slug>/`. */
function loadNewPack(identityDir: string, slug: string): PersonaPack {
  const packDir = path.join(identityDir, PERSONA_PACKS_DIRNAME, slug);
  const manifest = readPackManifest(identityDir, slug);
  let text = "";
  const sources: string[] = [];
  for (const rel of manifest.blocks) {
    const resolved = resolveBlockFile(identityDir, packDir, slug, rel);
    const content = decodeUtf8Strict(
      fs.readFileSync(resolved.abs),
      `persona 包 "${slug}" 的积木 ${rel}`
    );
    if (text !== "") text += "\n";
    text += content;
    sources.push(toPosixPath(path.relative(identityDir, resolved.abs)));
  }
  const trimmed = text.trimEnd();
  return {
    slug: manifest.slug,
    name: manifest.name,
    description: manifest.description ?? "",
    isDefault: false,
    blocks: [...manifest.blocks],
    text: trimmed,
    chars: codePointLength(trimmed),
    sources,
    warnings: [],
  };
}

/** The implicit `default` pack: byte-for-byte the existing `loadPersona` result. */
function loadDefaultPack(
  identityDir: string,
  identity: Pick<IdentityConfig, "persona">
): PersonaPack {
  const legacy = loadPersona(identityDir, identity.persona);
  return {
    slug: DEFAULT_PERSONA_PACK_SLUG,
    name: DEFAULT_PERSONA_PACK_NAME,
    description: DEFAULT_PERSONA_PACK_DESCRIPTION,
    isDefault: true,
    blocks: [...legacy.sources],
    text: legacy.text,
    chars: codePointLength(legacy.text),
    sources: [...legacy.sources],
    warnings: [...legacy.warnings],
  };
}

/**
 * Reject a `persona-packs/default` entry: the slug is reserved for the legacy
 * persona, and a shadowing directory would make the identity ambiguous.
 */
export function assertNoReservedDefaultConflict(identityDir: string): void {
  const packsDir = getPacksDir(identityDir);
  if (packsDir === null) return;
  const conflict = path.join(packsDir, DEFAULT_PERSONA_PACK_SLUG);
  let exists = true;
  try {
    fs.lstatSync(conflict);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") exists = false;
    else throw err;
  }
  if (exists) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `persona 包 slug "${DEFAULT_PERSONA_PACK_SLUG}" 为保留名称（老身份的隐含默认包），不允许出现在 ${PERSONA_PACKS_DIRNAME}/ 下`
    );
  }
}

/**
 * Abandoned staging/swapping/deleting directory names left by
 * `persona-pack-write.ts` when a process died mid-write. They are never packs.
 */
export const PERSONA_PACK_ARTIFACT_PREFIXES = {
  identityDir: [".persona-pack-old-", ".persona-pack-tmp-", "persona-pack-tmp-"],
  packsDir: [".deleting-"],
} as const;
/** Stale artifact directories younger than this are left alone (default 24h). */
export const PERSONA_PACK_ARTIFACT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function sweepPackArtifacts(
  root: string,
  prefixes: readonly string[],
  now: number,
  maxAgeMs: number
): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(root);
  } catch {
    return removed;
  }
  for (const name of names) {
    if (!prefixes.some((p) => name.startsWith(p))) continue;
    const full = path.join(root, name);
    try {
      const st = fs.lstatSync(full);
      // Artifacts are always real directories; never follow or delete links.
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      if (now - st.mtimeMs <= maxAgeMs) continue;
      fs.rmSync(full, { recursive: true, force: true });
      removed.push(full);
    } catch {
      /* best effort: a locked/racing artifact is retried on the next call */
    }
  }
  return removed;
}

/**
 * Remove abandoned persona-pack temporary directories older than `maxAgeMs`
 * (default 24h): `.persona-pack-old-*` / `.persona-pack-tmp-*` (and legacy
 * `persona-pack-tmp-*`) under the identity directory, and `.deleting-*`
 * tombstones under `persona-packs/`. Valid packs, fresh artifacts and
 * symlinks are never touched; cleanup is best-effort, idempotent and never
 * throws. Returns the paths that were removed.
 */
export function cleanupStalePersonaPackArtifacts(
  identityDir: string,
  now: number = Date.now(),
  maxAgeMs: number = PERSONA_PACK_ARTIFACT_MAX_AGE_MS
): string[] {
  const dir = path.resolve(identityDir);
  const removed = sweepPackArtifacts(dir, PERSONA_PACK_ARTIFACT_PREFIXES.identityDir, now, maxAgeMs);
  const packsDir = path.join(dir, PERSONA_PACKS_DIRNAME);
  try {
    const st = fs.lstatSync(packsDir);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      removed.push(...sweepPackArtifacts(packsDir, PERSONA_PACK_ARTIFACT_PREFIXES.packsDir, now, maxAgeMs));
    }
  } catch {
    /* no persona-packs directory (or unreadable): nothing to clean */
  }
  return removed;
}

/**
 * Resolve the `persona-packs` directory: absent -> null; symlink or non-dir ->
 * explicit error (never silently skipped).
 */
export function getPacksDir(identityDir: string): string | null {
  const packsDir = path.join(identityDir, PERSONA_PACKS_DIRNAME);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(packsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  if (lst.isSymbolicLink()) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `${PERSONA_PACKS_DIRNAME} 是符号链接，拒绝读取`
    );
  }
  if (!lst.isDirectory()) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `${PERSONA_PACKS_DIRNAME} 不是目录`
    );
  }
  return packsDir;
}

/**
 * Load one persona pack by slug, read-only.
 *
 * - `"default"` returns exactly `loadPersona(identityDir, identity.persona)`
 *   (text, sources and warnings included).
 * - Any other slug is loaded from `persona-packs/<slug>/` in manifest order;
 *   the manifest must exist and every block must be a safe, existing `.md`
 *   regular file. Broken packs throw with the slug in the message.
 */
export function loadPersonaPack(
  identityDir: string,
  identity: Pick<IdentityConfig, "persona">,
  slug: string
): PersonaPack {
  const dir = path.resolve(identityDir);
  // `default` is reserved for the legacy persona; a directory shadowing it
  // under persona-packs/ is a conflict and must not be silently ignored by
  // ANY load (default or a new pack), otherwise the same identity would look
  // healthy through one command and broken through another.
  assertNoReservedDefaultConflict(dir);
  if (slug === DEFAULT_PERSONA_PACK_SLUG) {
    return loadDefaultPack(dir, identity);
  }
  if (!isValidSlug(slug)) {
    throw new AgentIdentityError(
      "INVALID_ARGS",
      `非法 persona 包 slug: ${JSON.stringify(slug)}（须匹配 [a-z0-9][a-z0-9-]{0,47}）`
    );
  }
  const packsDir = getPacksDir(dir);
  if (packsDir === null) {
    throw new AgentIdentityError("INVALID_ARGS", `persona 包不存在: ${slug}`);
  }
  const packDir = path.join(packsDir, slug);
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(packDir);
  } catch {
    throw new AgentIdentityError("INVALID_ARGS", `persona 包不存在: ${slug}`);
  }
  if (lst.isSymbolicLink()) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `persona 包 "${slug}" 目录是符号链接`
    );
  }
  if (!lst.isDirectory()) {
    throw new AgentIdentityError("INVALID_ARGS", `persona 包不存在: ${slug}`);
  }
  return loadNewPack(dir, slug);
}

/**
 * List persona packs: the implicit `default` first, then every
 * `persona-packs/<slug>/` sorted by slug. Every listed pack is fully loaded,
 * so a broken manifest/block fails the whole call (naming the pack slug).
 * Non-directory entries directly under `persona-packs/` are ignored; symlinked
 * entries and directories with invalid/reserved slugs are errors.
 */
export function listPersonaPacks(
  identityDir: string,
  identity: Pick<IdentityConfig, "persona">
): PersonaPackInfo[] {
  const dir = path.resolve(identityDir);
  // Opportunistic, best-effort sweep: listing packs is a natural entry point
  // and must never expose crash leftovers or fail because of them.
  cleanupStalePersonaPackArtifacts(dir);
  const def = loadDefaultPack(dir, identity);
  const out: PersonaPackInfo[] = [
    {
      slug: def.slug,
      name: def.name,
      description: def.description,
      blocks: [...def.blocks],
      sources: [...def.sources],
      isDefault: true,
    },
  ];
  const packsDir = getPacksDir(dir);
  if (packsDir === null) return out;
  const names = fs.readdirSync(packsDir).sort(byString);
  for (const name of names) {
    const full = path.join(packsDir, name);
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(full);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw err;
    }
    if (lst.isSymbolicLink()) {
      throw new AgentIdentityError(
        "PATH_OUTSIDE_IDENTITY",
        `${PERSONA_PACKS_DIRNAME} 下拒绝符号链接: ${name}`
      );
    }
    if (!lst.isDirectory()) continue;
    // Crash-left deletion tombstones are our own internal artifacts, never packs.
    if (PERSONA_PACK_ARTIFACT_PREFIXES.packsDir.some((p) => name.startsWith(p))) continue;
    if (name === DEFAULT_PERSONA_PACK_SLUG) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `persona 包 slug "${DEFAULT_PERSONA_PACK_SLUG}" 为保留名称（老身份的隐含默认包），不允许出现在 ${PERSONA_PACKS_DIRNAME}/ 下`
      );
    }
    if (!isValidSlug(name)) {
      throw new AgentIdentityError(
        "SCHEMA_INVALID",
        `${PERSONA_PACKS_DIRNAME} 下的目录名 ${JSON.stringify(name)} 不是合法 slug（须匹配 [a-z0-9][a-z0-9-]{0,47}）`
      );
    }
    const pack = loadNewPack(dir, name);
    out.push({
      slug: pack.slug,
      name: pack.name,
      description: pack.description,
      blocks: [...pack.blocks],
      sources: [...pack.sources],
      isDefault: false,
    });
  }
  return out;
}
