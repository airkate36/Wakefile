import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { AgentIdentityError } from "./errors.js";
import { DEFINITION_HISTORY_FILENAME } from "./definition.js";
import { parseJsonText, stripBom } from "./util/fs.js";
import { resolveHome } from "./config.js";

/**
 * Minimal path resolution shared by T3's export/import/trust.
 * Delegates to `config.ts`'s `resolveHome` so the WAKEFILE_HOME /
 * AGENT_IDENTITY_HOME precedence and legacy-dir fallback stay consistent.
 */

export type Env = Record<string, string | undefined>;

export interface ManifestFile {
  path: string;
  sha256: string;
  bytes: number;
}

export interface ExportManifest {
  schema: 1;
  identity_uid: string;
  identity_id: string;
  created_at: string;
  files: ManifestFile[];
}

export interface MinimalIdentity {
  schema: number;
  uid: string;
  id: string;
  name: string;
  description?: string;
  persona?: string[];
  handoff?: string;
  wake?: string;
  providers?: string;
  created_at?: string;
  [key: string]: unknown;
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;

// Top-level namespaces that never travel in an export package.
const EXCLUDED_TOP = new Set(["memory", "state", "skills", ".git", "node_modules"]);

// Fixed, always-allowed identity files (relative, forward slashes).
const FIXED_FILES = [
  "identity.json",
  "handoff.md",
  "wake.json",
  "providers.json",
  DEFINITION_HISTORY_FILENAME,
];

export function identityHome(env: Env = process.env): string {
  return resolveHome(env);
}

export function identitiesRoot(env: Env = process.env): string {
  return join(identityHome(env), "identities");
}

export function validateSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new AgentIdentityError(
      "SCHEMA_INVALID",
      `非法 id: ${JSON.stringify(slug)}（须匹配 [a-z0-9][a-z0-9-]{0,47}）`
    );
  }
}

export function isWithin(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Normalize a manifest path to forward slashes and reject anything unsafe:
 * absolute paths, drive letters, `..`, `.`, empty segments, or leading `./`.
 */
export function isSafeRelativePath(p: unknown): p is string {
  if (typeof p !== "string" || p.length === 0) return false;
  let s = p.replace(/\\/g, "/");
  if (s.startsWith("/")) return false;
  if (/^[a-zA-Z]:/.test(s)) return false;
  while (s.startsWith("./")) s = s.slice(2);
  if (s.endsWith("/")) s = s.slice(0, -1);
  if (s === "" || s === "." || s === "..") return false;
  const parts = s.split("/");
  for (const part of parts) {
    if (part === "" || part === "." || part === "..") return false;
  }
  return true;
}

/** Reject paths whose first segment is an excluded namespace or a hidden entry. */
export function isExcludedPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  const top = norm.split("/")[0] ?? "";
  return EXCLUDED_TOP.has(top) || top.startsWith(".");
}

/**
 * Base whitelist: fixed identity files plus anything under `persona/` (legacy
 * persona blocks) or `persona-packs/` (v0.4.0 named persona packs: each pack's
 * `pack.json` + `.md` blocks). Paths are still subject to `isSafeRelativePath`
 * and the no-symlink checks on both export and import.
 */
export function isAllowedIdentityPath(rel: string): boolean {
  const norm = rel.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (FIXED_FILES.includes(norm)) return true;
  if (norm === "persona" || norm.startsWith("persona/")) return true;
  if (norm === "persona-packs" || norm.startsWith("persona-packs/")) return true;
  if (norm === "soul" || norm.startsWith("soul/")) return true;
  return false;
}

export function referencedFiles(id: MinimalIdentity): string[] {
  const out: string[] = [];
  for (const key of ["handoff", "wake", "providers"] as const) {
    const v = id[key];
    if (typeof v === "string" && v.trim() !== "") out.push(v);
  }
  if (Array.isArray(id.persona)) {
    for (const p of id.persona) {
      if (typeof p === "string" && p.trim() !== "") out.push(p);
    }
  }
  return out;
}

/** Compute the full allowed-path set (base whitelist + files referenced by identity.json). */
export function computeAllowedRelPaths(id: MinimalIdentity): Set<string> {
  const allowed = new Set<string>(FIXED_FILES);
  for (const rel of referencedFiles(id)) {
    if (!isSafeRelativePath(rel)) {
      throw new AgentIdentityError(
        "PATH_OUTSIDE_IDENTITY",
        `identity.json 引用非法路径: ${JSON.stringify(rel)}`
      );
    }
    if (isExcludedPath(rel)) {
      throw new AgentIdentityError(
        "PATH_OUTSIDE_IDENTITY",
        `identity.json 引用不允许的路径: ${JSON.stringify(rel)}`
      );
    }
    allowed.add(rel.replace(/\\/g, "/").replace(/^\.\/+/, ""));
  }
  return allowed;
}

