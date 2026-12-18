import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  bindValidatedChoice,
  clearPendingChoice,
  getSessionChoiceState,
  isInvalidChoiceError,
  isRetryableStateError,
  listChoiceIdentities,
  listRecentAnchors,
  parsePending,
  pendingPath,
  readPendingChoice,
  resolveChoicePriority,
  toChoiceProblem,
  validateChoice,
  validatePendingChoice,
  writePendingChoice,
  writePendingRecord,
  loadChoiceIdentity,
  pendingPath as _pendingPathAlias,
  type PendingChoice,
} from "../src/choice.js";
import {
  bindChoice,
  bindSession,
  parseSessionLockRecord,
  readSessionLock,
  sessionLockPath,
} from "../src/session.js";
import { AgentIdentityError, isAgentIdentityError } from "../src/errors.js";
import {
  makeTempDir,
  rmrf,
  writeDirFile,
  writeFile,
  writeIdentity,
} from "./helpers.js";

function fixture() {
  const root = makeTempDir("ai-p3-");
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  const alphaDir = writeP3Identity(identitiesDir, "alpha", "远", "你是远。\n");
  const betaDir = writeP3Identity(identitiesDir, "beta", "青岚", "你是青岚。\n");
  return { root, identitiesDir, stateDir, alphaDir, betaDir };
}

function writeP3Identity(
  identitiesDir: string,
  slug: string,
  name: string,
  persona: string,
  uid: string = randomUUID()
): string {
  const dir = path.join(identitiesDir, slug);
  writeIdentity(dir, { id: slug, uid, name });
  writeDirFile(dir, "persona/00-base.md", persona);
  writeDirFile(dir, "handoff.md", `handoff of ${slug}\n`);
  return dir;
}

function assertCode(fn: () => unknown, code: string): AgentIdentityError {
  try {
    fn();
  } catch (error) {
    assert.ok(isAgentIdentityError(error), `expected AgentIdentityError, got ${String(error)}`);
    assert.equal(error.code, code, `message was: ${error.message}`);
    return error;
  }
  assert.fail(`expected ${code}, nothing thrown`);
}

// ---------------------------------------------------------------------------
// Pending store shape & parsing
// ---------------------------------------------------------------------------

test("p3 pending: path is sha256(sessionId).json under pending/ and round-trips", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const p = pendingPath(fx.stateDir, "session-abc");
  assert.match(p, /[\\/]pending[\\/][0-9a-f]{64}\.json$/);

  assert.equal(readPendingChoice(fx.stateDir, "session-abc"), null);
  const written = writePendingRecord(fx.stateDir, "session-abc", {
    mode: "identity",
    identityId: "alpha",
    anchorId: "session-old",
  });
  assert.deepEqual(Object.keys(written).sort(), [
    "anchor_id",
    "identity_id",
    "mode",
    "persona_pack",
    "schema",
    "selected_at",
    "session_id",
  ]);
  assert.equal(written.persona_pack, "default");
  const raw = JSON.parse(fs.readFileSync(p, "utf8")) as Record<string, unknown>;
  // D3a: the implicit default pack is omitted on disk so old pending snapshots stay byte-compatible.
  const { persona_pack: _implicitDefault, ...writtenWithoutPack } = written;
  assert.deepEqual(raw, writtenWithoutPack);
  assert.equal("persona_pack" in raw, false);
  assert.equal(readPendingChoice(fx.stateDir, "session-abc")?.persona_pack, "default");
  assert.equal(raw["schema"], 1);
  assert.equal(raw["session_id"], "session-abc");
  assert.equal(raw["mode"], "identity");
  assert.equal(raw["identity_id"], "alpha");
  assert.equal(raw["anchor_id"], "session-old");
  assert.equal(typeof raw["selected_at"], "string");
  assert.equal(readPendingChoice(fx.stateDir, "session-abc")?.identity_id, "alpha");
  clearPendingChoice(fx.stateDir, "session-abc");
  assert.equal(readPendingChoice(fx.stateDir, "session-abc"), null);
  // clearing a missing record is fine
  clearPendingChoice(fx.stateDir, "session-abc");
});

