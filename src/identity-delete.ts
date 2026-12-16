import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { AgentIdentityError } from "./errors.js";
import { isValidSlug } from "./identity.js";

/**
 * v0.4.4 identity deletion (Host-side core).
 *
 * Rules (design §4):
 *  - Target = identitiesDir/<slug> with a readable identity.json; uid from it.
 *  - References: locked sessions (identity_id === slug || identity_uid === uid),
 *    pending selections (identity_id === slug), external memory providers
 *    (providers.json with at least one provider). A corrupt lock/pending file
 *    fails closed: we cannot prove there is no reference.
 *  - force only bypasses locked/pending references (never providers, never a
 *    corrupt reference file). It detaches (moves aside) the lock/pending files;
 *    DSH session records are never touched.
 *  - Delete = backup first (rename when possible, copy+rm across volumes), then
 *    move detached references into the backup, then move the identity dir into
 *    the backup. The backup dir is complete and restorable.
 */

export interface IdentityDeleteReason {
  code: "IDENTITY_LOCKED_SESSIONS" | "IDENTITY_PENDING_SELECTIONS" | "IDENTITY_EXTERNAL_PROVIDER" | "IDENTITY_REFERENCES_CORRUPT";
  message: string;
}

export interface IdentityDeleteCounts {
  lockedSessions: number;
  pendingSessions: number;
}

export interface IdentityDeletePreview {
  identityId: string;
  name: string;
  canDelete: boolean;
  canForce: boolean;
  reasons: IdentityDeleteReason[];
  counts: IdentityDeleteCounts;
  externalProvider: boolean;
  hasLocalMemory: boolean;
}

export interface IdentityDeleteManifest {
  schema: 1;
  slug: string;
  uid: string;
  deletedAt: string;
  forced: boolean;
  detachedSessions: string[];
  detachedPending: string[];
}

export interface IdentityDeleteResult {
  identityId: string;
  backupId: string;
  detachedLocks: number;
  detachedPending: number;
  manifest: IdentityDeleteManifest;
}

export interface IdentityRestoreResult {
  identityId: string;
  uid: string;
  restoredLocks: number;
  restoredPending: number;
}

interface RefScan {
  lockedFiles: string[];
  pendingFiles: string[];
  corrupt: string[];
  externalProvider: boolean;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** List *.json regular files in a directory; missing directory -> []. */
function listJsonFiles(dir: string): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new AgentIdentityError("STATE_IO_ERROR", `Cannot read reference directory: ${errorText(err)}`);
  }
  return entries
    .filter((e) => e.isFile() && e.name.endsWith(".json"))
    .map((e) => e.name)
    .sort();
}

function readJsonRecord(file: string): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    throw new AgentIdentityError("STATE_IO_ERROR", `Cannot read reference file: ${errorText(err)}`);
  }
  try {
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
    return value as Record<string, unknown>;
  } catch {
    return null;
  }
}

function detectExternalProvider(identityDir: string): boolean {
  const file = path.join(identityDir, "providers.json");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new AgentIdentityError("STATE_IO_ERROR", `Cannot read providers.json: ${errorText(err)}`);
  }
  // Unparseable providers.json still means an external provider config exists:
  // fail closed rather than deleting a possibly configured provider.
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return true;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
  const providers = (value as Record<string, unknown>)["providers"];
  if (providers === null || typeof providers !== "object" || Array.isArray(providers)) return true;
  return Object.keys(providers as Record<string, unknown>).length > 0;
}

function detectLocalMemory(identityDir: string): boolean {
  try {
    const providersFile = path.join(identityDir, "providers.json");
    let dataDir = "memory";
    if (fs.existsSync(providersFile)) {
      const cfg = JSON.parse(fs.readFileSync(providersFile, "utf8")) as { providers?: Record<string, { data_dir?: string }> };
      for (const p of Object.values(cfg.providers ?? {})) {
        if (p && typeof p.data_dir === "string" && p.data_dir.trim() !== "") {
          dataDir = p.data_dir;
          break;
        }
      }
    }
    const dir = path.join(identityDir, dataDir);
    if (!fs.existsSync(dir)) return false;
    return fs.readdirSync(dir).some((name) => name.endsWith(".jsonl") || name.endsWith(".db"));
  } catch {
    return false;
  }
}

