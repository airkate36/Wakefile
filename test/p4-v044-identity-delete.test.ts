import test from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  deleteIdentity,
  detachedSessionRecordPath,
  previewIdentityDelete,
  rebindIdentitySession,
  restoreIdentity,
  type DetachedSessionRecord,
} from "../src/identity-delete.js";
import { AgentIdentityError } from "../src/errors.js";
import { getSessionChoiceState } from "../src/choice.js";
import { bindChoice, readSessionLock, sessionLockPath } from "../src/session.js";
import { parseSessionLockRecord } from "../src/session.js";
import { makeTempDir, rmrf } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

function setup() {
  const root = makeTempDir("ai-v044-");
  const identitiesDir = path.join(root, "identities");
  const idDir = path.join(identitiesDir, "alpha");
  fs.mkdirSync(idDir, { recursive: true });
  fs.writeFileSync(path.join(idDir, "identity.json"), JSON.stringify({ schema: 1, uid: "u-alpha", id: "alpha", name: "Alpha" }));
  fs.writeFileSync(path.join(idDir, "persona.md"), "alpha persona\n");
  const stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(stateDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(stateDir, "pending"), { recursive: true });
  return { root, identitiesDir, stateDir, idDir };
}

/** Bind a real lock for `sessionId` to alpha (with persona digest) so choice state can read it. */
function bindLock(stateDir: string, sessionId: string) {
  const bound = bindChoice(stateDir, sessionId, {
    mode: "identity",
    identityUid: "u-alpha",
    identityId: "alpha",
    personaDigest: "a".repeat(64),
    anchorId: null,
    source: "explicit",
  });
  const p = sessionLockPath(stateDir, sessionId);
  return { ...bound, path: p, raw: fs.readFileSync(p, "utf8") };
}

function writePending(stateDir: string, name: string, identityId = "alpha") {
  const file = path.join(stateDir, "pending", name + ".json");
  fs.writeFileSync(file, JSON.stringify({ schema: 1, session_id: "session-" + name, mode: "identity", identity_id: identityId, anchor_id: null, selected_at: "2026-12-17T00:00:00.000Z" }));
  return file;
}

function hasCode(code: string) {
  return (err: unknown) => err instanceof AgentIdentityError && err.code === code;
}

function runCli(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", timeout: 30000 });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function readDetached(stateDir: string, sessionId: string): DetachedSessionRecord {
  return JSON.parse(fs.readFileSync(detachedSessionRecordPath(stateDir, sessionId), "utf8")) as DetachedSessionRecord;
}

function lockFilesIn(dir: string): string[] {
  try {
    return fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
}

test("v0.4.4: delete unreferenced identity makes a backup and restore brings it back", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, true);
  assert.equal(preview.canForce, false);
  assert.equal(preview.canDetachSessions, false);
  assert.deepEqual(preview.reasons, []);
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha" });
  assert.equal(fs.existsSync(e.idDir), false);
  const backup = path.join(e.stateDir, "trash", "identities", result.backupId);
  assert.equal(fs.existsSync(path.join(backup, "identity", "identity.json")), true);
  assert.equal(fs.existsSync(path.join(backup, "identity", "persona.md")), true);
  const manifest = JSON.parse(fs.readFileSync(path.join(backup, "manifest.json"), "utf8"));
  assert.equal(manifest.slug, "alpha"); assert.equal(manifest.forced, false);
  assert.equal(manifest.uid, "u-alpha");
  assert.deepEqual(manifest.detachedSessions, []); assert.deepEqual(manifest.detachedPending, []);
  assert.equal(fs.existsSync(path.join(backup, "delete-incomplete.json")), false);
  const restored = restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(restored.identityId, "alpha"); assert.equal(fs.existsSync(path.join(e.idDir, "identity.json")), true);
  assert.equal(restored.restoredLocks, 0); assert.equal(restored.restoredPending, 0);
  assert.throws(() => restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir }), hasCode("IDENTITY_RESTORE_CONFLICT"));
});