test("p3 pending: none is persisted as mode none with null identity/anchor", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const { pending } = writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-none",
    choice: { mode: "none" },
  });
  assert.equal(pending.mode, "none");
  assert.equal(pending.identity_id, null);
  assert.equal(pending.anchor_id, null);
  const raw = JSON.parse(
    fs.readFileSync(pendingPath(fx.stateDir, "session-none"), "utf8")
  ) as Record<string, unknown>;
  assert.equal(raw["identity_id"], null);
  assert.equal(raw["anchor_id"], null);
});

test("p3 pending: corrupt JSON / bad schema / mismatched session / mode-none with identity throw PENDING_INVALID", () => {
  assertCode(() => parsePending("{ not json", "s"), "PENDING_INVALID");
  assertCode(() => parsePending("[]", "s"), "PENDING_INVALID");
  assertCode(
    () =>
      parsePending(
        JSON.stringify({ schema: 2, session_id: "s", mode: "none", identity_id: null, anchor_id: null, selected_at: "x" }),
        "s"
      ),
    "PENDING_INVALID"
  );
  assertCode(
    () =>
      parsePending(
        JSON.stringify({ schema: 1, session_id: "other", mode: "none", identity_id: null, anchor_id: null, selected_at: "x" }),
        "s"
      ),
    "PENDING_INVALID"
  );
  assertCode(
    () =>
      parsePending(
        JSON.stringify({ schema: 1, session_id: "s", mode: "none", identity_id: "alpha", anchor_id: null, selected_at: "x" }),
        "s"
      ),
    "PENDING_INVALID"
  );
  // identity mode without an anchor is valid and normalizes anchor_id to null.
  const parsed = parsePending(
    JSON.stringify({ schema: 1, session_id: "s", mode: "identity", identity_id: "alpha", anchor_id: null, selected_at: "x" })
  );
  assert.equal(parsed.mode, "identity");
  assert.equal(parsed.anchor_id, null);
  assert.throws(() =>
    parsePending(
      JSON.stringify({ schema: 1, session_id: "s", mode: "identity", identity_id: "", anchor_id: null, selected_at: "x" })
    )
  );
  assert.throws(() =>
    parsePending(
      JSON.stringify({ schema: 1, session_id: "s", mode: "none", identity_id: null, anchor_id: null, selected_at: "x", extra: 1 }),
      "s"
    )
  );
});

test("p3 pending: a corrupt file on disk is a pending-invalid error, never a silent fallback", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writeFile(pendingPath(fx.stateDir, "session-bad"), "{ broken");
  const err = assertCode(() => readPendingChoice(fx.stateDir, "session-bad"), "PENDING_INVALID");
  assert.equal(isInvalidChoiceError(err), true);
  assert.equal(isRetryableStateError(err), false);

  // A directory squatting the pending path is invalid, not "absent" and not retryable.
  const dirPath = pendingPath(fx.stateDir, "session-dir");
  fs.mkdirSync(dirPath, { recursive: true });
  assertCode(() => readPendingChoice(fx.stateDir, "session-dir"), "PENDING_INVALID");
});

test("p3 pending: transient I/O failures are STATE_IO_ERROR (retryable), distinct from absent", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  // stateDir/pending is a regular file -> write must fail as STATE_IO_ERROR (no silent fallback).
  writeFile(path.join(fx.stateDir, "pending"), "not a dir");
  let readError: unknown = null;
  let readValue: unknown = null;
  try {
    readValue = readPendingChoice(fx.stateDir, "session-x");
  } catch (error) {
    readError = error;
  }
  if (readError !== null) {
    assert.ok(isAgentIdentityError(readError));
    assert.equal(
      (readError as AgentIdentityError).code === "STATE_IO_ERROR" ||
        (readError as AgentIdentityError).code === "PENDING_INVALID",
      true
    );
  } else {
    // Windows reports ENOENT when an ancestor path component is a regular file.
    assert.equal(readValue, null);
  }
  let writeError: unknown;
  try {
    writePendingRecord(fx.stateDir, "session-x", { mode: "none" });
  } catch (error) {
    writeError = error;
  }
  assert.ok(isAgentIdentityError(writeError));
  assert.equal((writeError as AgentIdentityError).code, "STATE_IO_ERROR");
  assert.equal(isRetryableStateError(writeError), true);
});

// ---------------------------------------------------------------------------
// Priority (pure)
// ---------------------------------------------------------------------------