function scanReferences(stateDir: string, identityDir: string, slug: string, uid: string): RefScan {
  const scan: RefScan = { lockedFiles: [], pendingFiles: [], corrupt: [], externalProvider: detectExternalProvider(identityDir) };
  for (const name of listJsonFiles(path.join(stateDir, "sessions"))) {
    const file = path.join(stateDir, "sessions", name);
    const rec = readJsonRecord(file);
    if (!rec) { scan.corrupt.push(name); continue; }
    if (rec["identity_id"] === slug || rec["identity_uid"] === uid) scan.lockedFiles.push(file);
  }
  for (const name of listJsonFiles(path.join(stateDir, "pending"))) {
    const file = path.join(stateDir, "pending", name);
    const rec = readJsonRecord(file);
    if (!rec) { scan.corrupt.push(name); continue; }
    if (rec["identity_id"] === slug) scan.pendingFiles.push(file);
  }
  return scan;
}

function reasonsOf(scan: RefScan, slug: string): IdentityDeleteReason[] {
  const reasons: IdentityDeleteReason[] = [];
  if (scan.lockedFiles.length > 0) {
    reasons.push({
      code: "IDENTITY_LOCKED_SESSIONS",
      message: `有 ${scan.lockedFiles.length} 个已锁会话正在使用此身份（${slug}）`,
    });
  }
  if (scan.pendingFiles.length > 0) {
    reasons.push({
      code: "IDENTITY_PENDING_SELECTIONS",
      message: `有 ${scan.pendingFiles.length} 个待生效选择引用了此身份（${slug}）`,
    });
  }
  if (scan.corrupt.length > 0) {
    reasons.push({
      code: "IDENTITY_REFERENCES_CORRUPT",
      message: `有 ${scan.corrupt.length} 个会话锁/待生效记录无法解析，无法确认无引用，已拒绝删除（请先修复或移走损坏文件）`,
    });
  }
  if (scan.externalProvider) {
    reasons.push({
      code: "IDENTITY_EXTERNAL_PROVIDER",
      message: "该身份配置了外部记忆 provider：外部记忆不会随身份删除，请先解除 providers.json 中的 provider 配置。",
    });
  }
  return reasons;
}

/** Validate the target identity directory; throws IDENTITY_NOT_FOUND / IDENTITY_INVALID. */
function loadTarget(identitiesDir: string, slug: string): { dir: string; uid: string; name: string } {
  if (!isValidSlug(slug)) {
    throw new AgentIdentityError("INVALID_ARGS", "identity id must be a valid slug.");
  }
  const dir = path.join(identitiesDir, slug);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new AgentIdentityError("IDENTITY_NOT_FOUND", `身份不存在：${slug}`);
  }
  const file = path.join(dir, "identity.json");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    throw new AgentIdentityError("IDENTITY_INVALID", `身份缺少可读的 identity.json：${slug}`);
  }
  let cfg: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object");
    cfg = parsed as Record<string, unknown>;
  } catch {
    throw new AgentIdentityError("IDENTITY_INVALID", `身份 identity.json 无法解析：${slug}`);
  }
  const uid = cfg["uid"];
  const name = cfg["name"];
  if (typeof uid !== "string" || uid.trim() === "" || typeof name !== "string") {
    throw new AgentIdentityError("IDENTITY_INVALID", `身份 identity.json 缺少 uid/name：${slug}`);
  }
  return { dir, uid, name };
}

export function previewIdentityDelete(input: { identitiesDir: string; stateDir: string; identityId: string }): IdentityDeletePreview {
  const { identitiesDir, stateDir, identityId } = input;
  const target = loadTarget(identitiesDir, identityId);
  const scan = scanReferences(stateDir, target.dir, identityId, target.uid);
  const reasons = reasonsOf(scan, identityId);
  const counts: IdentityDeleteCounts = { lockedSessions: scan.lockedFiles.length, pendingSessions: scan.pendingFiles.length };
  const hasBlocking = scan.externalProvider || scan.corrupt.length > 0;
  return {
    identityId,
    name: target.name,
    canDelete: reasons.length === 0,
    canForce: reasons.length > 0 && !hasBlocking,
    reasons,
    counts,
    externalProvider: scan.externalProvider,
    hasLocalMemory: detectLocalMemory(target.dir),
  };
}

/** Rename or copy+rm a directory. Source disappears on success. */
function moveDir(src: string, dest: string): void {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(src, dest);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EXDEV" && code !== "EPERM" && code !== "EACCES") throw err;
    fs.cpSync(src, dest, { recursive: true, errorOnExist: true, force: false });
    fs.rmSync(src, { recursive: true, force: true });
  }
}