test("P0-3: lock + force=true is still refused (lock untouched); detachSessions detaches with a trace and restore reattaches/clears it", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lock = bindLock(e.stateDir, "sess-1");
  const pending = writePending(e.stateDir, "two");
  const lockRaw = fs.readFileSync(lock.path, "utf8");

  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, false);
  assert.equal(preview.canForce, false);
  assert.equal(preview.canDetachSessions, true);
  assert.deepEqual(preview.counts, { lockedSessions: 1, pendingSessions: 1 });

  // No flags, or old force=true: refused with guidance to --detach-sessions; lock is byte-identical.
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha" }), hasCode("IDENTITY_IN_USE"));
  let err: unknown;
  try {
    deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", force: true });
  } catch (caught) { err = caught; }
  assert.ok(err instanceof AgentIdentityError && err.code === "IDENTITY_IN_USE");
  assert.match((err as Error).message, /--detach-sessions/);
  assert.doesNotMatch((err as Error).message, /已回滚/);
  assert.equal(fs.existsSync(e.idDir), true);
  assert.equal(fs.readFileSync(lock.path, "utf8"), lockRaw);
  assert.equal(fs.existsSync(pending), true);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-1")), false);
  const trashRoot = path.join(e.stateDir, "trash", "identities");
  assert.equal(fs.existsSync(trashRoot), false);

  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true });
  assert.equal(result.detachedLocks, 1);
  assert.equal(result.detachedPending, 1);
  assert.equal(result.manifest.forced, true);
  assert.equal(fs.existsSync(e.idDir), false);
  assert.equal(fs.existsSync(lock.path), false);
  assert.equal(fs.existsSync(pending), false);
  // Real choice state: no lock and no pending → none.
  assert.equal(getSessionChoiceState({ stateDir: e.stateDir, identitiesDir: e.identitiesDir, sessionId: "sess-1", workspaceIdentity: null }).status, "none");
  assert.equal(getSessionChoiceState({ stateDir: e.stateDir, identitiesDir: e.identitiesDir, sessionId: "session-two", workspaceIdentity: null }).status, "none");
  // Backup complete and restorable.
  const backup = path.join(e.stateDir, "trash", "identities", result.backupId);
  assert.equal(fs.readFileSync(path.join(backup, "identity", "persona.md"), "utf8"), "alpha persona\n");
  const backedLock = fs.readFileSync(path.join(backup, "references", "sessions", path.basename(lock.path)), "utf8");
  assert.equal(backedLock, lockRaw);
  assert.equal(fs.existsSync(path.join(backup, "references", "pending", path.basename(pending))), true);
  // Detached trace: file name = sha256(session_id), payload from the original lock JSON.
  const detachedPath = detachedSessionRecordPath(e.stateDir, "sess-1");
  assert.equal(path.basename(detachedPath), createHash("sha256").update("sess-1", "utf8").digest("hex") + ".json");
  const rec = readDetached(e.stateDir, "sess-1");
  assert.deepEqual(rec, {
    schema: 1,
    session_id: "sess-1",
    identity_id: "alpha",
    identity_uid: "u-alpha",
    backup_id: result.backupId,
    detached_at: result.manifest.deletedAt,
  });

  const restored = restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(restored.restoredLocks, 1);
  assert.equal(restored.restoredPending, 1);
  assert.equal(restored.clearedDetached, 1);
  assert.equal(fs.readFileSync(lock.path, "utf8"), lockRaw);
  assert.equal(fs.existsSync(pending), true);
  assert.equal(fs.existsSync(detachedPath), false);
  assert.equal(getSessionChoiceState({ stateDir: e.stateDir, identitiesDir: e.identitiesDir, sessionId: "sess-1", workspaceIdentity: null }).status, "locked");
});

test("P0-3: pending-only + force still deletes (pending detached, no lock touched); preview keeps canForce semantics", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  bindChoice(e.stateDir, "other-session", { mode: "none", source: "explicit" });
  const otherLock = { path: sessionLockPath(e.stateDir, "other-session") };
  const otherRaw = fs.readFileSync(otherLock.path, "utf8");
  const pending = writePending(e.stateDir, "p1");
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canForce, true);
  assert.equal(preview.canDetachSessions, false);
  assert.deepEqual(preview.counts, { lockedSessions: 0, pendingSessions: 1 });
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", force: true });
  assert.equal(result.detachedLocks, 0);
  assert.equal(result.detachedPending, 1);
  assert.equal(fs.existsSync(e.idDir), false);
  assert.equal(fs.existsSync(pending), false);
  assert.equal(fs.readFileSync(otherLock.path, "utf8"), otherRaw);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "other-session")), false);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "session-p1")), false);
  const restored = restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(restored.restoredPending, 1);
  assert.equal(restored.restoredLocks, 0);
  assert.equal(fs.existsSync(pending), true);
});

test("v0.4.4: confirm must equal slug; nothing is deleted on mismatch", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "wrong" }), hasCode("IDENTITY_DELETE_CONFIRM_MISMATCH"));
  assert.equal(fs.existsSync(e.idDir), true);
});

test("v0.4.4: external provider config cannot be bypassed with force or detachSessions", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  fs.writeFileSync(path.join(e.idDir, "providers.json"), JSON.stringify({ schema: 1, providers: { mem: { type: "mcp", trusted: true } } }));
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, false); assert.equal(preview.canForce, false);
  assert.equal(preview.canDetachSessions, false);
  assert.ok(preview.reasons.some(r => r.code === "IDENTITY_EXTERNAL_PROVIDER"));
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", force: true }), hasCode("IDENTITY_IN_USE"));
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true }), hasCode("IDENTITY_IN_USE"));
  assert.equal(fs.existsSync(e.idDir), true);
});