export function resolveIdentityDir(idOrPath: string, env: Env = process.env): string {
  const looksLikePath =
    isAbsolute(idOrPath) ||
    idOrPath.includes("/") ||
    idOrPath.includes("\\") ||
    idOrPath === "." ||
    idOrPath === "..";
  let candidate: string;
  if (looksLikePath) {
    candidate = idOrPath;
  } else {
    const bySlug = join(identitiesRoot(env), idOrPath);
    candidate = existsSync(bySlug) ? bySlug : idOrPath;
  }
  if (!existsSync(candidate)) {
    throw new AgentIdentityError("IDENTITY_MISSING", `身份不存在: ${idOrPath}`);
  }
  const real = realpathSync(candidate);
  if (!statSync(real).isDirectory()) {
    throw new AgentIdentityError("IDENTITY_MISSING", `身份路径不是目录: ${idOrPath}`);
  }
  if (!existsSync(join(real, "identity.json"))) {
    throw new AgentIdentityError("IDENTITY_MISSING", `身份目录缺少 identity.json: ${idOrPath}`);
  }
  return real;
}

export function parseIdentityJson(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseJsonText(raw);
  } catch {
    throw new AgentIdentityError("SCHEMA_INVALID", "identity.json 不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AgentIdentityError("SCHEMA_INVALID", "identity.json 必须是对象");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== 1) {
    throw new AgentIdentityError("SCHEMA_INVALID", "identity.json schema 必须为 1");
  }
  if (typeof obj.uid !== "string" || obj.uid === "") {
    throw new AgentIdentityError("SCHEMA_INVALID", "identity.json 缺少 uid");
  }
  if (typeof obj.id !== "string" || obj.id === "") {
    throw new AgentIdentityError("SCHEMA_INVALID", "identity.json 缺少 id");
  }
  if (typeof obj.name !== "string" || obj.name === "") {
    throw new AgentIdentityError("SCHEMA_INVALID", "identity.json 缺少 name");
  }
  return obj;
}

export function readIdentityJson(dir: string): MinimalIdentity {
  const file = join(dir, "identity.json");
  let raw: string;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    throw new AgentIdentityError("IDENTITY_MISSING", `无法读取 identity.json: ${file}`);
  }
  return parseIdentityJson(raw) as MinimalIdentity;
}

/**
 * Validate a providers.json payload's shape — the same checks `import` runs
 * before rewriting providers: valid JSON, root object, an optional `providers`
 * object whose entries are objects. Returns the parsed object so callers can
 * also mutate it. Throws SCHEMA_INVALID on any violation.
 */
export function validateProvidersJson(raw: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = parseJsonText(raw);
  } catch {
    throw new AgentIdentityError("SCHEMA_INVALID", "providers.json 不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AgentIdentityError("SCHEMA_INVALID", "providers.json 必须是对象");
  }
  const obj = parsed as Record<string, unknown>;
  const providers = obj.providers;
  if (providers !== undefined) {
    if (typeof providers !== "object" || providers === null || Array.isArray(providers)) {
      throw new AgentIdentityError("SCHEMA_INVALID", "providers 必须是对象");
    }
    for (const [name, cfg] of Object.entries(providers as Record<string, unknown>)) {
      if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) {
        throw new AgentIdentityError("SCHEMA_INVALID", `provider 配置非法: ${name}`);
      }
    }
  }
  return obj;
}

export function hashFile(abs: string): { sha256: string; bytes: number } {
  const buf = readFileSync(abs);
  return { sha256: createHash("sha256").update(buf).digest("hex"), bytes: buf.length };
}

/** Resolve a file referenced by identity.json to an absolute path inside the identity dir. */
function resolveReferencedFile(identityDir: string, rel: string): string {
  if (!isSafeRelativePath(rel)) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `identity.json 引用非法路径: ${JSON.stringify(rel)}`
    );
  }
  if (isExcludedPath(rel)) {
    throw new AgentIdentityError(
      "PATH_OUTSIDE_IDENTITY",
      `identity.json 引用不允许的路径: ${JSON.stringify(rel)}`
    );
  }
  const abs = join(identityDir, ...rel.replace(/\\/g, "/").split("/"));
  if (!existsSync(abs)) return abs;
  const real = realpathSync(abs);
  if (!isWithin(identityDir, real)) {
    throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `路径越界: ${JSON.stringify(rel)}`);
  }
  return real;
}

function walkRegularFiles(dir: string, seen: Set<string> = new Set<string>()): string[] {
  const real = realpathSync(dir);
  if (seen.has(real)) return [];
  seen.add(real);
  const out: string[] = [];
  const names = readdirSync(dir).sort();
  for (const name of names) {
    const full = join(dir, name);
    const lst = lstatSync(full);
    if (lst.isSymbolicLink()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝符号链接: ${full}`);
    }
    if (lst.isDirectory()) {
      out.push(...walkRegularFiles(full, seen));
    } else if (lst.isFile()) {
      out.push(full);
    } else {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝非普通文件: ${full}`);
    }
  }
  return out;
}