function backupStamp(now: Date): string {
  const iso = now.toISOString(); // 2026-12-17T02:50:00.123Z
  const y = iso.slice(0, 4), mo = iso.slice(5, 7), d = iso.slice(8, 10);
  const h = iso.slice(11, 13), mi = iso.slice(14, 16), s = iso.slice(17, 19), ms = iso.slice(20, 23);
  return `${y}${mo}${d}T${h}${mi}${s}${ms}Z`;
}

export function deleteIdentity(input: {
  identitiesDir: string;
  stateDir: string;
  identityId: string;
  force?: boolean;
  confirm?: string;
  now?: Date;
}): IdentityDeleteResult {
  const { identitiesDir, stateDir, identityId } = input;
  const target = loadTarget(identitiesDir, identityId);
  if (input.confirm !== undefined && input.confirm !== identityId) {
    throw new AgentIdentityError("IDENTITY_DELETE_CONFIRM_MISMATCH", "确认文本必须等于身份 slug。");
  }
  const scan = scanReferences(stateDir, target.dir, identityId, target.uid);
  const reasons = reasonsOf(scan, identityId);
  const counts: IdentityDeleteCounts = { lockedSessions: scan.lockedFiles.length, pendingSessions: scan.pendingFiles.length };
  const hasBlocking = scan.externalProvider || scan.corrupt.length > 0;
  if (reasons.length > 0 && !input.force) {
    throw new AgentIdentityError("IDENTITY_IN_USE", "该身份仍被引用，不能删除。", { reasons, counts, canForce: !hasBlocking });
  }
  if (input.force && hasBlocking) {
    throw new AgentIdentityError("IDENTITY_IN_USE", "该身份存在不可用 --force 越过的引用（外部 provider 或损坏的引用文件），拒绝删除。", { reasons, counts, canForce: false });
  }
  const forced = !!input.force;
  const now = input.now ?? new Date();
  const stamp = backupStamp(now);
  const trashRoot = path.join(stateDir, "trash", "identities");
  let backupId = "";
  let backupDir = "";
  for (let attempt = 0; attempt < 5; attempt++) {
    backupId = `${identityId}-${stamp}-${randomBytes(3).toString("hex")}`;
    backupDir = path.join(trashRoot, backupId);
    if (!fs.existsSync(backupDir)) break;
    backupDir = "";
  }
  if (!backupDir) throw new AgentIdentityError("STATE_IO_ERROR", "无法分配备份目录，请重试。");
  const detachedSessions: string[] = [];
  const detachedPending: string[] = [];
  let identityMoved = false;
  try {
    fs.mkdirSync(path.join(backupDir, "references", "sessions"), { recursive: true });
    fs.mkdirSync(path.join(backupDir, "references", "pending"), { recursive: true });
    // 1. Copy references that will be detached into the backup first.
    if (forced) {
      for (const file of scan.lockedFiles) {
        const name = path.basename(file);
        fs.copyFileSync(file, path.join(backupDir, "references", "sessions", name));
        detachedSessions.push(name);
      }
      for (const file of scan.pendingFiles) {
        const name = path.basename(file);
        fs.copyFileSync(file, path.join(backupDir, "references", "pending", name));
        detachedPending.push(name);
      }
    }
    // 2. Backup the whole identity directory (rename preferred, copy+rm cross-volume).
    moveDir(target.dir, path.join(backupDir, "identity"));
    identityMoved = true;
    // 3. Manifest.
    const manifest: IdentityDeleteManifest = {
      schema: 1,
      slug: identityId,
      uid: target.uid,
      deletedAt: now.toISOString(),
      forced,
      detachedSessions,
      detachedPending,
    };
    fs.writeFileSync(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n", "utf8");
    // 4. Remove the detached reference files (already backed up above).
    if (forced) {
      for (const file of scan.lockedFiles) {
        try { fs.rmSync(file, { force: true }); } catch { /* the lock is already backed up; a stale lock would keep referencing a deleted identity */ }
      }
      for (const file of scan.pendingFiles) {
        try { fs.rmSync(file, { force: true }); } catch { /* same */ }
      }
    }
    return { identityId, backupId, detachedLocks: detachedSessions.length, detachedPending: detachedPending.length, manifest };
  } catch (err) {
    // Roll back what we can: restore the identity dir if it was moved and the
    // backup is incomplete; never leave a half-deleted identity.
    try {
      if (identityMoved && !fs.existsSync(target.dir)) {
        const backed = path.join(backupDir, "identity");
        if (fs.existsSync(backed)) moveDir(backed, target.dir);
      }
      fs.rmSync(backupDir, { recursive: true, force: true });
    } catch { /* best-effort rollback */ }
    if (err instanceof AgentIdentityError) throw err;
    throw new AgentIdentityError("STATE_IO_ERROR", `删除身份失败，已回滚：${errorText(err)}`);
  }
}

/** Resolve a restore source: a backup dir path, or a backupId under stateDir/trash/identities. */
export function resolveBackupDir(input: { backup: string; stateDir: string }): string {
  const raw = input.backup;
  if (typeof raw !== "string" || raw.trim() === "") {
    throw new AgentIdentityError("INVALID_ARGS", "backup directory or backupId is required.");
  }
  if (raw.includes("/") || raw.includes("\\") || raw === "." || raw === ".." || /^[A-Za-z]:/.test(raw)) {
    const resolved = path.resolve(raw);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      throw new AgentIdentityError("IDENTITY_RESTORE_NOT_FOUND", `备份目录不存在：${raw}`);
    }
    return resolved;
  }
  const direct = path.join(input.stateDir, "trash", "identities", raw);
  if (fs.existsSync(direct) && fs.statSync(direct).isDirectory()) return direct;
  throw new AgentIdentityError("IDENTITY_RESTORE_NOT_FOUND", `找不到备份：${raw}`);
}