test("p3 priority: explicit identity > workspace, explicit none > workspace, workspace > none", () => {
  const pIdentity: PendingChoice = {
    schema: 1,
    session_id: "s",
    mode: "identity",
    identity_id: "beta",
    anchor_id: "old-1",
    selected_at: "t",
  };
  assert.deepEqual(resolveChoicePriority(pIdentity, "alpha"), {
    kind: "explicit-identity",
    identityId: "beta",
    anchorId: "old-1",
  });
  assert.deepEqual(
    resolveChoicePriority(
      { schema: 1, session_id: "s", mode: "none", identity_id: null, anchor_id: null, selected_at: "t" },
      "alpha"
    ),
    { kind: "explicit-none" }
  );
  assert.deepEqual(resolveChoicePriority(null, "alpha"), { kind: "workspace", identityId: "alpha" });
  assert.deepEqual(resolveChoicePriority(null, null), { kind: "none" });
  assert.deepEqual(resolveChoicePriority(null, "  "), { kind: "none" });
});

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

test("p3 validate: explicit identity resolves to validated choice with persona digest", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const v = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "beta" },
  });
  assert.equal(v.mode, "identity");
  if (v.mode !== "identity") return;
  assert.equal(v.identityId, "beta");
  assert.equal(v.identityDir, fx.betaDir);
  assert.equal(v.cfg.name, "青岚");
  assert.match(v.personaDigest, /^[0-9a-f]{64}$/);
  assert.equal(v.anchorId, null);

  const none = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "none" },
  });
  assert.deepEqual(none, { mode: "none", source: "explicit" });
});

test("p3 validate: missing identity dir -> IDENTITY_NOT_FOUND; bad JSON -> IDENTITY_INVALID", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", identityId: "ghost" },
      }),
    "IDENTITY_NOT_FOUND"
  );

  const badDir = path.join(fx.identitiesDir, "broken");
  writeFile(path.join(badDir, "identity.json"), "{ not json");
  const err = assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", identityId: "broken" },
      }),
    "IDENTITY_INVALID"
  );
  assert.equal(isInvalidChoiceError(err), true);
  assert.equal(isRetryableStateError(err), false);

  // schema-invalid JSON object is also IDENTITY_INVALID (not NOT_FOUND)
  writeFile(path.join(badDir, "identity.json"), JSON.stringify({ schema: 1 }));
  assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", identityId: "broken" },
      }),
    "IDENTITY_INVALID"
  );
});

test("p3 pending write: invalid choice throws before writing and keeps the previous valid pending", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-w",
    choice: { mode: "identity", identityId: "alpha" },
  });
  assertCode(
    () =>
      writePendingChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        sessionId: "session-w",
        choice: { mode: "identity", identityId: "ghost" },
      }),
    "IDENTITY_NOT_FOUND"
  );
  assert.equal(readPendingChoice(fx.stateDir, "session-w")?.identity_id, "alpha");
});

test("p3 seedQuery / lock untouched: validation writes no lock", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha" },
  });
  assert.equal(readSessionLock(fx.stateDir, "session-any"), null);
});

// ---------------------------------------------------------------------------
// Anchor
// ---------------------------------------------------------------------------

function bindOldSession(
  fx: ReturnType<typeof fixture>,
  oldSessionId: string,
  identityId: "alpha" | "beta"
): { uid: string; lockPath: string } {
  const dir = identityId === "alpha" ? fx.alphaDir : fx.betaDir;
  const raw = JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8")) as { uid: string };
  bindChoice(fx.stateDir, oldSessionId, {
    mode: "identity",
    identityUid: raw.uid,
    identityId,
    personaDigest: "a".repeat(64),
    source: "explicit",
  });
  return { uid: raw.uid, lockPath: sessionLockPath(fx.stateDir, oldSessionId) };
}