export function collectExportFiles(identityDir: string, id: MinimalIdentity): string[] {
  const set = new Set<string>();
  set.add(join(identityDir, "identity.json"));

  const personaDir = join(identityDir, "persona");
  if (existsSync(personaDir)) {
    const st = lstatSync(personaDir);
    if (st.isSymbolicLink()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝符号链接: ${personaDir}`);
    }
    if (!st.isDirectory()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `persona 不是目录: ${personaDir}`);
    }
    for (const f of walkRegularFiles(personaDir)) set.add(f);
  }

  // v0.4.0 persona packs: export every regular file under `persona-packs/`
  // (all pack dirs, their pack.json and .md blocks), refusing symlinks.
  const packsDir = join(identityDir, "persona-packs");
  if (existsSync(packsDir)) {
    const st = lstatSync(packsDir);
    if (st.isSymbolicLink()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝符号链接: ${packsDir}`);
    }
    if (!st.isDirectory()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `persona-packs 不是目录: ${packsDir}`);
    }
    for (const f of walkRegularFiles(packsDir)) set.add(f);
  }

  // v1.4.0 soul: export only the versioned state files plus legacy soul/*.md
  // evidence. The lock file and any staged .tmp files never travel; nested
  // directories under soul/ are not walked, so no executable directory opens.
  const soulDir = join(identityDir, "soul");
  if (existsSync(soulDir)) {
    const st = lstatSync(soulDir);
    if (st.isSymbolicLink()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝符号链接: ${soulDir}`);
    }
    if (!st.isDirectory()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `soul 不是目录: ${soulDir}`);
    }
    for (const name of ["active.json", "history.jsonl"]) {
      const abs = join(soulDir, name);
      if (!existsSync(abs)) continue;
      if (lstatSync(abs).isSymbolicLink()) {
        throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝符号链接: ${abs}`);
      }
      if (!lstatSync(abs).isFile()) {
        throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝非普通文件: ${abs}`);
      }
      set.add(abs);
    }
    for (const name of readdirSync(soulDir).sort()) {
      if (!name.endsWith(".md")) continue;
      const abs = join(soulDir, name);
      if (lstatSync(abs).isSymbolicLink()) {
        throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝符号链接: ${abs}`);
      }
      if (!lstatSync(abs).isFile()) {
        throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝非普通文件: ${abs}`);
      }
      set.add(abs);
    }
  }

  for (const name of [
    "handoff.md",
    "wake.json",
    "providers.json",
    DEFINITION_HISTORY_FILENAME,
  ]) {
    const abs = join(identityDir, name);
    if (!existsSync(abs)) continue;
    if (lstatSync(abs).isSymbolicLink()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝符号链接: ${abs}`);
    }
    if (!lstatSync(abs).isFile()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `导出拒绝非普通文件: ${abs}`);
    }
    set.add(abs);
  }

  for (const rel of referencedFiles(id)) {
    const abs = resolveReferencedFile(identityDir, rel);
    if (existsSync(abs)) set.add(abs);
  }

  return [...set].sort();
}

export interface ExportOptions {
  outDir?: string;
  env?: Env;
}

export interface ExportResult {
  packageDir: string;
  manifestPath: string;
  manifest: ExportManifest;
  fileCount: number;
}

export function exportIdentity(idOrPath: string, opts: ExportOptions = {}): ExportResult {
  const env = opts.env ?? process.env;
  const identityDir = resolveIdentityDir(idOrPath, env);
  const id = readIdentityJson(identityDir);
  validateSlug(id.id);

  // 导出前校验 providers.json（与 import 同一套校验），坏 schema 在任何文件
  // 写出前失败，不留下可误导的半成品导出包。
  const providersPath = join(identityDir, "providers.json");
  if (existsSync(providersPath)) {
    validateProvidersJson(readFileSync(providersPath, "utf8"));
  }

  const absFiles = collectExportFiles(identityDir, id);
  const entries: ManifestFile[] = [];
  for (const abs of absFiles) {
    const rel = relative(identityDir, abs).split(sep).join("/");
    const { sha256, bytes } = hashFile(abs);
    entries.push({ path: rel, sha256, bytes });
  }

  const manifest: ExportManifest = {
    schema: 1,
    identity_uid: id.uid,
    identity_id: id.id,
    created_at: new Date().toISOString(),
    files: entries
  };

  const outDir = opts.outDir ? resolve(opts.outDir) : process.cwd();
  const packageDir = join(outDir, `${id.id}-identity`);
  if (resolve(packageDir) === resolve(identityDir)) {
    throw new AgentIdentityError("INVALID_ARGS", "导出目录不能覆盖身份目录自身");
  }
  if (existsSync(packageDir)) {
    rmSync(packageDir, { recursive: true, force: true });
  }
  mkdirSync(packageDir, { recursive: true });
  writeFileSync(join(packageDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
  for (const abs of absFiles) {
    const rel = relative(identityDir, abs);
    const dest = join(packageDir, rel);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(abs, dest);
  }

  return {
    packageDir,
    manifestPath: join(packageDir, "manifest.json"),
    manifest,
    fileCount: entries.length
  };
}
