import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AgentIdentityError } from "./errors.js";
import { isValidSlug, loadIdentity } from "./identity.js";
import {
  DEFAULT_PERSONA_PACK_SLUG,
  PERSONA_PACKS_DIRNAME,
  PERSONA_PACK_MANIFEST,
  assertNoReservedDefaultConflict,
  decodeUtf8Strict,
  getPacksDir,
  loadPersonaPack,
  resolveBlockFile,
  type PersonaPack,
  type PersonaPackManifest,
} from "./persona-pack.js";
import type { IdentityConfig } from "./types.js";
import { codePointLength } from "./util/text.js";
import { parseJsonText, stripBom } from "./util/fs.js";

/**
 * v0.4.1 / P4-D3.2: persona pack detail read + create/update.
 *
 * Writes stage a complete pack directory inside the identity directory, swap it
 * in with renames and re-load it through `loadPersonaPack`; any failure restores
 * the previous state (no half-written files). `default` is never writable.
 */

export const PERSONA_PACK_LIMITS = {
  maxBlocks: 32,
  maxBlockChars: 50000,
  maxNameChars: 120,
  maxDescriptionChars: 500,
  maxFileNameChars: 80,
  maxPathSegments: 3,
} as const;

/** One editable block: manifest entry (`00-base.md`, `blocks/a.md`) + its text. */
export interface PersonaPackBlockContent {
  file: string;
  text: string;
}

export interface PersonaPackWriteInput {
  slug: string;
  name: string;
  description: string;
  blocks: PersonaPackBlockContent[];
}

/** Loaded pack plus the raw per-block texts (empty for the read-only default pack). */
export interface PersonaPackDetail extends PersonaPack {
  readOnly: boolean;
  blockContents: PersonaPackBlockContent[];
}

const WINDOWS_RESERVED_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function badInput(message: string): AgentIdentityError {
  return new AgentIdentityError("INVALID_ARGS", message);
}

/** ASCII-slugify a display name for a pack slug; null when nothing usable survives. */
function slugifyPackName(name: string): string | null {
  const slug = name
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (slug === "" || !isValidSlug(slug)) return null;
  return slug;
}

/**
 * Generate a machine slug for a new pack: name-derived ASCII when possible,
 * else `pack-<8hex>`; a numeric suffix is appended until it is unique among
 * `taken` (and never the reserved `default`).
 */
export function generatePackSlug(name: string, taken: ReadonlySet<string>): string {
  const derived = slugifyPackName(name);
  const base = (derived ?? `pack-${randomBytes(4).toString("hex")}`).slice(0, 44);
  let slug = base;
  let i = 2;
  while (taken.has(slug) || slug === DEFAULT_PERSONA_PACK_SLUG) {
    slug = `${base}-${i}`;
    i++;
  }
  return slug;
}

/** Names of existing pack directories (slugs) under `packsDir`, if any. */
function existingPackSlugs(packsDir: string): Set<string> {
  const taken = new Set<string>();
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(packsDir, { withFileTypes: true });
  } catch {
    return taken;
  }
  for (const ent of entries) {
    if (ent.isDirectory() && !ent.name.startsWith(".")) taken.add(ent.name);
  }
  return taken;
}

function validateBlockFileName(file: unknown, index: number): string {
  const where = `blocks[${index}].file`;
  if (typeof file !== "string" || file.trim() === "") {
    throw badInput(`${where} 必须是非空字符串`);
  }
  if (file !== file.trim()) {
    throw badInput(`${where} 首尾不得有空白: ${JSON.stringify(file)}`);
  }
  if (file.includes("\\") || file.startsWith("/") || /^[a-zA-Z]:/.test(file)) {
    throw badInput(`${where} 必须是相对路径且使用 / 分隔: ${JSON.stringify(file)}`);
  }
  const parts = file.split("/");
  if (parts.length > PERSONA_PACK_LIMITS.maxPathSegments) {
    throw badInput(`${where} 路径层级过深: ${JSON.stringify(file)}`);
  }
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i]!;
    const last = i === parts.length - 1;
    if (seg === "" || seg === "." || seg === "..") {
      throw badInput(`${where} 路径非法: ${JSON.stringify(file)}`);
    }
    if (seg.length > PERSONA_PACK_LIMITS.maxFileNameChars) {
      throw badInput(`${where} 文件名过长: ${JSON.stringify(file)}`);
    }
    if (/[<>:"|?*\x00-\x1f]/.test(seg) || seg.startsWith(".") || /[. ]$/.test(seg)) {
      throw badInput(`${where} 含非法字符或以点/空格结尾: ${JSON.stringify(file)}`);
    }
    const stem = seg.replace(/\.[^.]*$/, "");
    if (WINDOWS_RESERVED_NAME.test(stem) || WINDOWS_RESERVED_NAME.test(seg)) {
      throw badInput(`${where} 是系统保留名: ${JSON.stringify(file)}`);
    }
    if (last) {
      if (!seg.endsWith(".md") || seg === ".md") {
        throw badInput(`${where} 必须是 .md 文件: ${JSON.stringify(file)}`);
      }
    } else if (seg.toLowerCase().endsWith(".md")) {
      throw badInput(`${where} 目录名不得以 .md 结尾: ${JSON.stringify(file)}`);
    }
  }
  return file;
}