test("p3 anchor: inherits bound identity and records anchor_id in pending, idempotent lock and preserved old lock", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const old = bindOldSession(fx, "session-old-1", "beta");
  const oldBefore = fs.readFileSync(old.lockPath, "utf8");
  const oldMtime = fs.statSync(old.lockPath).mtimeMs;

  const { pending, validated } = writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-new-1",
    choice: { mode: "identity", anchorId: "session-old-1" },
  });
  assert.equal(pending.mode, "identity");
  assert.equal(pending.identity_id, "beta");
  assert.equal(pending.anchor_id, "session-old-1");
  assert.equal(validated.mode, "identity");
  if (validated.mode === "identity") {
    assert.equal(validated.identityUid, old.uid);
    assert.equal(validated.identityDir, fx.betaDir);
    assert.equal(validated.anchorId, "session-old-1");
  }

  const bound = bindValidatedChoice(fx.stateDir, "session-new-1", validated);
  assert.equal(bound.created, true);
  assert.equal(bound.lock.mode, "identity");
  assert.equal(bound.lock.identity_id, "beta");
  assert.equal(bound.lock.identity_uid, old.uid);
  assert.equal(bound.lock.anchor_id, "session-old-1");
  assert.equal(bound.lock.source, "explicit");
  const rawLock = JSON.parse(fs.readFileSync(sessionLockPath(fx.stateDir, "session-new-1"), "utf8")) as Record<string, unknown>;
  assert.equal(rawLock["mode"], "identity");
  assert.equal(rawLock["anchor_id"], "session-old-1");
  assert.equal(rawLock["source"], "explicit");

  // Old session lock untouched (content + mtime).
  assert.equal(fs.readFileSync(old.lockPath, "utf8"), oldBefore);
  assert.equal(fs.statSync(old.lockPath).mtimeMs, oldMtime);

  // Same choice again is idempotent and does not overwrite bound_at or file.
  const lockText = fs.readFileSync(sessionLockPath(fx.stateDir, "session-new-1"), "utf8");
  const again = bindValidatedChoice(fx.stateDir, "session-new-1", validated);
  assert.equal(again.created, false);
  assert.equal(again.lock.bound_at, bound.lock.bound_at);
  assert.equal(fs.readFileSync(sessionLockPath(fx.stateDir, "session-new-1"), "utf8"), lockText);
});

test("p3 anchor: missing binding -> ANCHOR_UNAVAILABLE; corrupt binding -> ANCHOR_UNAVAILABLE; none binding -> ANCHOR_UNAVAILABLE", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", anchorId: "session-missing" },
      }),
    "ANCHOR_UNAVAILABLE"
  );

  writeFile(sessionLockPath(fx.stateDir, "session-corrupt"), "{ nope");
  assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", anchorId: "session-corrupt" },
      }),
    "ANCHOR_UNAVAILABLE"
  );

  bindChoice(fx.stateDir, "session-none-old", { mode: "none", source: "explicit" });
  assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", anchorId: "session-none-old" },
      }),
    "ANCHOR_UNAVAILABLE"
  );

  // None of the above wrote a pending record.
  assert.equal(listRecentAnchors({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir }).length, 0);
  assert.equal(readPendingChoice(fx.stateDir, "session-any"), null);
});

test("p3 anchor: identity deleted -> ANCHOR_IDENTITY_MISSING; identity replaced (uid changed) -> ANCHOR_IDENTITY_MISSING", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bindOldSession(fx, "session-old-beta", "beta");
  fs.rmSync(fx.betaDir, { recursive: true, force: true });
  const err = assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", anchorId: "session-old-beta" },
      }),
    "ANCHOR_IDENTITY_MISSING"
  );
  assert.equal(isInvalidChoiceError(err), true);

  // Recreated with a different uid -> still ANCHOR_IDENTITY_MISSING.
  writeP3Identity(fx.identitiesDir, "beta", "青岚", "新的人格。\n");
  assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", anchorId: "session-old-beta" },
      }),
    "ANCHOR_IDENTITY_MISSING"
  );
});

test("p3 anchor: explicit identity conflicting with the anchor -> ANCHOR_IDENTITY_CONFLICT; matching explicit is accepted", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bindOldSession(fx, "session-old-alpha", "alpha");
  assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", identityId: "beta", anchorId: "session-old-alpha" },
      }),
    "ANCHOR_IDENTITY_CONFLICT"
  );
  const ok = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", anchorId: "session-old-alpha" },
  });
  assert.equal(ok.mode, "identity");
  if (ok.mode === "identity") {
    assert.equal(ok.identityId, "alpha");
    assert.equal(ok.anchorId, "session-old-alpha");
  }
});

test("p3 anchor: an invalid anchor never writes pending or a lock", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bindOldSession(fx, "session-old-alpha", "alpha");
  assertCode(
    () =>
      writePendingChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        sessionId: "session-n",
        choice: { mode: "identity", anchorId: "session-old-alpha", identityId: "beta" },
      }),
    "ANCHOR_IDENTITY_CONFLICT"
  );
  assert.equal(readPendingChoice(fx.stateDir, "session-n"), null);
  assert.equal(readSessionLock(fx.stateDir, "session-n"), null);
});