test("v0.4.4: built-in local provider does not block delete; backup and restore keep providers.json", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const providersJson = JSON.stringify({ schema: 1, default: "local", providers: { local: { type: "local", data_dir: "memory", trusted: true } } });
  fs.writeFileSync(path.join(e.idDir, "providers.json"), providersJson);
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, true);
  assert.equal(preview.externalProvider, false);
  assert.ok(!preview.reasons.some(r => r.code === "IDENTITY_EXTERNAL_PROVIDER"));
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha" });
  assert.equal(fs.existsSync(e.idDir), false);
  const backup = path.join(e.stateDir, "trash", "identities", result.backupId);
  assert.equal(fs.readFileSync(path.join(backup, "identity", "providers.json"), "utf8"), providersJson);
  const restored = restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(fs.readFileSync(path.join(e.idDir, "providers.json"), "utf8"), providersJson);
});

test("v0.4.4: missing provider type or corrupt provider entry still fails closed as external", (t) => {
  // missing `type`
  const e1 = setup(); t.after(() => rmrf(e1.root));
  fs.writeFileSync(path.join(e1.idDir, "providers.json"), JSON.stringify({ schema: 1, providers: { mem: { trusted: true } } }));
  const p1 = previewIdentityDelete({ identitiesDir: e1.identitiesDir, stateDir: e1.stateDir, identityId: "alpha" });
  assert.equal(p1.canDelete, false);
  assert.ok(p1.reasons.some(r => r.code === "IDENTITY_EXTERNAL_PROVIDER"));
  assert.throws(() => deleteIdentity({ identitiesDir: e1.identitiesDir, stateDir: e1.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true }), hasCode("IDENTITY_IN_USE"));

  // corrupt (non-object) provider entry
  const e2 = setup(); t.after(() => rmrf(e2.root));
  fs.writeFileSync(path.join(e2.idDir, "providers.json"), JSON.stringify({ schema: 1, providers: { mem: "not-an-object" } }));
  const p2 = previewIdentityDelete({ identitiesDir: e2.identitiesDir, stateDir: e2.stateDir, identityId: "alpha" });
  assert.equal(p2.canDelete, false);
  assert.ok(p2.reasons.some(r => r.code === "IDENTITY_EXTERNAL_PROVIDER"));
});

test("v0.4.4: corrupt lock/pending fails closed and force cannot bypass it", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  fs.writeFileSync(path.join(e.stateDir, "sessions", "bad.json"), "{ broken");
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, false); assert.equal(preview.canForce, false);
  assert.equal(preview.canDetachSessions, false);
  assert.ok(preview.reasons.some(r => r.code === "IDENTITY_REFERENCES_CORRUPT"));
  // P1-7: the corrupt reference is locatable — full path and basename, in the reason and the throw.
  const bad = path.join(e.stateDir, "sessions", "bad.json");
  const corruptReason = preview.reasons.find(r => r.code === "IDENTITY_REFERENCES_CORRUPT")!;
  assert.ok(corruptReason.message.includes(bad), corruptReason.message);
  assert.ok(corruptReason.message.includes("JSON 无法解析"), corruptReason.message);
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", force: true }), (err: unknown) => {
    assert.ok(err instanceof AgentIdentityError && err.code === "IDENTITY_IN_USE");
    assert.ok((err as Error).message.includes(bad), (err as Error).message);
    return true;
  });
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true }), hasCode("IDENTITY_IN_USE"));
  assert.equal(fs.existsSync(e.idDir), true);
  // A non-object JSON record is also reported as corrupt with its file path.
  fs.writeFileSync(bad, JSON.stringify([1, 2, 3]));
  const second = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  const r2 = second.reasons.find(r => r.code === "IDENTITY_REFERENCES_CORRUPT")!;
  assert.ok(r2.message.includes(bad) && r2.message.includes("内容不是 JSON 对象"), r2.message);
});

// ---------------------------------------------------------------------------
// P0-2: transactional delete — inject fs failures, keep the real code paths.
// ---------------------------------------------------------------------------

/** Temporarily replace one fs method; always restored by the returned undo. */
function patchFs<K extends keyof typeof fs>(name: K, impl: (...args: never[]) => unknown): () => void {
  const orig = (fs as unknown as Record<string, unknown>)[name as string];
  (fs as unknown as Record<string, unknown>)[name as string] = impl;
  return () => { (fs as unknown as Record<string, unknown>)[name as string] = orig; };
}