function validateBlockText(text: unknown, file: string): string {
  if (typeof text !== "string") throw badInput(`积木 ${file} 的正文必须是字符串`);
  if (text.includes("\0")) throw badInput(`积木 ${file} 的正文含 NUL 字符`);
  if (Buffer.from(text, "utf8").toString("utf8") !== text) {
    throw badInput(`积木 ${file} 的正文不是合法 UTF-8（含孤立代理字符）`);
  }
  if (codePointLength(text) > PERSONA_PACK_LIMITS.maxBlockChars) {
    throw badInput(`积木 ${file} 的正文超过 ${PERSONA_PACK_LIMITS.maxBlockChars} 字`);
  }
  return text;
}

/** Validate and normalize write input (name/description trimmed). Pure. */
export function validatePersonaPackWriteInput(input: unknown): PersonaPackWriteInput {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    throw badInput("persona 包输入必须是对象");
  }
  const obj = input as Record<string, unknown>;
  // v0.4.3: slug is an internal machine id, never user-facing. On create the
  // Client omits it and the write layer generates one; on update it must still
  // be present (it locates the pack to edit). Empty/absent => generate.
  let slug = "";
  if (obj.slug !== undefined && obj.slug !== null && obj.slug !== "") {
    if (typeof obj.slug !== "string") throw badInput("slug 必须是字符串");
    if (obj.slug === DEFAULT_PERSONA_PACK_SLUG) {
      throw badInput(`slug "${DEFAULT_PERSONA_PACK_SLUG}" 为保留名称，不能新建或修改`);
    }
    if (!isValidSlug(obj.slug)) {
      throw badInput(
        `非法 persona 包 slug: ${JSON.stringify(obj.slug)}（须匹配 [a-z0-9][a-z0-9-]{0,47}）`
      );
    }
    slug = obj.slug;
  }
  if (typeof obj.name !== "string" || obj.name.trim() === "") {
    throw badInput("name 必须是非空字符串");
  }
  const name = obj.name.trim();
  if (name.length > PERSONA_PACK_LIMITS.maxNameChars) {
    throw badInput(`name 最长 ${PERSONA_PACK_LIMITS.maxNameChars} 字`);
  }
  let description = "";
  if (obj.description !== undefined && obj.description !== null) {
    if (typeof obj.description !== "string") throw badInput("description 必须是字符串");
    description = obj.description.trim();
    if (description.length > PERSONA_PACK_LIMITS.maxDescriptionChars) {
      throw badInput(`description 最长 ${PERSONA_PACK_LIMITS.maxDescriptionChars} 字`);
    }
  }
  if (!Array.isArray(obj.blocks) || obj.blocks.length === 0) {
    throw badInput("blocks 必须是至少 1 块的数组");
  }
  if (obj.blocks.length > PERSONA_PACK_LIMITS.maxBlocks) {
    throw badInput(`积木最多 ${PERSONA_PACK_LIMITS.maxBlocks} 块`);
  }
  const seen = new Set<string>();
  const blocks: PersonaPackBlockContent[] = [];
  for (let i = 0; i < obj.blocks.length; i++) {
    const b = obj.blocks[i] as unknown;
    if (typeof b !== "object" || b === null || Array.isArray(b)) {
      throw badInput(`blocks[${i}] 必须是 {file,text} 对象`);
    }
    const rec = b as Record<string, unknown>;
    const file = validateBlockFileName(rec.file, i);
    const key = file.toLowerCase();
    if (seen.has(key)) throw badInput(`积木文件名重复: ${JSON.stringify(file)}`);
    seen.add(key);
    blocks.push({ file, text: validateBlockText(rec.text, file) });
  }
  // A file may not also be the directory of another block ("a/b.md" + "a").
  for (const k of seen) {
    const parts = k.split("/");
    for (let i = 1; i < parts.length; i++) {
      if (seen.has(parts.slice(0, i).join("/"))) {
        throw badInput(`积木路径冲突: ${JSON.stringify(k)}`);
      }
    }
  }
  return { slug, name, description, blocks };
}