// ---------------------------------------------------------------------------
// Locks: legacy compatibility, none lock, idempotency, conflict, O_EXCL
// ---------------------------------------------------------------------------

test("p3 lock: legacy v0.2.1 record without new fields reads as identity/legacy/null", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const legacy = {
    schema: 1,
    session_id: "session-legacy",
    identity_uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11",
    identity_id: "alpha",
    persona_digest: "b".repeat(64),
    bound_at: "2026-01-01T00:00:00.000Z",
  };
  writeFile(sessionLockPath(fx.stateDir, "session-legacy"), JSON.stringify(legacy));
  const lock = readSessionLock(fx.stateDir, "session-legacy");
  assert.ok(lock);
  assert.equal(lock!.mode, "identity");
  assert.equal(lock!.source, "legacy");
  assert.equal(lock!.anchor_id, null);
  assert.equal(lock!.identity_id, "alpha");
  assert.equal(lock!.identity_uid, legacy.identity_uid);

  // Parsing directly from a raw string works the same way.
  const parsed = parseSessionLockRecord(JSON.stringify(legacy), "legacy.json");
  assert.equal(parsed.mode, "identity");
  assert.equal(parsed.source, "legacy");
  assert.equal(parsed.anchor_id, null);
});

test("p3 lock: explicit none lock is persisted, idempotent, and refuses identity bindings", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const first = bindChoice(fx.stateDir, "session-none", { mode: "none", source: "explicit" });
  assert.equal(first.created, true);
  assert.equal(first.lock.mode, "none");
  assert.equal(first.lock.anchor_id, null);
  assert.equal(first.lock.identity_uid, undefined);
  const raw = JSON.parse(fs.readFileSync(sessionLockPath(fx.stateDir, "session-none"), "utf8")) as Record<string, unknown>;
  assert.equal(raw["mode"], "none");
  assert.equal(raw["source"], "explicit");
  assert.equal("identity_uid" in raw, false);

  const second = bindChoice(fx.stateDir, "session-none", { mode: "none", source: "explicit" });
  assert.equal(second.created, false);
  assert.equal(second.lock.bound_at, first.lock.bound_at);

  assertCode(
    () =>
      bindChoice(fx.stateDir, "session-none", {
        mode: "identity",
        identityUid: randomUUID(),
        identityId: "alpha",
        personaDigest: "c".repeat(64),
      }),
    "SESSION_IDENTITY_LOCKED"
  );
  assertCode(
    () => bindSession(fx.stateDir, "session-none", randomUUID(), "alpha", "c".repeat(64)),
    "SESSION_IDENTITY_LOCKED"
  );
});

test("p3 lock: different choice -> SESSION_IDENTITY_LOCKED; same choice idempotent without rewrite; anchor change conflicts", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const uidA = randomUUID();
  const uidB = randomUUID();
  const created = bindChoice(fx.stateDir, "session-l", {
    mode: "identity",
    identityUid: uidA,
    identityId: "alpha",
    personaDigest: "d".repeat(64),
    anchorId: "old-a",
    source: "explicit",
  });
  assert.equal(created.created, true);
  const before = fs.readFileSync(sessionLockPath(fx.stateDir, "session-l"), "utf8");

  const same = bindChoice(fx.stateDir, "session-l", {
    mode: "identity",
    identityUid: uidA,
    identityId: "alpha",
    personaDigest: "d".repeat(64),
    anchorId: "old-a",
    source: "explicit",
  });
  assert.equal(same.created, false);
  assert.equal(fs.readFileSync(sessionLockPath(fx.stateDir, "session-l"), "utf8"), before);

  assertCode(
    () =>
      bindChoice(fx.stateDir, "session-l", {
        mode: "identity",
        identityUid: uidB,
        identityId: "beta",
        personaDigest: "e".repeat(64),
      }),
    "SESSION_IDENTITY_LOCKED"
  );
  assertCode(
    () =>
      bindChoice(fx.stateDir, "session-l", {
        mode: "identity",
        identityUid: uidA,
        identityId: "alpha",
        personaDigest: "d".repeat(64),
        anchorId: "old-b",
      }),
    "SESSION_IDENTITY_LOCKED"
  );
  assertCode(
    () => bindChoice(fx.stateDir, "session-l", { mode: "none" }),
    "SESSION_IDENTITY_LOCKED"
  );
  // File still holds the first writer's record.
  assert.equal(fs.readFileSync(sessionLockPath(fx.stateDir, "session-l"), "utf8"), before);
});