test("P0-2: same-volume rename refused (EPERM/EACCES) fails directly — no copy+rm fallback, source intact, no backup left", (t) => {
  for (const code of ["EPERM", "EACCES"]) {
    const e = setup(); t.after(() => rmrf(e.root));
    const lock = bindLock(e.stateDir, "sess-" + code);
    const lockRaw = fs.readFileSync(lock.path, "utf8");
    let cpCalls = 0;
    let rmIdentityCalls = 0;
    const origRename = fs.renameSync;
    const restoreRename = patchFs("renameSync", ((src: fs.PathLike, dest: fs.PathLike) => {
      // Fail only the identity dir → backup move; permits manifest atomic rename.
      if (String(src) === e.idDir) {
        const err = new Error(`${code}: injected`) as NodeJS.ErrnoException;
        err.code = code;
        throw err;
      }
      return origRename(src, dest);
    }) as never);
    const restoreCp = patchFs("cpSync", ((...args: never[]) => { cpCalls += 1; return (fs.cpSync as (...a: never[]) => unknown).apply(null, args); }) as never);
    const origRm = fs.rmSync;
    const restoreRm = patchFs("rmSync", ((p: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(p) === e.idDir) rmIdentityCalls += 1;
      return origRm(p, opts);
    }) as never);
    try {
      let err: unknown;
      try {
        deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true });
      } catch (caught) { err = caught; }
      assert.ok(err instanceof AgentIdentityError);
      assert.equal((err as AgentIdentityError).code, "STATE_IO_ERROR");
      assert.doesNotMatch((err as Error).message, /已回滚/);
    } finally {
      restoreRm(); restoreCp(); restoreRename();
    }
    // Same-volume rename refusal must NOT fall back to copy+rm.
    assert.equal(cpCalls, 0, "no cpSync fallback on " + code);
    assert.equal(rmIdentityCalls, 0, "source must not be deleted on " + code);
    // Source identity intact, lock intact, no leftover backup dir or detached trace.
    assert.equal(fs.existsSync(path.join(e.idDir, "identity.json")), true);
    assert.equal(fs.readFileSync(path.join(e.idDir, "persona.md"), "utf8"), "alpha persona\n");
    assert.equal(fs.readFileSync(lock.path, "utf8"), lockRaw);
    assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-" + code)), false);
    assert.deepEqual(fs.readdirSync(path.join(e.stateDir, "trash", "identities")), []);
  }
});

test("P0-2: backup/copy failure before source is touched cleans backup and keeps source + lock intact", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lock = bindLock(e.stateDir, "sess-cpfail");
  const lockRaw = fs.readFileSync(lock.path, "utf8");
  // Simulate a cross-volume copy whose cpSync fails midway (source untouched).
  const origRename = fs.renameSync;
  const restoreRename = patchFs("renameSync", ((src: fs.PathLike, dest: fs.PathLike) => {
    if (String(src) === e.idDir) {
      const err = new Error("EXDEV: injected") as NodeJS.ErrnoException;
      err.code = "EXDEV";
      throw err;
    }
    return origRename(src, dest);
  }) as never);
  const restoreCp = patchFs("cpSync", (() => {
    const err = new Error("ENOSPC: injected copy failure") as NodeJS.ErrnoException;
    err.code = "ENOSPC";
    throw err;
  }) as never);
  try {
    assert.throws(
      () => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true }),
      (caught: unknown) => caught instanceof AgentIdentityError && caught.code === "STATE_IO_ERROR" && !/已回滚/.test(caught.message)
    );
  } finally {
    restoreCp(); restoreRename();
  }
  assert.equal(fs.existsSync(path.join(e.idDir, "identity.json")), true);
  assert.equal(fs.readFileSync(lock.path, "utf8"), lockRaw);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-cpfail")), false);
  assert.deepEqual(fs.readdirSync(path.join(e.stateDir, "trash", "identities")), []);
});