function rmQuiet(p: string): void {
  try {
    fs.rmSync(p, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

function ioError(what: string, err: unknown): AgentIdentityError {
  if (err instanceof AgentIdentityError) return err;
  return new AgentIdentityError(
    "STATE_IO_ERROR",
    `${what}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`
  );
}

function tempName(kind: string): string {
  return `.persona-pack-${kind}-${randomBytes(6).toString("hex")}`;
}

/** Write a complete pack directory (pack.json + blocks) into a fresh temp dir inside identityDir. */
function stagePackDir(identityDir: string, input: PersonaPackWriteInput): string {
  const tmp = path.join(identityDir, tempName("tmp"));
  try {
    fs.mkdirSync(tmp);
    for (const block of input.blocks) {
      const abs = path.join(tmp, ...block.file.split("/"));
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, block.text, { encoding: "utf8", flag: "wx" });
    }
    const manifest: PersonaPackManifest = {
      schema: 1,
      slug: input.slug,
      name: input.name,
      blocks: input.blocks.map((b) => b.file),
    };
    if (input.description !== "") manifest.description = input.description;
    fs.writeFileSync(
      path.join(tmp, PERSONA_PACK_MANIFEST),
      JSON.stringify(manifest, null, 2) + "\n",
      { encoding: "utf8", flag: "wx" }
    );
  } catch (err) {
    rmQuiet(tmp);
    throw ioError("写入 persona 包失败", err);
  }
  return tmp;
}

function assertIdentityDir(dir: string): void {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(dir);
  } catch {
    throw new AgentIdentityError("IDENTITY_NOT_FOUND", "身份目录不存在");
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", "身份目录不是普通目录");
  }
}

function lstatOrNull(p: string): fs.Stats | null {
  try {
    return fs.lstatSync(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw ioError("检查 persona 包失败", err);
  }
}

/**
 * Create a new custom pack `persona-packs/<slug>/`. Errors: `INVALID_ARGS`
 * (bad input / reserved slug), `PERSONA_PACK_EXISTS`, `PATH_OUTSIDE_IDENTITY`,
 * `STATE_IO_ERROR`. On any failure the identity directory is left unchanged.
 */
export function createPersonaPack(
  identityDir: string,
  identity: Pick<IdentityConfig, "persona">,
  rawInput: unknown
): PersonaPack {
  const validated = validatePersonaPackWriteInput(rawInput);
  const dir = path.resolve(identityDir);
  assertIdentityDir(dir);
  assertNoReservedDefaultConflict(dir);
  const existingPacksDir = getPacksDir(dir);
  const packsDir = existingPacksDir ?? path.join(dir, PERSONA_PACKS_DIRNAME);
  // v0.4.3: slug is a machine id — when the Client omits it, derive one from
  // the name and make it unique among existing packs (and never `default`).
  const slug =
    validated.slug === "" ? generatePackSlug(validated.name, existingPackSlugs(packsDir)) : validated.slug;
  const input: PersonaPackWriteInput = { ...validated, slug };
  const dest = path.join(packsDir, slug);
  if (lstatOrNull(dest) !== null) {
    throw new AgentIdentityError("PERSONA_PACK_EXISTS", `persona 包已存在: ${slug}`);
  }
  const tmp = stagePackDir(dir, input);
  let createdPacksDir = false;
  const undoPacksDir = (): void => {
    if (!createdPacksDir) return;
    try {
      fs.rmdirSync(packsDir);
    } catch {
      /* not empty or gone */
    }
  };
  try {
    if (existingPacksDir === null) {
      fs.mkdirSync(packsDir);
      createdPacksDir = true;
    }
    fs.renameSync(tmp, dest);
  } catch (err) {
    rmQuiet(tmp);
    undoPacksDir();
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "EEXIST" || code === "ENOTEMPTY") {
      throw new AgentIdentityError("PERSONA_PACK_EXISTS", `persona 包已存在: ${slug}`);
    }
    throw ioError("创建 persona 包失败", err);
  }
  try {
    return loadPersonaPack(dir, identity, slug);
  } catch (err) {
    rmQuiet(dest);
    undoPacksDir();
    throw err;
  }
}

/**
 * Replace an existing custom pack's manifest and blocks. Errors as above plus
 * `PERSONA_PACK_NOT_FOUND` and `PERSONA_PACK_IN_USE` (the pack is still the
 * effective `persona_pack` of a session lock or a pending selection). The
 * original directory is restored if the swap or the post-write
 * `loadPersonaPack` check fails. Session locks are not touched.
 */
export function updatePersonaPack(
  stateDir: string,
  identityDir: string,
  identity: Pick<IdentityConfig, "persona">,
  rawInput: unknown
): PersonaPack {
  const input = validatePersonaPackWriteInput(rawInput);
  if (input.slug === "") {
    throw new AgentIdentityError("INVALID_ARGS", "updatePersonaPack 需要 slug 定位要更新的包");
  }
  const dir = path.resolve(identityDir);
  assertIdentityDir(dir);
  assertNoReservedDefaultConflict(dir);
  const packsDir = getPacksDir(dir);
  const dest = packsDir === null ? null : path.join(packsDir, input.slug);
  const lst = dest === null ? null : lstatOrNull(dest);
  if (lst !== null && lst.isSymbolicLink()) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `persona 包 "${input.slug}" 目录是符号链接`
    );
  }
  if (dest === null || lst === null || !lst.isDirectory()) {
    throw new AgentIdentityError("PERSONA_PACK_NOT_FOUND", `persona 包不存在: ${input.slug}`);
  }
  // Refuse to mutate a pack that locked sessions or pending selections still
  // point at: editing it would silently change their effective persona. The
  // reference scan fails closed on unreadable/corrupt state, before any write.
  const refs = countPackReferences(stateDir, input.slug, loadIdentity(dir));
  if (refs > 0) {
    throw new AgentIdentityError(
      "PERSONA_PACK_IN_USE",
      `有 ${refs} 个会话正在使用该人格包，请先切换后再编辑`
    );
  }
  const tmp = stagePackDir(dir, input);
  const old = path.join(dir, tempName("old"));
  try {
    fs.renameSync(dest, old);
  } catch (err) {
    rmQuiet(tmp);
    throw ioError("替换 persona 包失败", err);
  }
  const restore = (): void => {
    try {
      fs.renameSync(old, dest);
    } catch {
      /* leave the .persona-pack-old-* dir for manual recovery */
    }
  };
  try {
    fs.renameSync(tmp, dest);
  } catch (err) {
    rmQuiet(tmp);
    restore();
    throw ioError("替换 persona 包失败", err);
  }
  let loaded: PersonaPack;
  try {
    loaded = loadPersonaPack(dir, identity, input.slug);
  } catch (err) {
    rmQuiet(dest);
    restore();
    throw err;
  }
  rmQuiet(old);
  return loaded;
}

