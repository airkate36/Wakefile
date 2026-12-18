import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { AgentIdentityError } from "./errors.js";
import {
  DEFINITION_HISTORY_FILENAME,
  parseDefinitionHistory,
} from "./definition.js";
import {
  computeAllowedRelPaths,
  hashFile,
  identitiesRoot,
  isAllowedIdentityPath,
  isSafeRelativePath,
  parseIdentityJson,
  validateProvidersJson,
  validateSlug,
  type Env,
  type ExportManifest,
  type ManifestFile,
  type MinimalIdentity
} from "./export.js";
import { loadSoulState } from "./soul.js";
import { parseJsonText, stripBom } from "./util/fs.js";

export interface ImportOptions {
  as?: string;
  /**
   * Allow importing an identity whose uid is already used by another slug.
   * Default: refuse with IDENTITY_UID_CONFLICT. With this flag, two slugs
   * share one uid (and therefore one session-lock / memory namespace) — only
   * for deliberate clones; never the default.
   */
  keepUid?: boolean;
  env?: Env;
}

export interface ImportResult {
  identityDir: string;
  uid: string;
  id: string;
  trustedProvidersForced: boolean;
}

/**
 * Resolve an import target to the package directory that actually holds
 * `manifest.json`. `import <dir>` accepts either the package directory itself
 * or its parent: when the given directory has no top-level manifest.json but
 * exactly one direct subdirectory (preferring a `*-identity` name) does, that
 * subdirectory is used automatically. Multiple candidates are never guessed —
 * the caller must name one. Zero candidates is a clear "missing manifest.json"
 * error (code kept MANIFEST_MISMATCH for compatibility).
 */
function resolvePackageDir(packagePath: string): string {
  let dir = resolve(packagePath);
  if (!existsSync(dir)) {
    throw new AgentIdentityError("INVALID_ARGS", `导入包不存在: ${packagePath}`);
  }
  if (!statSync(dir).isDirectory()) {
    throw new AgentIdentityError("INVALID_ARGS", `导入包不是目录: ${packagePath}`);
  }
  dir = realpathSync(dir);

  if (existsSync(join(dir, "manifest.json"))) return dir;

  const candidates: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    const sub = join(dir, name);
    let st;
    try {
      st = lstatSync(sub);
    } catch {
      continue;
    }
    if (!st.isDirectory() || st.isSymbolicLink()) continue;
    if (existsSync(join(sub, "manifest.json"))) candidates.push(sub);
  }

  if (candidates.length === 1) return candidates[0] as string;

  if (candidates.length > 1) {
    const identityNamed = candidates.filter((c) => basename(c).endsWith("-identity"));
    if (identityNamed.length === 1) return identityNamed[0] as string;
    const list = candidates.map((c) => `  ${c}`).join("\n");
    throw new AgentIdentityError(
      "MANIFEST_MISMATCH",
      `目录含多个候选身份包，请明确指定其一（不要只给父目录）:\n${list}`
    );
  }

  throw new AgentIdentityError(
    "MANIFEST_MISMATCH",
    `缺少 manifest.json: ${dir}（该目录及其直接子目录内均无 manifest.json；导入需要导出产生的身份包目录，或包含它的父目录）`
  );
}

function readManifest(packageDir: string): ExportManifest {
  const abs = join(packageDir, "manifest.json");
  if (!existsSync(abs)) {
    throw new AgentIdentityError("MANIFEST_MISMATCH", "缺少 manifest.json");
  }
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink()) {
    throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", "manifest.json 是符号链接");
  }
  if (!lst.isFile()) {
    throw new AgentIdentityError("MANIFEST_MISMATCH", "manifest.json 不是普通文件");
  }
  const raw = readFileSync(abs, "utf8");
  let parsed: unknown;
  try {
    parsed = parseJsonText(raw);
  } catch {
    throw new AgentIdentityError("SCHEMA_INVALID", "manifest.json 不是合法 JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new AgentIdentityError("SCHEMA_INVALID", "manifest.json 必须是对象");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== 1) {
    throw new AgentIdentityError("SCHEMA_INVALID", "manifest schema 必须为 1");
  }
  if (typeof obj.identity_uid !== "string" || obj.identity_uid === "") {
    throw new AgentIdentityError("SCHEMA_INVALID", "manifest 缺少 identity_uid");
  }
  if (typeof obj.identity_id !== "string" || obj.identity_id === "") {
    throw new AgentIdentityError("SCHEMA_INVALID", "manifest 缺少 identity_id");
  }
  if (!Array.isArray(obj.files)) {
    throw new AgentIdentityError("SCHEMA_INVALID", "manifest 缺少 files 数组");
  }
  const files: ManifestFile[] = obj.files.map((f, i) => {
    if (typeof f !== "object" || f === null || Array.isArray(f)) {
      throw new AgentIdentityError("SCHEMA_INVALID", `files[${i}] 必须是对象`);
    }
    const e = f as Record<string, unknown>;
    if (typeof e.path !== "string") {
      throw new AgentIdentityError("SCHEMA_INVALID", `files[${i}].path 缺失`);
    }
    if (typeof e.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.sha256)) {
      throw new AgentIdentityError("SCHEMA_INVALID", `files[${i}].sha256 非法`);
    }
    if (typeof e.bytes !== "number" || !Number.isInteger(e.bytes) || e.bytes < 0) {
      throw new AgentIdentityError("SCHEMA_INVALID", `files[${i}].bytes 非法`);
    }
    return { path: e.path, sha256: e.sha256, bytes: e.bytes };
  });
  return {
    schema: 1,
    identity_uid: obj.identity_uid,
    identity_id: obj.identity_id,
    created_at: typeof obj.created_at === "string" ? obj.created_at : "",
    files
  };
}

