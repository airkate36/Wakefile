import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { deleteIdentity, previewIdentityDelete, restoreIdentity } from "../src/identity-delete.js";
import { AgentIdentityError } from "../src/errors.js";
import { makeTempDir, rmrf } from "./helpers.js";

function setup() {
  const root = makeTempDir("ai-v044-");
  const identitiesDir = path.join(root, "identities");
  const idDir = path.join(identitiesDir, "alpha");
  fs.mkdirSync(idDir, { recursive: true });
  fs.writeFileSync(path.join(idDir, "identity.json"), JSON.stringify({ schema: 1, uid: "u-alpha", id: "alpha", name: "Alpha" }));
  const stateDir = path.join(root, "state");
  fs.mkdirSync(path.join(stateDir, "sessions"), { recursive: true });
  fs.mkdirSync(path.join(stateDir, "pending"), { recursive: true });
  return { root, identitiesDir, stateDir, idDir };
}
function writeLock(stateDir: string, name: string, identityId = "alpha", uid = "u-alpha") {
  const file = path.join(stateDir, "sessions", name + ".json");
  fs.writeFileSync(file, JSON.stringify({ schema: 1, session_id: "session-" + name, mode: "identity", identity_id: identityId, identity_uid: uid, anchor_id: null, selected_at: "2026-12-17T00:00:00.000Z", bound_at: "2026-12-17T00:00:00.000Z" }));
  return file;
}
function writePending(stateDir: string, name: string, identityId = "alpha") {
  const file = path.join(stateDir, "pending", name + ".json");
  fs.writeFileSync(file, JSON.stringify({ schema: 1, session_id: "session-" + name, mode: "identity", identity_id: identityId, anchor_id: null, selected_at: "2026-12-17T00:00:00.000Z" }));
  return file;
}
function hasCode(code: string) {
  return (err: unknown) => err instanceof AgentIdentityError && err.code === code;
}

test("v0.4.4: delete unreferenced identity makes a backup and restore brings it back", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, true);
  assert.deepEqual(preview.reasons, []);
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha" });
  assert.equal(fs.existsSync(e.idDir), false);
  const backup = path.join(e.stateDir, "trash", "identities", result.backupId);
  assert.equal(fs.existsSync(path.join(backup, "identity", "identity.json")), true);
  const manifest = JSON.parse(fs.readFileSync(path.join(backup, "manifest.json"), "utf8"));
  assert.equal(manifest.slug, "alpha"); assert.equal(manifest.forced, false);
  const restored = restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(restored.identityId, "alpha"); assert.equal(fs.existsSync(path.join(e.idDir, "identity.json")), true);
  assert.throws(() => restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir }), hasCode("IDENTITY_RESTORE_CONFLICT"));
});

test("v0.4.4: locks/pending block delete; force detaches to backup and restore reattaches them", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  const lock = writeLock(e.stateDir, "one");
  const pending = writePending(e.stateDir, "two");
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, false); assert.equal(preview.canForce, true);
  assert.deepEqual(preview.counts, { lockedSessions: 1, pendingSessions: 1 });
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha" }), hasCode("IDENTITY_IN_USE"));
  assert.equal(fs.existsSync(e.idDir), true); assert.equal(fs.existsSync(lock), true);
  const result = deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", force: true });
  assert.equal(result.detachedLocks, 1); assert.equal(result.detachedPending, 1);
  assert.equal(fs.existsSync(e.idDir), false); assert.equal(fs.existsSync(lock), false); assert.equal(fs.existsSync(pending), false);
  const backup = path.join(e.stateDir, "trash", "identities", result.backupId);
  assert.equal(fs.existsSync(path.join(backup, "references", "sessions", "one.json")), true);
  assert.equal(fs.existsSync(path.join(backup, "references", "pending", "two.json")), true);
  const restored = restoreIdentity({ backup: result.backupId, identitiesDir: e.identitiesDir, stateDir: e.stateDir });
  assert.equal(restored.restoredLocks, 1); assert.equal(restored.restoredPending, 1);
  assert.equal(fs.existsSync(lock), true); assert.equal(fs.existsSync(pending), true);
});

test("v0.4.4: confirm must equal slug; nothing is deleted on mismatch", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "wrong" }), hasCode("IDENTITY_DELETE_CONFIRM_MISMATCH"));
  assert.equal(fs.existsSync(e.idDir), true);
});

test("v0.4.4: external provider config cannot be bypassed with force", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  fs.writeFileSync(path.join(e.idDir, "providers.json"), JSON.stringify({ schema: 1, providers: { mem: { type: "local", trusted: true } } }));
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, false); assert.equal(preview.canForce, false);
  assert.ok(preview.reasons.some(r => r.code === "IDENTITY_EXTERNAL_PROVIDER"));
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", force: true }), hasCode("IDENTITY_IN_USE"));
  assert.equal(fs.existsSync(e.idDir), true);
});

test("v0.4.4: corrupt lock/pending fails closed and force cannot bypass it", (t) => {
  const e = setup(); t.after(() => rmrf(e.root));
  fs.writeFileSync(path.join(e.stateDir, "sessions", "bad.json"), "{ broken");
  const preview = previewIdentityDelete({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha" });
  assert.equal(preview.canDelete, false); assert.equal(preview.canForce, false);
  assert.ok(preview.reasons.some(r => r.code === "IDENTITY_REFERENCES_CORRUPT"));
  assert.throws(() => deleteIdentity({ identitiesDir: e.identitiesDir, stateDir: e.stateDir, identityId: "alpha", confirm: "alpha", force: true }), hasCode("IDENTITY_IN_USE"));
  assert.equal(fs.existsSync(e.idDir), true);
});