/**
 * Detail for editors: loaded metadata/text plus the raw text of each manifest
 * block (empty list and `readOnly: true` for the `default` pack).
 */
export function getPersonaPackDetail(
  identityDir: string,
  identity: Pick<IdentityConfig, "persona">,
  slug: string
): PersonaPackDetail {
  const dir = path.resolve(identityDir);
  const pack = loadPersonaPack(dir, identity, slug);
  const blockContents: PersonaPackBlockContent[] = [];
  if (!pack.isDefault) {
    const packDir = path.join(dir, PERSONA_PACKS_DIRNAME, slug);
    for (const rel of pack.blocks) {
      const resolved = resolveBlockFile(dir, packDir, slug, rel);
      blockContents.push({
        file: resolved.rel,
        text: decodeUtf8Strict(
          fs.readFileSync(resolved.abs),
          `persona 包 "${slug}" 的积木 ${rel}`
        ),
      });
    }
  }
  return { ...pack, readOnly: pack.isDefault, blockContents };
}

/**
 * Count session locks + pending records whose effective `persona_pack` is
 * `slug` AND that belong to this identity (`owner.id` / `owner.uid`). Pack
 * slugs are per-identity namespaces: identity B's `concise` is a different
 * pack from identity A's `concise`, so a reference in a record bound to
 * another identity must not block editing/deleting this one. Records that
 * carry no identity binding at all (legacy/hand-written) still count — fail
 * closed, since we cannot prove they are someone else's.
 */