test("p3 lock: parallel first-writers in-process yield exactly one created=true", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const uid = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 8 }, () =>
      Promise.resolve().then(() =>
        bindChoice(fx.stateDir, "session-race", {
          mode: "identity",
          identityUid: uid,
          identityId: "alpha",
          personaDigest: "f".repeat(64),
        })
      )
    )
  );
  assert.equal(results.filter((r) => r.created).length, 1);
  assert.equal(results.every((r) => r.lock.identity_uid === uid), true);
});

// ---------------------------------------------------------------------------
// State queries (Host API for the beta Client)
// ---------------------------------------------------------------------------

test("p3 state: locked identity/none wins over pending and workspace; invalid pending is not 'none'", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const alpha = loadChoiceIdentity(fx.alphaDir, "alpha");

  // No pending, workspace mapped -> workspace
  let state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s1",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "workspace");
  if (state.status === "workspace") {
    assert.equal(state.identity_id, "alpha");
    assert.equal(state.identity_uid, alpha.uid);
    assert.equal(state.source, "workspace");
  }

  // No pending, no workspace -> none
  state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s1",
    workspaceIdentity: null,
  });
  assert.equal(state.status, "none");

  // Pending explicit identity overrides workspace
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s1",
    choice: { mode: "identity", identityId: "beta" },
  });
  state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s1",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "pending");
  if (state.status === "pending" && state.mode === "identity") {
    assert.equal(state.identity_id, "beta");
    assert.equal(state.anchor_id, null);
    assert.equal(state.valid, true);
    assert.equal(state.selected_at.length > 0, true);
  } else {
    assert.fail("expected pending identity state");
  }

  // Pending none overrides workspace
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s1",
    choice: { mode: "none" },
  });
  state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s1",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "pending");
  assert.equal(state.mode, "none");

  // Corrupt pending -> invalid state (origin pending), never "none"/workspace
  writeFile(pendingPath(fx.stateDir, "session-s1"), "{ corrupt");
  state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s1",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "invalid");
  if (state.status === "invalid") {
    assert.equal(state.origin, "pending");
    assert.equal(state.problem.code, "PENDING_INVALID");
  }

  // Lock wins over pending: explicit identity lock.
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s2",
    choice: { mode: "identity", identityId: "alpha" },
  });
  bindChoice(fx.stateDir, "session-s2", {
    mode: "identity",
    identityUid: alpha.uid,
    identityId: "alpha",
    personaDigest: "1".repeat(64),
    source: "workspace",
  });
  state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s2",
    workspaceIdentity: "beta",
  });
  assert.equal(state.status, "locked");
  if (state.status === "locked" && state.mode === "identity") {
    assert.equal(state.identity_id, "alpha");
    assert.equal(state.source, "workspace");
    assert.equal(state.identity_valid, true);
  }

  // Lock wins: none lock.
  bindChoice(fx.stateDir, "session-s3", { mode: "none", source: "explicit" });
  state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-s3",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "locked");
  assert.equal(state.mode, "none");
});

test("p3 state: workspace identity deleted -> invalid origin workspace; explicit pending identity still wins", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  fs.rmSync(fx.alphaDir, { recursive: true, force: true });

  let state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-ws-del",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "invalid");
  if (state.status === "invalid") {
    assert.equal(state.origin, "workspace");
    assert.equal(state.problem.code, "IDENTITY_NOT_FOUND");
  }

  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-ws-del",
    choice: { mode: "identity", identityId: "beta" },
  });
  state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-ws-del",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "pending");
  if (state.status === "pending" && state.mode === "identity") assert.equal(state.identity_id, "beta");
});

test("p3 state: a pending identity deleted after selection reports invalid with IDENTITY_NOT_FOUND", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-del",
    choice: { mode: "identity", identityId: "beta" },
  });
  fs.rmSync(fx.betaDir, { recursive: true, force: true });
  const state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-del",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "invalid");
  if (state.status === "invalid") {
    assert.equal(state.origin, "pending");
    assert.equal(state.problem.code, "IDENTITY_NOT_FOUND");
  }
});