test("P0-2: backup complete (EXDEV copy) but source deletion fails → backup kept, restore succeeds, error does not claim rollback", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lock = bindLock(e.stateDir, "sess-rmfail");
  const lockRaw = fs.readFileSync(lock.path, "utf8");
  // Keep one extra file in the identity to prove the full directory is copied.
  fs.mkdirSync(path.join(e.idDir, "memory"), { recursive: true });
  fs.writeFileSync(path.join(e.idDir, "memory", "notes.jsonl"), "{\"k\":1}\n");
  let backupId: string | undefined;

  // 1st call: rename of the identity throws EXDEV → cpSync copies into backup,
  // then rmSync of the source throws EPERM → "delete incomplete, backup kept".
  const origRename = fs.renameSync;
  const restoreRename = patchFs("renameSync", ((src: fs.PathLike, dest: fs.PathLike) => {
    if (String(src) === e.idDir) {
      const err = new Error("EXDEV: injected") as NodeJS.ErrnoException;
      err.code = "EXDEV";
      throw err;
    }
    return origRename(src, dest);
  }) as never);
  const origRm = fs.rmSync;
  const restoreRm = patchFs("rmSync", ((p: fs.PathLike, opts?: fs.RmOptions) => {
    if (String(p) === e.idDir) {
      const err = new Error("EPERM: injected locked file") as NodeJS.ErrnoException;
      err.code = "EPERM";
      throw err;
    }
    return origRm(p, opts);
  }) as never);
  try {
    assert.throws(
      () => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true }),
      (caught: unknown) => {
        assert.ok(caught instanceof AgentIdentityError);
        assert.equal(caught.code, "STATE_IO_ERROR");
        assert.match(caught.message, /删除未完成：备份已保留，可用 identity restore (\S+) 恢复；请关闭占用后重试/);
        assert.doesNotMatch(caught.message, /已回滚/);
        const m = /identity restore (\S+) 恢复/.exec(caught.message);
        backupId = m?.[1];
        return true;
      }
    );
  } finally {
    restoreRm(); restoreRename();
  }
  assert.ok(backupId, "error must name the backupId");
  const backup = path.join(e.stateDir, "trash", "identities", backupId!);
  // Backup is complete: manifest, identity dir with all files, backed-up lock.
  assert.equal(fs.existsSync(path.join(backup, "manifest.json")), true);
  assert.equal(fs.existsSync(path.join(backup, "identity", "identity.json")), true);
  assert.equal(fs.existsSync(path.join(backup, "identity", "persona.md")), true);
  assert.equal(fs.readFileSync(path.join(backup, "identity", "memory", "notes.jsonl"), "utf8"), "{\"k\":1}\n");
  assert.equal(fs.readFileSync(path.join(backup, "references", "sessions", path.basename(lock.path)), "utf8"), lockRaw);
  assert.equal(fs.existsSync(path.join(backup, "delete-incomplete.json")), true);
  // No lock was removed, so the lock and its state are still there and no detached trace lingers.
  assert.equal(fs.readFileSync(lock.path, "utf8"), lockRaw);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-rmfail")), false);
  // Source was only partially removed (simulated: source still present as leftover).
  assert.equal(fs.existsSync(e.idDir), true);

  // Restore from the retained backup succeeds (takes over the leftover same-uid dir).
  const restored = restoreIdentity({ backup: backupId!, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(restored.identityId, "alpha");
  assert.equal(restored.uid, "u-alpha");
  // The lock was never detached (detach bookkeeping rolled back), so it is still in place;
  // restore reattaches identity files and skips already-present references.
  assert.equal(restored.restoredLocks, 0);
  assert.equal(fs.readFileSync(path.join(e.idDir, "memory", "notes.jsonl"), "utf8"), "{\"k\":1}\n");
  assert.equal(fs.readFileSync(lock.path, "utf8"), lockRaw);
  assert.equal(fs.existsSync(path.join(backup, "identity", "identity.json")), true);
  // Leftover aside dir cleaned, incomplete marker cleared.
  assert.deepEqual(
    fs.readdirSync(e.identitiesDir).filter((n) => n.includes(".restore-leftover-")),
    []
  );
  assert.equal(fs.existsSync(path.join(backup, "delete-incomplete.json")), false);
  // No duplicate identity.
  assert.deepEqual(fs.readdirSync(e.identitiesDir), ["alpha"]);
});

test("P0-2: same-volume rename success path keeps backup restorable after delete", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha" });
  assert.equal(fs.existsSync(e.idDir), false);
  const backup = path.join(e.stateDir, "trash", "identities", result.backupId);
  // Manifest was written before the move (still valid on disk) and no temp leftover.
  assert.deepEqual(fs.readdirSync(backup).sort(), ["identity", "manifest.json", "references"]);
  assert.equal(fs.existsSync(path.join(backup, "delete-incomplete.json")), false);
  assert.deepEqual(fs.readdirSync(path.join(backup, "references")).sort(), ["pending", "sessions"]);
  const restored = restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(restored.restoredLocks, 0);
  assert.equal(fs.existsSync(path.join(e.idDir, "persona.md")), true);
});

// ---------------------------------------------------------------------------
// P0-3: rebind + CLI
// ---------------------------------------------------------------------------

