import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import {
  makeTempDir,
  rmrf,
  makeIdentityDir,
  writeIdentity,
  writeFile,
  TEST_UID,
} from "./helpers.js";
import { loadIdentity } from "../src/identity.js";
import { runWake } from "../src/wake.js";
import {
  bindSession,
  readSessionLock,
  sessionLockPath,
} from "../src/session.js";
import { sha256Hex } from "../src/util/text.js";

function makeStateDir(root: string): string {
  return path.join(root, "state");
}

function runBindChild(
  stateDir: string,
  sessionId: string,
  uid: string
): Promise<string> {
  const childPath = fileURLToPath(
    new URL("./fixtures/bind-child.js", import.meta.url)
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childPath, stateDir, sessionId, uid], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(`child exit ${code}: ${err}`));
      else resolve(out);
    });
  });
}

test("bindSession writes a session lock file", () => {
  const root = makeTempDir();
  const stateDir = makeStateDir(root);
  const r = bindSession(stateDir, "s1", TEST_UID, "test", "digest");
  assert.equal(r.created, true);
  const lock = readSessionLock(stateDir, "s1");
  assert.equal(lock?.schema, 1);
  assert.equal(lock?.session_id, "s1");
  assert.equal(lock?.identity_uid, TEST_UID);
  assert.equal(lock?.identity_id, "test");
  assert.equal(lock?.persona_digest, "digest");
  assert.ok(lock?.bound_at);
  rmrf(root);
});

test("bindSession is idempotent for the same uid", () => {
  const root = makeTempDir();
  const stateDir = makeStateDir(root);
  bindSession(stateDir, "s1", TEST_UID, "test", "digest");
  const r = bindSession(stateDir, "s1", TEST_UID, "test", "digest");
  assert.equal(r.created, false);
  rmrf(root);
});

test("bindSession rejects a different uid", () => {
  const root = makeTempDir();
  const stateDir = makeStateDir(root);
  bindSession(stateDir, "s1", TEST_UID, "test", "digest");
  assert.throws(
    () => bindSession(stateDir, "s1", "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d12", "other", "digest"),
    (err: { code?: string }) => err.code === "SESSION_IDENTITY_LOCKED"
  );
  rmrf(root);
});

test("corrupt session lock throws SESSION_STATE_CORRUPT", () => {
  const root = makeTempDir();
  const stateDir = makeStateDir(root);
  const p = sessionLockPath(stateDir, "s1");
  writeFile(p, "{ not json");
  assert.throws(
    () => readSessionLock(stateDir, "s1"),
    (err: { code?: string }) => err.code === "SESSION_STATE_CORRUPT"
  );
  rmrf(root);
});

test("concurrent binding has exactly one winner", async () => {
  const root = makeTempDir();
  const stateDir = makeStateDir(root);
  const results = await Promise.all([
    runBindChild(stateDir, "s1", "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa"),
    runBindChild(stateDir, "s1", "bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb"),
  ]);
  const created = results.filter((r) => r.includes("CREATED")).length;
  const locked = results.filter((r) => r.includes("SESSION_IDENTITY_LOCKED")).length;
  assert.equal(created, 1);
  assert.equal(locked, 1);
  rmrf(root);
});

test("dry-run does not write a session lock", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  const stateDir = makeStateDir(root);
  const cfg = loadIdentity(dir);
  await runWake({
    identityDir: dir,
    cfg,
    wakeConfig: null,
    stateDir,
    sessionId: "s1",
    dryRun: true,
  });
  assert.equal(readSessionLock(stateDir, "s1"), null);
  rmrf(root);
});

test("real wake binds the session", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  const stateDir = makeStateDir(root);
  const cfg = loadIdentity(dir);
  const personaDigest = sha256Hex("P");
  await runWake({ identityDir: dir, cfg, wakeConfig: null, stateDir, sessionId: "s1" });
  const lock = readSessionLock(stateDir, "s1");
  assert.equal(lock?.identity_uid, TEST_UID);
  assert.equal(lock?.identity_id, "test");
  assert.equal(lock?.persona_digest, personaDigest);
  rmrf(root);
});

test("wake on a session bound to another uid throws", async () => {
  const root = makeTempDir();
  const stateDir = makeStateDir(root);
  const dirA = makeIdentityDir(root, "a");
  writeIdentity(dirA, { id: "a" });
  writeFile(path.join(dirA, "persona", "00-base.md"), "P");
  await runWake({
    identityDir: dirA,
    cfg: loadIdentity(dirA),
    wakeConfig: null,
    stateDir,
    sessionId: "s1",
  });
  const dirB = makeIdentityDir(root, "b");
  writeIdentity(dirB, {
    id: "b",
    uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d12",
  });
  writeFile(path.join(dirB, "persona", "00-base.md"), "P");
  await assert.rejects(
    () =>
      runWake({
        identityDir: dirB,
        cfg: loadIdentity(dirB),
        wakeConfig: null,
        stateDir,
        sessionId: "s1",
      }),
    (err: { code?: string }) => err.code === "SESSION_IDENTITY_LOCKED"
  );
  rmrf(root);
});

test("persona change warns PERSONA_CHANGED without relocking", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "persona", "00-base.md"), "P1");
  const stateDir = makeStateDir(root);
  await runWake({
    identityDir: dir,
    cfg: loadIdentity(dir),
    wakeConfig: null,
    stateDir,
    sessionId: "s1",
  });
  writeFile(path.join(dir, "persona", "00-base.md"), "P2");
  const r = await runWake({
    identityDir: dir,
    cfg: loadIdentity(dir),
    wakeConfig: null,
    stateDir,
    sessionId: "s1",
  });
  assert.ok(r.warnings.includes("PERSONA_CHANGED"));
  const lock = readSessionLock(stateDir, "s1");
  assert.equal(lock?.identity_uid, TEST_UID);
  rmrf(root);
});