test("p3 state: pending updated before send replaces the pending (workspace default = clear pending)", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s",
    choice: { mode: "identity", identityId: "alpha" },
  });
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s",
    choice: { mode: "identity", identityId: "beta" },
  });
  assert.equal(readPendingChoice(fx.stateDir, "s")?.identity_id, "beta");
  clearPendingChoice(fx.stateDir, "s");
  assert.equal(readPendingChoice(fx.stateDir, "s"), null);
  const state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s",
    workspaceIdentity: "alpha",
  });
  assert.equal(state.status, "workspace");
});

// ---------------------------------------------------------------------------
// Host query helpers: identities list + recent anchors
// ---------------------------------------------------------------------------

test("p3 list: identities include invalid ones with a reason; anchors list ok/stale with label fallback", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writeFile(path.join(fx.identitiesDir, "broken", "identity.json"), "{");
  const list = listChoiceIdentities({ identitiesDir: fx.identitiesDir });
  assert.deepEqual(
    list.map((i) => i.id).sort(),
    ["alpha", "beta", "broken"]
  );
  const broken = list.find((i) => i.id === "broken")!;
  assert.equal(broken.valid, false);
  assert.equal(broken.error?.code, "IDENTITY_INVALID");
  const alpha = list.find((i) => i.id === "alpha")!;
  assert.equal(alpha.valid, true);
  assert.equal(alpha.name, "远");

  // Anchors: bind an old session, then a stale one whose identity was deleted.
  bindOldSession(fx, "session-old-a", "alpha");
  bindOldSession(fx, "session-old-b", "beta");
  fs.rmSync(fx.betaDir, { recursive: true, force: true });
  // A none-locked session is not an anchor.
  bindChoice(fx.stateDir, "session-none-old", { mode: "none", source: "explicit" });
  // Corrupt lock file is skipped.
  writeFile(sessionLockPath(fx.stateDir, "session-corrupt-old"), "{");
  const anchors = listRecentAnchors({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir });
  assert.equal(anchors.length, 2);
  const ok = anchors.find((a) => a.anchor_id === "session-old-a")!;
  assert.equal(ok.status, "ok");
  assert.equal(ok.identity_id, "alpha");
  assert.equal(ok.title, null);
  assert.match(ok.label, /session-old-a · alpha · /);
  const stale = anchors.find((a) => a.anchor_id === "session-old-b")!;
  assert.equal(stale.status, "stale");
  assert.equal(stale.reason?.code, "ANCHOR_IDENTITY_MISSING");
  assert.equal(stale.reason?.message, "identity beta is missing or invalid");
  assert.equal(JSON.stringify(stale.reason).includes(fx.identitiesDir), false);
  assert.equal(listRecentAnchors({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir, limit: 1 }).length, 1);
});

test("p3 errors: toChoiceProblem maps AgentIdentityError codes and unknown errors to STATE_IO_ERROR", () => {
  const p = toChoiceProblem(new AgentIdentityError("ANCHOR_UNAVAILABLE", "x"));
  assert.deepEqual(p, { code: "ANCHOR_UNAVAILABLE", message: "x" });
  const q = toChoiceProblem(new Error("boom"));
  assert.equal(q.code, "STATE_IO_ERROR");
  const w = writePendingRecord.length; // keep import used
  assert.equal(typeof w, "number");
});

test("p3 choice: path-like identityId is rejected and leaves no pending", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  assert.throws(
    () =>
      writePendingChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        sessionId: "session-path-id",
        choice: { mode: "identity", identityId: "..\\outside\\beta" },
      }),
    (error: unknown) => isAgentIdentityError(error) && error.code === "INVALID_ARGS"
  );
  assert.equal(fs.existsSync(pendingPath(fx.stateDir, "session-path-id")), false);
});

test("p3 choice: pending write is rejected for a locked session", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bindOldSession(fx, "session-already-locked", "alpha");
  assert.throws(
    () =>
      writePendingChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        sessionId: "session-already-locked",
        choice: { mode: "identity", identityId: "beta" },
      }),
    (error: unknown) => isAgentIdentityError(error) && error.code === "SESSION_IDENTITY_LOCKED"
  );
  assert.equal(fs.existsSync(pendingPath(fx.stateDir, "session-already-locked")), false);
});
