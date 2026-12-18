import fs from "node:fs";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { AgentIdentityError } from "./errors.js";
import { isValidSlug } from "./identity.js";
import { sessionLockPath } from "./session.js";
import { writeTextFileAtomic } from "./util/fs.js";
import { parseJsonText, stripBom } from "./util/fs.js";

/**
 * v0.4.4 / P0-2+P0-3 identity deletion (Host-side core).
 *
 * Rules (design §4):
 *  - Target = identitiesDir/<slug> with a readable identity.json; uid from it.
 *  - References: locked sessions (identity_id === slug || identity_uid === uid),
 *    pending selections (identity_id === slug), external memory providers
 *    (providers.json with at least one provider). A corrupt lock/pending file
 *    fails closed: we cannot prove there is no reference.
 *  - `force` only detaches pending selections. Locked sessions can only be
 *    detached with the explicit `detachSessions` opt-in. Neither can bypass an
 *    external provider or a corrupt reference file. DSH session records are
 *    never touched.
 *  - Deletion is backup-first and transactional around the backup:
 *      1. create backupDir/references, write manifest.json (atomic),
 *         copy the references that will be detached into the backup;
 *      2. write a detached-marker record per locked session that will be
 *         detached (`<stateDir>/detached/sessions/<sha256(session_id)>.json`);
 *         if that fails nothing is deleted and no lock is removed;
 *      3. move the identity dir into backupDir/identity:
 *           - same-volume rename; only EXDEV falls back to copy + delete-source;
 *           - same-volume rename refused (EPERM/EACCES/...) fails directly
 *             without falling back to a half-deleting copy+rm; source stays
 *             intact, partial backup and marker records are cleaned up;
 *           - EXDEV copy succeeds then deleting the source fails: the backup
 *             is complete and kept forever ("delete incomplete"), the thrown
 *             STATE_IO_ERROR says so and points to `identity restore`;
 *             detached bookkeeping is rolled back because no lock was removed;
 *      4. only after the backup is complete, remove the detached lock/pending
 *         files (best-effort, exactly as before).
 *  - `restoreIdentity` restores the identity and all backed-up references and
 *    clears detached-marker records that belong to this backup for the
 *    sessions it actually restored.
 *  - `rebindIdentitySession` restores one session lock from a backup when the
 *    current identity still exists with the manifest's uid.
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
  /** True only when pending selections are the (only) force-detachable blockers. */
  canForce: boolean;
  /** True when locked sessions exist and may be detached with explicit `--detach-sessions`. */
  canDetachSessions: boolean;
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
  clearedDetached: number;
}

/** P0-3: trace left behind when a locked session was detached by identity deletion. */
export interface DetachedSessionRecord {
  schema: 1;
  session_id: string;
  identity_id: string;
  identity_uid: string;
  backup_id: string;
  detached_at: string;
}