/** Walk the package, returning relative forward-slash paths of all entries except manifest.json. */
function walkPackageFiles(packageDir: string): string[] {
  const out: string[] = [];
  const rec = (dir: string, relPrefix: string): void => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const lst = lstatSync(full);
      if (lst.isSymbolicLink()) {
        throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `包内符号链接: ${rel}`);
      }
      if (lst.isDirectory()) {
        rec(full, rel);
        continue;
      }
      if (lst.isFile()) {
        out.push(rel);
        continue;
      }
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `包内非普通文件: ${rel}`);
    }
  };
  rec(packageDir, "");
  return out;
}

/** Rewrite a providers.json payload so every provider is untrusted; returns serialized JSON. */
function forceUntrusted(raw: string): string {
  const obj = validateProvidersJson(raw);
  const providers = obj.providers;
  if (providers !== undefined) {
    for (const [name, cfg] of Object.entries(providers as Record<string, unknown>)) {
      const rec = cfg as Record<string, unknown>;
      rec.trusted = false;
      // A fingerprint from the source machine must never travel with the
      // package: the target machine's trust decision starts from scratch.
      delete rec.trusted_fingerprint;
    }
  }
  return JSON.stringify(obj, null, 2) + "\n";
}

export function importIdentity(packagePath: string, opts: ImportOptions = {}): ImportResult {
  const env = opts.env ?? process.env;

  const packageDir = resolvePackageDir(packagePath);

  const manifest = readManifest(packageDir);
  const manifestFiles = new Map<string, ManifestFile>();
  for (const f of manifest.files) {
    if (!isSafeRelativePath(f.path)) {
      throw new AgentIdentityError("MANIFEST_MISMATCH", `manifest 含非法路径: ${JSON.stringify(f.path)}`);
    }
    if (manifestFiles.has(f.path)) {
      throw new AgentIdentityError("MANIFEST_MISMATCH", `manifest 含重复路径: ${f.path}`);
    }
    manifestFiles.set(f.path, f);
  }
  if (!manifestFiles.has("identity.json")) {
    throw new AgentIdentityError("MANIFEST_MISMATCH", "manifest 缺少 identity.json");
  }

  const actualFiles = walkPackageFiles(packageDir);
  for (const f of actualFiles) {
    if (f === "manifest.json") continue;
    if (!manifestFiles.has(f)) {
      throw new AgentIdentityError("MANIFEST_MISMATCH", `包内含未列入 manifest 的文件: ${f}`);
    }
  }

  const identityRaw = readFileSync(join(packageDir, "identity.json"), "utf8");
  const identityObj = parseIdentityJson(identityRaw);
  if (identityObj.uid !== manifest.identity_uid) {
    throw new AgentIdentityError("MANIFEST_MISMATCH", "identity.json 的 uid 与 manifest.identity_uid 不一致");
  }
  if (identityObj.id !== manifest.identity_id) {
    throw new AgentIdentityError("MANIFEST_MISMATCH", "identity.json 的 id 与 manifest.identity_id 不一致");
  }

  const allowed = computeAllowedRelPaths(identityObj as unknown as MinimalIdentity);

  for (const f of manifest.files) {
    if (!isAllowedIdentityPath(f.path) && !allowed.has(f.path)) {
      throw new AgentIdentityError("MANIFEST_MISMATCH", `白名单外文件: ${f.path}`);
    }
    const abs = join(packageDir, ...f.path.split("/"));
    const lst = lstatSync(abs);
    if (lst.isSymbolicLink()) {
      throw new AgentIdentityError("PATH_OUTSIDE_IDENTITY", `符号链接: ${f.path}`);
    }
    if (!lst.isFile()) {
      throw new AgentIdentityError("MANIFEST_MISMATCH", `不是普通文件: ${f.path}`);
    }
    const { sha256, bytes } = hashFile(abs);
    if (sha256 !== f.sha256) {
      throw new AgentIdentityError("MANIFEST_MISMATCH", `哈希不匹配: ${f.path}`);
    }
    if (bytes !== f.bytes) {
      throw new AgentIdentityError("MANIFEST_MISMATCH", `字节数不匹配: ${f.path}`);
    }
  }

  const finalId = opts.as ?? identityObj.id;
  validateSlug(finalId);

  // A packaged definition history must be a well-formed JSONL log (contiguous
  // versions 1..N, valid author/text fields) before anything is created or
  // copied on disk.
  if (manifestFiles.has(DEFINITION_HISTORY_FILENAME)) {
    const histRaw = readFileSync(join(packageDir, DEFINITION_HISTORY_FILENAME), "utf8");
    parseDefinitionHistory(histRaw);
  }

  // A packaged soul store must be internally consistent (contiguous history,
  // active.json matching the last history line) before anything is created or
  // copied on disk. Packages without a soul pass through unchanged.
  if (manifestFiles.has("soul/active.json") || manifestFiles.has("soul/history.jsonl")) {
    loadSoulState(packageDir);
  }

  const root = identitiesRoot(env);
  mkdirSync(root, { recursive: true });
  const target = join(root, finalId);
  if (existsSync(target)) {
    throw new AgentIdentityError("IDENTITY_ID_CONFLICT", `身份 id 已存在: ${finalId}`);
  }

  // Scan every existing identity directory for the same uid. Two slugs sharing
  // one uid are treated as the same identity by session locks / anchors /
  // memory namespaces, so a plain import (or `--as`) must not silently create a
  // duplicate; `--keep-uid` is the explicit opt-in for deliberate clones.
  if (!opts.keepUid) {
    for (const name of readdirSync(root).sort()) {
      if (name === finalId || name.startsWith(".")) continue;
      const dir = join(root, name);
      let st;
      try {
        st = lstatSync(dir);
      } catch {
        continue;
      }
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      const file = join(dir, "identity.json");
      if (!existsSync(file)) continue;
      let raw: string;
      try {
        raw = readFileSync(file, "utf8");
      } catch {
        throw new AgentIdentityError(
          "IDENTITY_INVALID",
          `无法读取已有身份的 identity.json 以检查 uid 冲突: ${file}`
        );
      }
      let other: unknown;
      try {
        other = parseJsonText(raw);
      } catch {
        throw new AgentIdentityError(
          "IDENTITY_INVALID",
          `已有身份的 identity.json 不是合法 JSON，无法检查 uid 冲突: ${file}`
        );
      }
      const otherUid =
        typeof other === "object" && other !== null && !Array.isArray(other)
          ? (other as Record<string, unknown>).uid
          : undefined;
      if (otherUid === identityObj.uid) {
        throw new AgentIdentityError(
          "IDENTITY_UID_CONFLICT",
          `uid ${String(identityObj.uid)} 已被另一个身份 ${name} 使用；默认拒绝导入。确认要故意克隆同一 uid（共用会话锁与记忆命名空间）时，加 --keep-uid 显式放行。`
        );
      }
    }
  }

  const newIdentity: Record<string, unknown> = { ...identityObj };
  if (opts.as) newIdentity.id = opts.as;

  let newProvidersJson: string | null = null;
  if (manifestFiles.has("providers.json")) {
    const provRaw = readFileSync(join(packageDir, "providers.json"), "utf8");
    newProvidersJson = forceUntrusted(provRaw);
  }

  const tmp = join(root, `.import-${finalId}-${process.pid}-${Date.now().toString(36)}`);
  try {
    mkdirSync(tmp, { recursive: true });
    for (const f of manifest.files) {
      const parts = f.path.split("/");
      const dest = join(tmp, ...parts);
      mkdirSync(dirname(dest), { recursive: true });
      if (f.path === "identity.json") {
        writeFileSync(dest, JSON.stringify(newIdentity, null, 2) + "\n", "utf8");
      } else if (f.path === "providers.json") {
        writeFileSync(dest, newProvidersJson as string, "utf8");
      } else {
        copyFileSync(join(packageDir, ...parts), dest);
      }
    }
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { recursive: true, force: true });
    throw err;
  }

  return {
    identityDir: target,
    uid: newIdentity.uid as string,
    id: finalId,
    trustedProvidersForced: manifestFiles.has("providers.json")
  };
}