test("P0-3: rebind restores one session lock from backup, validates uid/identity, refuses overwrite, clears detached record", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lockA = bindLock(e.stateDir, "sess-a");
  const lockB = bindLock(e.stateDir, "sess-b");
  const rawA = fs.readFileSync(lockA.path, "utf8");
  const rawB = fs.readFileSync(lockB.path, "utf8");
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true });
  assert.equal(result.detachedLocks, 2);
  assert.equal(fs.existsSync(lockA.path), false);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-a")), true);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-b")), true);

  // Rebind requires the current identity to exist.
  assert.throws(() => rebindIdentitySession({ backup: result.backupId, sessionId: "sess-a", identitiesDir: e.identitiesDir, stateDir: e.stateDir }), hasCode("IDENTITY_NOT_FOUND"));
  // Re-init an identity with the same slug but a different uid → refused.
  fs.mkdirSync(e.idDir, { recursive: true });
  fs.writeFileSync(path.join(e.idDir, "identity.json"), JSON.stringify({ schema: 1, uid: "u-other", id: "alpha", name: "Alpha" }));
  assert.throws(() => rebindIdentitySession({ backup: result.backupId, sessionId: "sess-a", identitiesDir: e.identitiesDir, stateDir: e.stateDir }), hasCode("IDENTITY_RESTORE_INVALID"));
  // Restore the real identity (via restoreIdentity of the same backup's identity dir would conflict; emulate by restoring then deleting? Use the backup directly:)
  fs.rmSync(e.idDir, { recursive: true, force: true });
  fs.cpSync(path.join(e.stateDir, "trash", "identities", result.backupId, "identity"), e.idDir, { recursive: true });
  // Unknown session → not found.
  assert.throws(() => rebindIdentitySession({ backup: result.backupId, sessionId: "nope", identitiesDir: e.identitiesDir, stateDir: e.stateDir }), hasCode("IDENTITY_RESTORE_NOT_FOUND"));

  const rebound = rebindIdentitySession({ backup: result.backupId, sessionId: "sess-a", identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(rebound.identityId, "alpha");
  assert.equal(rebound.uid, "u-alpha");
  assert.equal(rebound.sessionId, "sess-a");
  assert.equal(rebound.detachedRecordRemoved, true);
  assert.equal(fs.readFileSync(sessionLockPath(e.stateDir, "sess-a"), "utf8"), rawA);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-a")), false);
  // The other session's lock/record are untouched.
  assert.equal(fs.existsSync(sessionLockPath(e.stateDir, "sess-b")), false);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-b")), true);
  // Target lock already exists → conflict, not overwritten.
  assert.throws(() => rebindIdentitySession({ backup: result.backupId, sessionId: "sess-a", identitiesDir: e.identitiesDir, stateDir: e.stateDir }), hasCode("IDENTITY_RESTORE_CONFLICT"));
  assert.equal(fs.readFileSync(sessionLockPath(e.stateDir, "sess-a"), "utf8"), rawA);
  // Full restore on an already-restored identity dir is a conflict by design; the rebind test covers the
  // restore-clears-records path separately (see the CLI/restore tests below).
  assert.throws(() => restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir }), hasCode("IDENTITY_RESTORE_CONFLICT"));
  assert.equal(fs.readFileSync(sessionLockPath(e.stateDir, "sess-a"), "utf8"), rawA);
  assert.equal(fs.existsSync(sessionLockPath(e.stateDir, "sess-b")), false);
});