export interface IdentityRebindResult {
  identityId: string;
  uid: string;
  sessionId: string;
  lockFile: string;
  detachedRecordRemoved: boolean;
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

function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** `<stateDir>/detached/sessions/<sha256(session_id)>.json` (keyed by the record's session_id). */
export function detachedSessionRecordPath(stateDir: string, sessionId: string): string {
  return path.join(stateDir, "detached", "sessions", `${sha256Hex(sessionId)}.json`);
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
    const value: unknown = parseJsonText(raw);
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
    value = parseJsonText(raw);
  } catch {
    return true;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return true;
  const providers = (value as Record<string, unknown>)["providers"];
  if (providers === null || typeof providers !== "object" || Array.isArray(providers)) return true;
  // Only the built-in `type: "local"` provider keeps its memory inside the
  // identity directory, so it is deleted together with the identity. Any other
  // provider type (e.g. mcp), a missing `type`, or a non-object entry is an
  // external provider and must fail closed.
  for (const entry of Object.values(providers as Record<string, unknown>)) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return true;
    if ((entry as Record<string, unknown>)["type"] !== "local") return true;
  }
  return false;
}

/** Human-readable reason a reference file is listed as corrupt (never leaks file contents). */
function corruptDetail(file: string): string {
  let parsed: unknown;
  try {
    parsed = parseJsonText(fs.readFileSync(file, "utf8"));
  } catch {
    return "JSON 无法解析";
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return "内容不是 JSON 对象";
  const rec = parsed as Record<string, unknown>;
  const sid = rec["session_id"];
  const where = file.includes(`${path.sep}sessions${path.sep}`) ? "会话锁" : "待生效记录";
  return typeof sid === "string" && sid.trim() !== ""
    ? `${where}，session_id=${sid}，缺少必填字段或字段非法`
    : `${where}，缺少 session_id`;
}

function detectLocalMemory(identityDir: string): boolean {
  try {
    const providersFile = path.join(identityDir, "providers.json");
    let dataDir = "memory";
    if (fs.existsSync(providersFile)) {
      const cfg = parseJsonText(fs.readFileSync(providersFile, "utf8")) as { providers?: Record<string, { data_dir?: string }> };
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
    if (!rec) { scan.corrupt.push(file); continue; }
    if (rec["identity_id"] === slug || rec["identity_uid"] === uid) scan.lockedFiles.push(file);
  }
  for (const name of listJsonFiles(path.join(stateDir, "pending"))) {
    const file = path.join(stateDir, "pending", name);
    const rec = readJsonRecord(file);
    if (!rec) { scan.corrupt.push(file); continue; }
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
    const listed = scan.corrupt.map((file) => `${file}（${corruptDetail(file)}）`).join("; ");
    reasons.push({
      code: "IDENTITY_REFERENCES_CORRUPT",
      message: `有 ${scan.corrupt.length} 个会话锁/待生效记录无法解析，无法确认无引用，已拒绝删除（请先修复或移走损坏文件）: ${listed}`,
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

function hasHardBlocking(scan: RefScan): boolean {
  return scan.externalProvider || scan.corrupt.length > 0;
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
    const parsed: unknown = parseJsonText(raw);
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
  const blocking = hasHardBlocking(scan);
  return {
    identityId,
    name: target.name,
    canDelete: reasons.length === 0,
    // `force` now only ever means "detach pending selections"; it can finish a
    // delete only when no locked session stands in the way.
    canForce: !blocking && scan.pendingFiles.length > 0 && scan.lockedFiles.length === 0,
    // Explicit `--detach-sessions` is the only way to detach locked sessions
    // (and, being a superset of the old override, pending selections too).
    canDetachSessions: !blocking && scan.lockedFiles.length > 0,
    reasons,
    counts,
    externalProvider: scan.externalProvider,
    hasLocalMemory: detectLocalMemory(target.dir),
  };
}

function backupStamp(now: Date): string {
  const iso = now.toISOString(); // 2026-12-17T02:50:00.123Z
  const y = iso.slice(0, 4), mo = iso.slice(5, 7), d = iso.slice(8, 10);
  const h = iso.slice(11, 13), mi = iso.slice(14, 16), s = iso.slice(17, 19), ms = iso.slice(20, 23);
  return `${y}${mo}${d}T${h}${mi}${s}${ms}Z`;
}

interface WrittenRecord {
  file: string;
  previous: string | null;
}

/** Restore previously-written detached records to their prior state (rollback only). */
function rollbackRecords(written: WrittenRecord[]): void {
  for (let i = written.length - 1; i >= 0; i--) {
    const entry = written[i]!;
    try {
      if (entry.previous === null) fs.rmSync(entry.file, { force: true });
      else writeTextFileAtomic(entry.file, entry.previous);
    } catch { /* best effort rollback of bookkeeping */ }
  }
}

export function deleteIdentity(input: {
  identitiesDir: string;
  stateDir: string;
  identityId: string;
  /** Only detaches pending selections. Never detaches locked sessions. */
  force?: boolean;
  /** Explicitly allows detaching locked sessions (and pending selections). */
  detachSessions?: boolean;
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
  const blocking = hasHardBlocking(scan);
  const allowLockedDetach = !!input.detachSessions;
  const allowPendingDetach = !!input.force || allowLockedDetach;
  const canDetachSessions = !blocking && scan.lockedFiles.length > 0;

  if (blocking) {
    const corrupt = scan.corrupt.length > 0 ? ` 损坏的引用文件: ${scan.corrupt.join("; ")}` : "";
    throw new AgentIdentityError(
      "IDENTITY_IN_USE",
      `该身份存在不可用 --force/--detach-sessions 越过的引用（外部 provider 或损坏的引用文件），拒绝删除。${corrupt}`,
      { reasons, counts, canForce: false, canDetachSessions: false }
    );
  }
  if (scan.lockedFiles.length > 0 && !allowLockedDetach) {
    const message = input.force
      ? `该身份仍被 ${scan.lockedFiles.length} 个已锁会话引用；--force 只能解除待生效选择，不能解绑已锁会话。请显式使用 --detach-sessions（会备份身份与会话锁，之后可用 identity restore/rebind 恢复），或先恢复身份。`
      : `该身份仍被 ${scan.lockedFiles.length} 个已锁会话引用，不能删除。如确需解绑并删除，请在命令行显式使用 --detach-sessions（会备份身份与会话锁，之后可用 identity restore/rebind 恢复），或先恢复身份。`;
    throw new AgentIdentityError("IDENTITY_IN_USE", message, {
      reasons,
      counts,
      canForce: false,
      canDetachSessions,
    });
  }
  if (scan.pendingFiles.length > 0 && !allowPendingDetach) {
    throw new AgentIdentityError(
      "IDENTITY_IN_USE",
      "该身份仍被待生效选择引用，不能删除。可用 --force 仅解除待生效选择，或直接 --detach-sessions 解绑后删除。",
      { reasons, counts, canForce: scan.lockedFiles.length === 0, canDetachSessions }
    );
  }

  const lockFilesToDetach = allowLockedDetach ? scan.lockedFiles : [];
  const pendingFilesToDetach = allowPendingDetach ? scan.pendingFiles : [];
  const detachedSessions = lockFilesToDetach.map((f) => path.basename(f));
  const detachedPending = pendingFilesToDetach.map((f) => path.basename(f));
  const now = input.now ?? new Date();
  const stamp = backupStamp(now);
  const deletedAt = now.toISOString();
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

  const manifest: IdentityDeleteManifest = {
    schema: 1,
    slug: identityId,
    uid: target.uid,
    deletedAt,
    // `forced` records that a reference override actually detached something.
    forced: detachedSessions.length > 0 || detachedPending.length > 0,
    detachedSessions,
    detachedPending,
  };

  const writtenRecords: WrittenRecord[] = [];
  // True once the backup is complete enough to restore (manifest + identity
  // copy, or a same-volume rename that moved the identity). From then on the
  // backup must never be deleted on failure.
  let backupComplete = false;
  try {
    fs.mkdirSync(path.join(backupDir, "references", "sessions"), { recursive: true });
    fs.mkdirSync(path.join(backupDir, "references", "pending"), { recursive: true });

    // 1. Manifest first (atomic temp+rename), so any later backup is restorable.
    writeTextFileAtomic(path.join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");

    // 2. Copy references that will be detached into the backup first.
    for (const file of lockFilesToDetach) {
      fs.copyFileSync(file, path.join(backupDir, "references", "sessions", path.basename(file)));
    }
    for (const file of pendingFilesToDetach) {
      fs.copyFileSync(file, path.join(backupDir, "references", "pending", path.basename(file)));
    }

    // 3. Detached-session trace records (locked sessions only; pending are
    // optional). Written after the lock is backed up and before the source is
    // touched. A failure here aborts with nothing deleted and no lock removed.
    for (const file of lockFilesToDetach) {
      const rec = readJsonRecord(file);
      const sessionId = rec?.["session_id"];
      if (!rec || typeof sessionId !== "string" || sessionId.trim() === "") {
        throw new AgentIdentityError("STATE_IO_ERROR", "无法从会话锁记录读取 session_id，拒绝写入解绑记录并删除身份。");
      }
      const record: DetachedSessionRecord = {
        schema: 1,
        session_id: sessionId,
        identity_id: identityId,
        identity_uid: target.uid,
        backup_id: backupId,
        detached_at: deletedAt,
      };
      const recPath = detachedSessionRecordPath(stateDir, sessionId);
      let previous: string | null = null;
      try {
        previous = fs.readFileSync(recPath, "utf8");
      } catch (readErr) {
        if ((readErr as NodeJS.ErrnoException).code !== "ENOENT") throw readErr;
        previous = null;
      }
      writeTextFileAtomic(recPath, JSON.stringify(record, null, 2) + "\n");
      writtenRecords.push({ file: recPath, previous });
    }

    // 4. Backup the whole identity directory. Same-volume rename only; only
    // EXDEV may fall back to copy+delete-source.
    const backupIdentity = path.join(backupDir, "identity");
    try {
      fs.renameSync(target.dir, backupIdentity);
      // renamed: source is already gone and the backup is complete.
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code;
      if (code !== "EXDEV") {
        // Same-volume rename refused: never fall back to a half-deleting
        // copy+rm. Source stays intact; the catch below cleans the backup.
        throw new AgentIdentityError(
          "STATE_IO_ERROR",
          `删除身份失败：无法移走身份目录，源身份保持完整（${errorText(renameErr)}）`,
          { cause: code }
        );
      }
      // Cross-volume: copy into the backup, verify basic completeness.
      fs.cpSync(target.dir, backupIdentity, { recursive: true, errorOnExist: true, force: false });
      if (!fs.existsSync(path.join(backupIdentity, "identity.json"))) {
        throw new AgentIdentityError("STATE_IO_ERROR", "备份校验失败：复制后的身份备份缺少 identity.json，源身份保持完整。");
      }
      // The backup is now complete. From here on it must be preserved.
      backupComplete = true;
      try {
        fs.rmSync(target.dir, { recursive: true, force: true });
      } catch (rmErr) {
        // Mark the backup as a "delete incomplete" backup so `restoreIdentity`
        // may replace the leftover source directory with the complete backup.
        try {
          writeTextFileAtomic(
            path.join(backupDir, "delete-incomplete.json"),
            JSON.stringify({ schema: 1, slug: identityId, uid: target.uid, backup_id: backupId, at: deletedAt, reason: errorText(rmErr) }, null, 2) + "\n"
          );
        } catch { /* best effort marker; the backup itself is intact */ }
        // No lock was removed yet, so its detached record must not linger.
        rollbackRecords(writtenRecords);
        writtenRecords.length = 0;
        throw new AgentIdentityError(
          "STATE_IO_ERROR",
          `删除未完成：备份已保留，可用 identity restore ${backupId} 恢复；请关闭占用后重试（${errorText(rmErr)}）`,
          { backupId, backupDir, cause: (rmErr as NodeJS.ErrnoException).code }
        );
      }
    }
    backupComplete = true;

    // 5. Only after the backup is complete: remove detached lock/pending files
    // (already backed up above). Best-effort, same as before.
    for (const file of lockFilesToDetach) {
      try { fs.rmSync(file, { force: true }); } catch { /* backed up; a stale lock would reference a deleted identity */ }
    }
    for (const file of pendingFilesToDetach) {
      try { fs.rmSync(file, { force: true }); } catch { /* same */ }
    }
    return { identityId, backupId, detachedLocks: detachedSessions.length, detachedPending: detachedPending.length, manifest };
  } catch (err) {
    if (!backupComplete) {
      // Backup/copy/rename failed before the source was safely backed up: the
      // source is untouched, clean the partial backup and marker records.
      rollbackRecords(writtenRecords);
      try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch { /* best effort cleanup */ }
    }
    if (err instanceof AgentIdentityError) throw err;
    throw new AgentIdentityError("STATE_IO_ERROR", `删除身份失败，源身份保持不变：${errorText(err)}`);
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

function readBackupManifest(backupDir: string): IdentityDeleteManifest {
  const manifestPath = path.join(backupDir, "manifest.json");
  try {
    const parsed = parseJsonText(fs.readFileSync(manifestPath, "utf8")) as IdentityDeleteManifest;
    if (!parsed || parsed.schema !== 1 || !isValidSlug(parsed.slug) || typeof parsed.uid !== "string") throw new Error("bad manifest");
    return parsed;
  } catch (err) {
    throw new AgentIdentityError("IDENTITY_RESTORE_INVALID", `备份 manifest 无法读取或格式不合法：${errorText(err)}`);
  }
}

function verifyBackedIdentity(backupDir: string, manifest: IdentityDeleteManifest): string {
  const backedIdentity = path.join(backupDir, "identity");
  if (!fs.existsSync(backedIdentity) || !fs.statSync(backedIdentity).isDirectory()) {
    throw new AgentIdentityError("IDENTITY_RESTORE_INVALID", "备份中缺少 identity/ 目录。");
  }
  // Verify the backup's identity.json matches the manifest uid.
  try {
    const cfg = parseJsonText(fs.readFileSync(path.join(backedIdentity, "identity.json"), "utf8")) as { uid?: string };
    if (cfg.uid !== manifest.uid) throw new Error("uid mismatch");
  } catch (err) {
    throw new AgentIdentityError("IDENTITY_RESTORE_INVALID", `备份中的 identity.json 与 manifest 不一致：${errorText(err)}`);
  }
  return backedIdentity;
}

/**
 * Remove the detached record of `sessionId` when (and only when) it belongs to
 * `backupId`. Returns true when a record was removed. Missing record -> false.
 */
function clearDetachedSessionRecord(stateDir: string, sessionId: string, backupId: string): boolean {
  const file = detachedSessionRecordPath(stateDir, sessionId);
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new AgentIdentityError("STATE_IO_ERROR", `无法读取会话解绑记录：${errorText(err)}`);
  }
  let record: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = parseJsonText(raw);
    if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) record = parsed as Record<string, unknown>;
  } catch {
    record = null;
  }
  if (!record || record["backup_id"] !== backupId) return false;
  try {
    fs.rmSync(file, { force: true });
  } catch (err) {
    throw new AgentIdentityError("STATE_IO_ERROR", `无法清除会话解绑记录：${errorText(err)}`);
  }
  return true;
}

export function restoreIdentity(input: { backup: string; identitiesDir: string; stateDir: string }): IdentityRestoreResult {
  const backupDir = resolveBackupDir({ backup: input.backup, stateDir: input.stateDir });
  const backupId = path.basename(backupDir);
  const manifest = readBackupManifest(backupDir);
  const backedIdentity = verifyBackedIdentity(backupDir, manifest);
  const dest = path.join(input.identitiesDir, manifest.slug);
  let leftoverDir: string | null = null;
  if (fs.existsSync(dest)) {
    // A backup left behind by "delete incomplete" (copy backup succeeded, then
    // deleting the source failed) may replace the leftover source directory
    // when it is the same identity (or an unreadable partial leftover).
    let markerExists = false;
    try { markerExists = fs.existsSync(path.join(backupDir, "delete-incomplete.json")); } catch { markerExists = false; }
    if (!markerExists) {
      throw new AgentIdentityError("IDENTITY_RESTORE_CONFLICT", `目标身份已存在，拒绝覆盖：${manifest.slug}`);
    }
    let existingUid: string | null = null;
    try {
      const cfg = parseJsonText(fs.readFileSync(path.join(dest, "identity.json"), "utf8")) as { uid?: unknown };
      if (typeof cfg.uid === "string") existingUid = cfg.uid;
    } catch { existingUid = null; }
    if (existingUid !== null && existingUid !== manifest.uid) {
      throw new AgentIdentityError("IDENTITY_RESTORE_CONFLICT", `目标身份已存在且并非该备份的残留，拒绝覆盖：${manifest.slug}`);
    }
    const aside = path.join(input.identitiesDir, `.restore-leftover-${manifest.slug}-${randomBytes(4).toString("hex")}`);
    try {
      fs.renameSync(dest, aside);
      leftoverDir = aside;
    } catch (err) {
      throw new AgentIdentityError("STATE_IO_ERROR", `恢复身份失败：目标位置有上次删除未完成的残留目录且无法移走（${errorText(err)}）；请关闭占用后重试，备份仍保留。`);
    }
  }
  let restoredLocks = 0;
  let restoredPending = 0;
  let clearedDetached = 0;
  try {
    // 1. Copy identity into place (copy, keep backup intact).
    fs.mkdirSync(input.identitiesDir, { recursive: true });
    fs.cpSync(backedIdentity, dest, { recursive: true, errorOnExist: true, force: false });
    // 2. Restore detached references (skip if the target file already exists).
    const restoreRefs = (sub: "sessions" | "pending"): number => {
      const srcDir = path.join(backupDir, "references", sub);
      const destDir = path.join(input.stateDir, sub);
      let count = 0;
      if (!fs.existsSync(srcDir)) return 0;
      fs.mkdirSync(destDir, { recursive: true });
      for (const name of fs.readdirSync(srcDir)) {
        if (!name.endsWith(".json")) continue;
        const src = path.join(srcDir, name);
        const target = path.join(destDir, name);
        if (fs.existsSync(target)) continue;
        fs.copyFileSync(src, target);
        count += 1;
        if (sub === "sessions") {
          // Clear the detached trace for each restored session, scoped to this backup.
          let sessionId: string | null = null;
          try {
            const parsed: unknown = parseJsonText(fs.readFileSync(src, "utf8"));
            const sid = parsed && typeof parsed === "object" && !Array.isArray(parsed)
              ? (parsed as Record<string, unknown>)["session_id"]
              : undefined;
            if (typeof sid === "string" && sid.trim() !== "") sessionId = sid;
          } catch { sessionId = null; }
          if (sessionId !== null && clearDetachedSessionRecord(input.stateDir, sessionId, backupId)) clearedDetached += 1;
        }
      }
      return count;
    };
    restoredLocks = restoreRefs("sessions");
    restoredPending = restoreRefs("pending");
  } catch (err) {
    // Roll back the identity copy if identity/reference restoration failed midway.
    try { fs.rmSync(dest, { recursive: true, force: true }); } catch { /* best effort */ }
    if (leftoverDir !== null) {
      try { fs.renameSync(leftoverDir, dest); } catch { /* best effort */ }
    }
    if (err instanceof AgentIdentityError) throw err;
    throw new AgentIdentityError("STATE_IO_ERROR", `恢复身份失败：${errorText(err)}`);
  }
  // Restore succeeded: drop the leftover of the failed delete and the marker.
  if (leftoverDir !== null) {
    try { fs.rmSync(leftoverDir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  try { fs.rmSync(path.join(backupDir, "delete-incomplete.json"), { force: true }); } catch { /* best effort */ }
  return { identityId: manifest.slug, uid: manifest.uid, restoredLocks, restoredPending, clearedDetached };
}

/**
 * P0-3: restore one session lock from a backup into the active sessions dir.
 * Requires the current identity to exist with the manifest's uid; refuses to
 * overwrite an existing lock; clears the detached record for this backup.
 */
export function rebindIdentitySession(input: {
  backup: string;
  sessionId: string;
  identitiesDir: string;
  stateDir: string;
}): IdentityRebindResult {
  const { identitiesDir, stateDir, sessionId } = input;
  if (typeof sessionId !== "string" || sessionId.trim() === "") {
    throw new AgentIdentityError("INVALID_ARGS", "rebind 需要非空的 session id（--session <sessionId>）。");
  }
  const backupDir = resolveBackupDir({ backup: input.backup, stateDir });
  const backupId = path.basename(backupDir);
  const manifest = readBackupManifest(backupDir);
  // The current identity must exist and still be the same identity (uid).
  const current = loadTarget(identitiesDir, manifest.slug);
  if (current.uid !== manifest.uid) {
    throw new AgentIdentityError(
      "IDENTITY_RESTORE_INVALID",
      `当前身份 ${manifest.slug} 的 uid 与备份 manifest 不一致，拒绝恢复会话锁。`
    );
  }
  // Locate the lock in the backup by its record's session_id (not only filename).
  const refsDir = path.join(backupDir, "references", "sessions");
  let srcFile: string | null = null;
  let lockRec: Record<string, unknown> | null = null;
  if (fs.existsSync(refsDir)) {
    for (const name of fs.readdirSync(refsDir).sort()) {
      if (!name.endsWith(".json")) continue;
      const file = path.join(refsDir, name);
      let rec: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = parseJsonText(fs.readFileSync(file, "utf8"));
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) rec = parsed as Record<string, unknown>;
      } catch { rec = null; }
      if (rec && rec["session_id"] === sessionId) {
        srcFile = file;
        lockRec = rec;
        break;
      }
    }
  }
  if (srcFile === null || lockRec === null) {
    throw new AgentIdentityError("IDENTITY_RESTORE_NOT_FOUND", `备份 ${backupId} 中没有会话 ${sessionId} 的锁记录。`);
  }
  if (lockRec["identity_uid"] !== manifest.uid) {
    throw new AgentIdentityError("IDENTITY_RESTORE_INVALID", "备份中的会话锁与身份 manifest 的 uid 不一致，拒绝恢复。");
  }
  const destFile = sessionLockPath(stateDir, sessionId);
  if (fs.existsSync(destFile)) {
    throw new AgentIdentityError("IDENTITY_RESTORE_CONFLICT", `目标会话锁已存在，拒绝覆盖：${sessionId}`);
  }
  try {
    fs.mkdirSync(path.dirname(destFile), { recursive: true });
    fs.copyFileSync(srcFile, destFile, fs.constants.COPYFILE_EXCL);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      throw new AgentIdentityError("IDENTITY_RESTORE_CONFLICT", `目标会话锁已存在，拒绝覆盖：${sessionId}`);
    }
    throw new AgentIdentityError("STATE_IO_ERROR", `恢复会话锁失败：${errorText(err)}`);
  }
  let detachedRecordRemoved = false;
  try {
    detachedRecordRemoved = clearDetachedSessionRecord(stateDir, sessionId, backupId);
  } catch (err) {
    throw new AgentIdentityError("STATE_IO_ERROR", `会话锁已恢复，但清除解绑记录失败：${errorText(err)}`);
  }
  return { identityId: manifest.slug, uid: manifest.uid, sessionId, lockFile: path.basename(destFile), detachedRecordRemoved };
}