export function restoreIdentity(input: { backup: string; identitiesDir: string; stateDir: string }): IdentityRestoreResult {
  const backupDir = resolveBackupDir({ backup: input.backup, stateDir: input.stateDir });
  const manifestPath = path.join(backupDir, "manifest.json");
  let manifest: IdentityDeleteManifest;
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as IdentityDeleteManifest;
    if (!parsed || parsed.schema !== 1 || !isValidSlug(parsed.slug) || typeof parsed.uid !== "string") throw new Error("bad manifest");
    manifest = parsed;
  } catch (err) {
    throw new AgentIdentityError("IDENTITY_RESTORE_INVALID", `备份 manifest 无法读取或格式不合法：${errorText(err)}`);
  }
  const backedIdentity = path.join(backupDir, "identity");
  if (!fs.existsSync(backedIdentity) || !fs.statSync(backedIdentity).isDirectory()) {
    throw new AgentIdentityError("IDENTITY_RESTORE_INVALID", "备份中缺少 identity/ 目录。");
  }
  // Verify the backup's identity.json matches the manifest uid.
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(backedIdentity, "identity.json"), "utf8")) as { uid?: string };
    if (cfg.uid !== manifest.uid) throw new Error("uid mismatch");
  } catch (err) {
    throw new AgentIdentityError("IDENTITY_RESTORE_INVALID", `备份中的 identity.json 与 manifest 不一致：${errorText(err)}`);
  }
  const dest = path.join(input.identitiesDir, manifest.slug);
  if (fs.existsSync(dest)) {
    throw new AgentIdentityError("IDENTITY_RESTORE_CONFLICT", `目标身份已存在，拒绝覆盖：${manifest.slug}`);
  }
  let restoredLocks = 0;
  let restoredPending = 0;
  // 1. Copy identity into place (copy, keep backup intact).
  fs.mkdirSync(input.identitiesDir, { recursive: true });
  fs.cpSync(backedIdentity, dest, { recursive: true, errorOnExist: true, force: false });
  try {
    // 2. Restore detached references (skip if the target file already exists).
    const restoreRefs = (sub: "sessions" | "pending"): number => {
      const srcDir = path.join(backupDir, "references", sub);
      const destDir = path.join(input.stateDir, sub);
      let count = 0;
      if (!fs.existsSync(srcDir)) return 0;
      fs.mkdirSync(destDir, { recursive: true });
      for (const name of fs.readdirSync(srcDir)) {
        if (!name.endsWith(".json")) continue;
        const target = path.join(destDir, name);
        if (fs.existsSync(target)) continue;
        fs.copyFileSync(path.join(srcDir, name), target);
        count += 1;
      }
      return count;
    };
    restoredLocks = restoreRefs("sessions");
    restoredPending = restoreRefs("pending");
  } catch (err) {
    // Roll back the identity copy if reference restoration failed midway.
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* best effort */ }
    throw new AgentIdentityError("STATE_IO_ERROR", `恢复身份失败：${errorText(err)}`);
  }
  return { identityId: manifest.slug, uid: manifest.uid, restoredLocks, restoredPending };
}