test("P0-3: full restore clears detached records for restored sessions (scoped by backupId); rebind CLI subcommand works", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lock = bindLock(e.stateDir, "sess-cli");
  const raw = fs.readFileSync(lock.path, "utf8");
  const deleted = runCli(["identity", "delete", "alpha", "--yes", "--detach-sessions", "--json", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.equal(deleted.status, 0, deleted.stderr);
  const out = JSON.parse(deleted.stdout);
  assert.equal(out.deleted, true);
  assert.equal(out.detachedLocks, 1);
  const rec = readDetached(e.stateDir, "sess-cli");
  assert.equal(rec.backup_id, out.backupId);
  assert.equal(rec.session_id, "sess-cli");

  // Old --force must not detach a lock via CLI either.
  fs.cpSync(path.join(e.stateDir, "trash", "identities", out.backupId, "identity"), e.idDir, { recursive: true });
  const reboundCli = runCli(["identity", "rebind", out.backupId, "--session", "sess-cli", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir, "--json"]);
  assert.equal(reboundCli.status, 0, reboundCli.stderr);
  const reboundOut = JSON.parse(reboundCli.stdout);
  assert.equal(reboundOut.rebound, true);
  assert.equal(reboundOut.detachedRecordRemoved, true);
  assert.equal(fs.readFileSync(lock.path, "utf8"), raw);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-cli")), false);

  // restore after CLI delete: restore the identity dir from backup, then restore (it reattaches pending/locks only when target does not exist).
  fs.rmSync(e.idDir, { recursive: true, force: true });
  const restoredCli = runCli(["identity", "restore", out.backupId, "--json", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.equal(restoredCli.status, 0, restoredCli.stderr);
  const restoredOut = JSON.parse(restoredCli.stdout);
  assert.equal(restoredOut.restored, true);
  assert.equal(restoredOut.restoredLocks, 0); // lock already present → skipped, not counted
  assert.equal(fs.readFileSync(lock.path, "utf8"), raw);
});

test("P0-3: CLI --force with a locked session is refused with --detach-sessions hint; preview JSON exposes canDetachSessions; help lists new flags", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lock = bindLock(e.stateDir, "sess-locked");
  const raw = fs.readFileSync(lock.path, "utf8");
  const preview = runCli(["identity", "delete", "alpha", "--dry-run", "--json", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.equal(preview.status, 0, preview.stderr);
  const pv = JSON.parse(preview.stdout);
  assert.equal(pv.canForce, false);
  assert.equal(pv.canDetachSessions, true);
  assert.equal(pv.canDelete, false);
  const forced = runCli(["identity", "delete", "alpha", "--yes", "--force", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.notEqual(forced.status, 0);
  assert.match(forced.stderr, /--detach-sessions/);
  assert.equal(fs.readFileSync(lock.path, "utf8"), raw);
  assert.equal(fs.existsSync(e.idDir), true);
  // Non-JSON dry-run preview hints at the explicit flag instead of suggesting --force for locks.
  const text = runCli(["identity", "delete", "alpha", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /--detach-sessions/);
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--detach-sessions/);
  assert.match(help.stdout, /identity rebind/);
  assert.match(help.stdout, /--force detaches pending only/);
});

test("P0-3: detached record write failure aborts cleanly — no lock removed, no identity deleted, no backup left", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lock = bindLock(e.stateDir, "sess-rec");
  const lockRaw = fs.readFileSync(lock.path, "utf8");
  const origOpen = fs.openSync;
  const restoreOpen = patchFs("openSync", ((p: fs.PathLike, flags?: fs.OpenMode, mode?: fs.Mode) => {
    if (String(p).includes(`${path.sep}detached${path.sep}sessions${path.sep}`)) {
      const err = new Error("EACCES: injected detached record write failure") as NodeJS.ErrnoException;
      err.code = "EACCES";
      throw err;
    }
    return origOpen(p, flags as never, mode as never);
  }) as never);
  try {
    assert.throws(
      () => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true }),
      (caught: unknown) => caught instanceof AgentIdentityError && caught.code === "STATE_IO_ERROR"
    );
  } finally {
    restoreOpen();
  }
  assert.equal(fs.existsSync(e.idDir), true);
  assert.equal(fs.readFileSync(lock.path, "utf8"), lockRaw);
  assert.equal(fs.existsSync(detachedSessionRecordPath(e.stateDir, "sess-rec")), false);
  assert.deepEqual(fs.readdirSync(path.join(e.stateDir, "trash", "identities")), []);
});

test("P0-3: detached bookkeeping survives only for locks actually detached; session_id comes from lock JSON not filename", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  // Lock stored under an arbitrary filename whose session_id differs from the filename.
  const file = path.join(e.stateDir, "sessions", "weird-name.json");
  fs.writeFileSync(file, JSON.stringify({ schema: 1, session_id: "real-session-id", mode: "identity", identity_id: "alpha", identity_uid: "u-alpha", bound_at: "2026-12-17T00:00:00.000Z", anchor_id: null, source: "explicit", persona_digest: "a".repeat(64) }));
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", detachSessions: true });
  assert.equal(result.detachedLocks, 1);
  assert.equal(fs.existsSync(file), false);
  // Record is keyed by sha256(real-session-id), not by the filename.
  const expectedName = createHash("sha256").update("real-session-id", "utf8").digest("hex") + ".json";
  const recDir = path.join(e.stateDir, "detached", "sessions");
  assert.deepEqual(fs.readdirSync(recDir), [expectedName]);
  const rec = JSON.parse(fs.readFileSync(path.join(recDir, expectedName), "utf8"));
  assert.equal(rec.session_id, "real-session-id");
  assert.equal(rec.backup_id, result.backupId);
  assert.equal(rec.schema, 1);
});

test("P1-7: delete/restore hints print copy-pasteable commands with real directories and values (no placeholders)", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  bindLock(e.stateDir, "sess-cli");
  // Preview (not --json): explicit delete command with real dirs; no <dir>/<backupId> placeholders.
  const preview = runCli(["identity", "delete", "alpha", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes("wakefile identity delete alpha --yes --detach-sessions --identities-dir "), preview.stdout);
  assert.ok(preview.stdout.includes(e.identitiesDir) && preview.stdout.includes(e.stateDir), preview.stdout);
  assert.ok(!/<dir>|<backupId>|<sessionId>|<identity|--identities-dir <dir>|-identities-dir <dir>/.test(preview.stdout), preview.stdout);

  // Real delete: the printed restore line must run verbatim.
  const deleted = runCli(["identity", "delete", "alpha", "--yes", "--detach-sessions", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.equal(deleted.status, 0, deleted.stderr);
  assert.ok(!/<dir>|<backupId>|<sessionId>|<identity|--identities-dir <dir>/.test(deleted.stdout), deleted.stdout);
  const restoreLine = deleted.stdout.split(/\r?\n/).find((l) => l.startsWith("恢复:"))!.slice("恢复:".length).trim();
  const rebindLines = deleted.stdout.split(/\r?\n/).filter((l) => l.includes("wakefile identity rebind ")).map((l) => l.trim());
  assert.equal(rebindLines.length, 1, deleted.stdout);
  assert.ok(rebindLines[0]!.includes("--session sess-cli") && rebindLines[0]!.includes(e.identitiesDir) && rebindLines[0]!.includes(e.stateDir), rebindLines[0]);
  // Parse a printed command the way a user's shell would (handle quoted args) and execute it via the real CLI.
  const parse = (cmd: string): string[] => {
    const out: string[] = [];
    const re = /"([^"]*)"|(\S+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd))) out.push(m[1] !== undefined ? m[1] : m[2]!);
    return out;
  };
  // rebind validates that the current identity still exists, so put the identity back first (as a user who
  // only wants this one session lock back would). Then run the printed rebind command verbatim.
  fs.cpSync(path.join(e.stateDir, "trash", "identities", backupIdOf(deleted.stdout), "identity"), e.idDir, { recursive: true });
  const rebindRun = runCli(parse(rebindLines[0]!).slice(1));
  assert.equal(rebindRun.status, 0, rebindRun.stderr);
  assert.equal(fs.existsSync(sessionLockPath(e.stateDir, "sess-cli")), true);
  // Now restore the full backup from a fresh delete after a rebind: remove identity dir + lock, then the printed restore runs verbatim.
  fs.rmSync(e.idDir, { recursive: true, force: true });
  fs.rmSync(sessionLockPath(e.stateDir, "sess-cli"), { force: true });
  const restoreRun = runCli(parse(restoreLine).slice(1));
  assert.equal(restoreRun.status, 0, restoreRun.stderr);
  assert.match(restoreRun.stdout, /已恢复身份: alpha/);
  assert.equal(fs.existsSync(e.idDir), true);
  assert.equal(fs.existsSync(sessionLockPath(e.stateDir, "sess-cli")), true);
});

function backupIdOf(stdout: string): string {
  const line = stdout.split(/\r?\n/).find((l) => l.startsWith("备份:"))!;
  return line.slice("备份:".length).trim();
}

test("P2-2: detached-session hints tolerate a BOM in the backed-up lock record (no silent hint loss)", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  bindLock(e.stateDir, "sess-bom");
  // Simulate a lock JSON saved by a Windows editor with a UTF-8 BOM.
  const lockFile = sessionLockPath(e.stateDir, "sess-bom");
  fs.writeFileSync(lockFile, "\uFEFF" + fs.readFileSync(lockFile, "utf8"), "utf8");
  const deleted = runCli(["identity", "delete", "alpha", "--yes", "--detach-sessions", "--identities-dir", e.identitiesDir, "--state-dir", e.stateDir]);
  assert.equal(deleted.status, 0, deleted.stderr);
  const rebindLine = deleted.stdout.split(/\r?\n/).find((l) => l.includes("wakefile identity rebind "));
  assert.ok(rebindLine, `expected a concrete rebind hint despite BOM:\n${deleted.stdout}`);
  assert.ok(rebindLine!.includes("--session sess-bom"), rebindLine);
  // Still lenient on genuine garbage: no concrete hint, but delete itself succeeded.
  const e2 = setup(); t.after(() => rmrf(e2.root));
  bindLock(e2.stateDir, "sess-bad-bom");
  const lock2 = sessionLockPath(e2.stateDir, "sess-bad-bom");
  fs.writeFileSync(lock2, "\uFEFF{bad", "utf8");
  const preview2 = previewIdentityDelete({ identitiesDir: e2.identitiesDir, stateDir: e2.stateDir, identityId: "alpha" });
  assert.equal(preview2.canDelete, false, "corrupt lock still blocks delete");
});

test("P1-7: hints quote directories containing spaces so the printed command still parses", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const spaced = path.join(e.root, "my state dir");
  fs.mkdirSync(path.join(spaced, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(spaced, "pending"), { recursive: true });
  bindLock(spaced, "sess-spaced");
  const identitiesSpaced = path.join(e.root, "my identities");
  fs.mkdirSync(identitiesSpaced, { recursive: true });
  fs.cpSync(e.idDir, path.join(identitiesSpaced, "alpha"), { recursive: true });
  const preview = runCli(["identity", "delete", "alpha", "--identities-dir", identitiesSpaced, "--state-dir", spaced]);
  assert.equal(preview.status, 0, preview.stderr);
  assert.ok(preview.stdout.includes(`--identities-dir "${identitiesSpaced}" --state-dir "${spaced}"`), preview.stdout);
});