function countPackReferences(
  stateDir: string,
  slug: string,
  owner: { id: string; uid: string }
): number {
  let count = 0;
  for (const sub of ["sessions", "pending"] as const) {
    const dir = path.join(stateDir, sub);
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") continue;
      throw ioError(`Cannot scan ${sub} (please retry)`, err);
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const p = path.join(dir, name);
      let raw: string;
      try {
        raw = fs.readFileSync(p, "utf8");
      } catch (err) {
        throw ioError(`Cannot read ${p} (please retry)`, err);
      }
      let data: unknown;
      try {
        data = parseJsonText(raw);
      } catch (err) {
        // Fail closed: a corrupt state record may still be using this pack.
        throw ioError("扫描 persona 包引用失败", err);
      }
      if (data === null || typeof data !== "object" || Array.isArray(data)) continue;
      const rec = data as Record<string, unknown>;
      if (rec["persona_pack"] !== slug) continue;
      const recId = typeof rec["identity_id"] === "string" && rec["identity_id"] !== "" ? rec["identity_id"] : null;
      const recUid = typeof rec["identity_uid"] === "string" && rec["identity_uid"] !== "" ? rec["identity_uid"] : null;
      if (recId === null && recUid === null) {
        count++;
        continue;
      }
      if (recId === owner.id || recUid === owner.uid) count++;
    }
  }
  return count;
}

/**
 * P4-D3.4: delete a custom pack directory. Refuses `default`, a bad slug, a
 * missing pack, a symlink, and any pack still referenced as the effective
 * `persona_pack` of a session lock or pending record (`PERSONA_PACK_IN_USE`).
 * Cross-identity protection is enforced by the RPC layer (`resolvePackIdentity`).
 */
export function deletePersonaPack(
  stateDir: string,
  identityDir: string,
  identity: Pick<IdentityConfig, "persona">,
  slug: string
): void {
  if (slug === DEFAULT_PERSONA_PACK_SLUG) {
    throw new AgentIdentityError("PERSONA_PACK_IN_USE", "默认人格包不可删除");
  }
  if (!isValidSlug(slug)) {
    throw badInput(`非法 persona 包 slug: ${JSON.stringify(slug)}（须匹配 [a-z0-9][a-z0-9-]{0,47}）`);
  }
  const dir = path.resolve(identityDir);
  assertIdentityDir(dir);
  const packsDir = getPacksDir(dir);
  const dest = packsDir === null ? null : path.join(packsDir, slug);
  const lst = dest === null ? null : lstatOrNull(dest);
  if (lst !== null && lst.isSymbolicLink()) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `persona 包 "${slug}" 目录是符号链接`
    );
  }
  if (dest === null || lst === null || !lst.isDirectory()) {
    throw new AgentIdentityError("PERSONA_PACK_NOT_FOUND", `persona 包不存在: ${slug}`);
  }
  const refs = countPackReferences(stateDir, slug, loadIdentity(dir));
  if (refs > 0) {
    throw new AgentIdentityError(
      "PERSONA_PACK_IN_USE",
      `有 ${refs} 个会话正在使用该人格包，请先切换后再删除`
    );
  }
  // Move the complete pack out of the visible slug namespace first. Directory
  // rename is atomic on the same volume; a crash afterwards can only leave an
  // invalid `.deleting-*` tombstone (never listed as a pack), not a half pack
  // that could later be mistaken for a valid one.
  const tomb = path.join(packsDir!, `.deleting-${slug}-${randomBytes(6).toString("hex")}`);
  try {
    fs.renameSync(dest, tomb);
  } catch (err) {
    throw ioError("删除 persona 包失败", err);
  }
  try {
    fs.rmSync(tomb, { recursive: true, force: true });
  } catch {
    /* best effort: tombstones are hidden and cleaned up on a later delete */
  }
}
