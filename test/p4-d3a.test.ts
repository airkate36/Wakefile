import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import {
  bindValidatedChoice,
  clearPendingChoice,
  getSessionChoiceState,
  listChoiceIdentities,
  parsePending,
  pendingPath,
  readPendingChoice,
  switchPersonaPackValidated,
  validateChoice,
  writePendingChoice,
  writePendingRecord,
} from "../src/choice.js";
import {
  bindChoice,
  readSessionLock,
  sessionLockPath,
  type SessionLock,
} from "../src/session.js";
import { loadIdentity } from "../src/identity.js";
import { loadPersona } from "../src/persona.js";
import { loadPersonaPack } from "../src/persona-pack.js";
import { runWake } from "../src/wake.js";
import { loadWakeConfig } from "../src/wake.js";
import { buildWakeForAgent, buildWakeForChoice, apply } from "../src/dsh/index.js";
import {
  IdentityRpcService,
  validateChoiceInput,
  type ClientState,
  type RpcResult,
} from "../src/dsh/identity-rpc.js";
import { AgentIdentityError, isAgentIdentityError } from "../src/errors.js";
import { sha256Hex } from "../src/util/text.js";
import { makeTempDir, rmrf, wakeCfg, writeDirFile, writeFile, writeIdentity } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function runCli(
  home: string,
  args: string[]
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AGENT_IDENTITY_HOME: home },
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

function writePack(
  dir: string,
  slug: string,
  manifest: Record<string, unknown>,
  files: Record<string, string> = {}
): string {
  const packDir = path.join(dir, "persona-packs", slug);
  fs.mkdirSync(packDir, { recursive: true });
  writeFile(path.join(packDir, "pack.json"), JSON.stringify(manifest, null, 2));
  for (const [name, content] of Object.entries(files)) {
    writeFile(path.join(packDir, name), content);
  }
  return packDir;
}

function writeD3Identity(
  identitiesDir: string,
  slug: string,
  name: string,
  persona: string
): string {
  const dir = path.join(identitiesDir, slug);
  writeIdentity(dir, { id: slug, uid: randomUUID(), name });
  writeDirFile(dir, "persona/00-base.md", persona);
  writeDirFile(dir, "handoff.md", `handoff of ${slug}\n`);
  return dir;
}

function fixture() {
  const root = makeTempDir("ai-d3a-");
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  const alphaDir = writeD3Identity(identitiesDir, "alpha", "远", "你是远。\n");
  const betaDir = writeD3Identity(identitiesDir, "beta", "青岚", "你是青岚。\n");
  writePack(
    alphaDir,
    "concise",
    {
      schema: 1,
      slug: "concise",
      name: "简洁",
      description: "更短的人格",
      blocks: ["00-base.md", "01-examples.md"],
    },
    { "00-base.md": "简洁基座", "01-examples.md": "示例块" }
  );
  writePack(
    alphaDir,
    "formal",
    { schema: 1, slug: "formal", name: "正式", blocks: ["00-base.md"] },
    { "00-base.md": "正式基座" }
  );
  return { root, identitiesDir, stateDir, alphaDir, betaDir };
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

function conciseDigest(alphaDir: string): string {
  const cfg = loadIdentity(alphaDir);
  return sha256Hex(loadPersonaPack(alphaDir, cfg, "concise").text);
}

function legacyDigest(alphaDir: string): string {
  const cfg = loadIdentity(alphaDir);
  return sha256Hex(loadPersona(alphaDir, cfg.persona).text);
}

// ---------------------------------------------------------------------------
// 1. pending persona_pack → validate → digest from the pack text
// ---------------------------------------------------------------------------

test("D3a pending: 带 persona_pack 的 pending 校验成功，digest 来自该包文本；非 default 必须写盘", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const { pending, validated } = writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-concise",
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  assert.equal(pending.persona_pack, "concise");
  assert.equal(validated.mode, "identity");
  if (validated.mode !== "identity") return;
  assert.equal(validated.personaPack, "concise");
  assert.equal(validated.personaDigest, conciseDigest(fx.alphaDir));
  assert.notEqual(validated.personaDigest, legacyDigest(fx.alphaDir));
  const raw = JSON.parse(fs.readFileSync(pendingPath(fx.stateDir, "s-concise"), "utf8")) as Record<string, unknown>;
  assert.equal(raw["persona_pack"], "concise");
  assert.equal(readPendingChoice(fx.stateDir, "s-concise")?.persona_pack, "concise");

  // default / empty / explicit "default" all normalize to default (= legacy persona digest)
  for (const pack of [undefined, "", "default"]) {
    const sid = `s-default-${String(pack)}`;
    const r = writePendingChoice({
      stateDir: fx.stateDir,
      identitiesDir: fx.identitiesDir,
      sessionId: sid,
      choice: { mode: "identity", identityId: "alpha", ...(pack !== undefined ? { personaPack: pack } : {}) },
    });
    assert.equal(r.pending.persona_pack, "default");
    if (r.validated.mode !== "identity") return;
    assert.equal(r.validated.personaPack, "default");
    assert.equal(r.validated.personaDigest, legacyDigest(fx.alphaDir));
    const onDisk = JSON.parse(fs.readFileSync(pendingPath(fx.stateDir, sid), "utf8")) as Record<string, unknown>;
    assert.equal("persona_pack" in onDisk, false, "implicit default is omitted on disk");
  }
});

test("D3a pending: 旧 pending JSON（无 persona_pack 字段）读为 default，校验得 default", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const p = pendingPath(fx.stateDir, "s-old");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    JSON.stringify({
      schema: 1,
      session_id: "s-old",
      mode: "identity",
      identity_id: "alpha",
      anchor_id: null,
      selected_at: "2026-12-15T00:00:00.000Z",
    })
  );
  const pending = readPendingChoice(fx.stateDir, "s-old");
  assert.ok(pending);
  assert.equal(pending!.persona_pack, "default");
  const parsed = parsePending(fs.readFileSync(p, "utf8"), "s-old");
  assert.equal(parsed.persona_pack, "default");
  const state = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-old",
    workspaceIdentity: null,
  });
  assert.equal(state.status, "pending");
  if (state.status !== "pending") return;
  assert.equal(state.persona_pack, "default");
  const validated = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: parsed.persona_pack },
  });
  assert.equal(validated.mode, "identity");
  if (validated.mode !== "identity") return;
  assert.equal(validated.personaPack, "default");
  assert.equal(validated.personaDigest, legacyDigest(fx.alphaDir));
  // empty-string pack in pending also normalizes to default
  assert.equal(parsePending(JSON.stringify({ ...parsed, persona_pack: "" }), "s-old").persona_pack, "default");
});

// ---------------------------------------------------------------------------
// 2. missing / broken pack → readable error; bad pending → state invalid
// ---------------------------------------------------------------------------

test("D3a validate: 选不存在/损坏的 pack → 可读错误含 pack 名，不落盘不写 pending；坏 pending → state invalid 不回落", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const missing = assertCode(
    () =>
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", identityId: "alpha", personaPack: "ghost" },
      }),
    "IDENTITY_INVALID"
  );
  assert.match(missing.message, /ghost/);
  // nothing written on failure
  assert.equal(fs.existsSync(pendingPath(fx.stateDir, "s-ghost")), false);
  assert.throws(
    () =>
      writePendingChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        sessionId: "s-ghost",
        choice: { mode: "identity", identityId: "alpha", personaPack: "ghost" },
      }),
    (e: unknown) => isAgentIdentityError(e) && e.message.includes("ghost")
  );
  assert.equal(fs.existsSync(pendingPath(fx.stateDir, "s-ghost")), false);

  // broken pack: manifest references a missing block (or corrupt pack.json)
  writePack(fx.alphaDir, "broken", { schema: 1, slug: "broken", name: "坏", blocks: ["00-base.md"] }, {});
  const brokenErr = (() => {
    try {
      validateChoice({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        choice: { mode: "identity", identityId: "alpha", personaPack: "broken" },
      });
    } catch (e) {
      return e as AgentIdentityError;
    }
    assert.fail("expected broken pack to fail");
  })();
  assert.ok(isAgentIdentityError(brokenErr));
  assert.match(brokenErr.message, /broken/);
  assert.ok(["IDENTITY_INVALID", "SCHEMA_INVALID"].includes(brokenErr.code));

  // pending pointing at a nonexistent pack → invalid state (never silently default)
  writePendingRecord(fx.stateDir, "s-bad-pack", {
    mode: "identity",
    identityId: "alpha",
    personaPack: "vanished",
  });
  const st = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-bad-pack",
    workspaceIdentity: null,
  });
  assert.equal(st.status, "invalid");
  if (st.status !== "invalid") return;
  assert.equal(st.origin, "pending");
  assert.match(st.problem.message, /vanished/);

  // non-string persona_pack in a pending record is corrupt, not default
  const p = pendingPath(fx.stateDir, "s-bad-type");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    JSON.stringify({
      schema: 1,
      session_id: "s-bad-type",
      mode: "identity",
      identity_id: "alpha",
      anchor_id: null,
      selected_at: "2026-12-15T00:00:00.000Z",
      persona_pack: 7,
    })
  );
  assertCode(() => readPendingChoice(fx.stateDir, "s-bad-type"), "PENDING_INVALID");

  // a later valid pending stays intact when a bad pack choice is rejected
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-keep",
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  assert.throws(() =>
    writePendingChoice({
      stateDir: fx.stateDir,
      identitiesDir: fx.identitiesDir,
      sessionId: "s-keep",
      choice: { mode: "identity", identityId: "alpha", personaPack: "ghost" },
    })
  );
  assert.equal(readPendingChoice(fx.stateDir, "s-keep")?.persona_pack, "concise");
});

// ---------------------------------------------------------------------------
// 3. anchor inherits the lock's pack; explicit pack wins
// ---------------------------------------------------------------------------

test("D3a anchor: 缺省继承 anchor lock 的 concise；显式另一包按显式值；旧锁(无字段)继承 default", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  // anchor lock bound with concise
  const v = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  assert.equal(v.mode, "identity");
  if (v.mode !== "identity") return;
  bindValidatedChoice(fx.stateDir, "s-anchor-concise", v);
  assert.equal(readSessionLock(fx.stateDir, "s-anchor-concise")?.persona_pack, "concise");

  // new session, anchor only, no pack → inherit concise
  const inherited = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", anchorId: "s-anchor-concise" },
  });
  assert.equal(inherited.mode, "identity");
  if (inherited.mode !== "identity") return;
  assert.equal(inherited.identityId, "alpha");
  assert.equal(inherited.personaPack, "concise");
  assert.equal(inherited.personaDigest, conciseDigest(fx.alphaDir));
  assert.equal(inherited.anchorId, "s-anchor-concise");
  // personaPack null = unspecified = inherit too
  const inheritedNull = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", anchorId: "s-anchor-concise", personaPack: null },
  });
  assert.equal(inheritedNull.mode === "identity" && inheritedNull.personaPack, "concise");

  // explicit different pack on the same identity wins
  const explicit = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", anchorId: "s-anchor-concise", identityId: "alpha", personaPack: "formal" },
  });
  assert.equal(explicit.mode, "identity");
  if (explicit.mode !== "identity") return;
  assert.equal(explicit.personaPack, "formal");
  const cfg = loadIdentity(fx.alphaDir);
  assert.equal(explicit.personaDigest, sha256Hex(loadPersonaPack(fx.alphaDir, cfg, "formal").text));
  // anchor lock itself is untouched
  assert.equal(readSessionLock(fx.stateDir, "s-anchor-concise")?.persona_pack, "concise");

  // old anchor lock without persona_pack inherits default
  bindChoice(fx.stateDir, "s-anchor-old", {
    mode: "identity",
    source: "explicit",
    identityUid: loadIdentity(fx.betaDir).uid,
    identityId: "beta",
    personaDigest: sha256Hex("old"),
  });
  const rawOld = JSON.parse(fs.readFileSync(sessionLockPath(fx.stateDir, "s-anchor-old"), "utf8")) as Record<string, unknown>;
  assert.equal("persona_pack" in rawOld, false);
  const oldInherit = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", anchorId: "s-anchor-old" },
  });
  assert.equal(oldInherit.mode, "identity");
  if (oldInherit.mode !== "identity") return;
  assert.equal(oldInherit.identityId, "beta");
  assert.equal(oldInherit.personaPack, "default");
  const xCfg = loadIdentity(fx.betaDir);
  assert.equal(oldInherit.personaDigest, sha256Hex(loadPersona(fx.betaDir, xCfg.persona).text));
});

// ---------------------------------------------------------------------------
// 4. bind writes/omits persona_pack; old locks readable; conflict guards
// ---------------------------------------------------------------------------

test("D3a lock: bind 写入/省略 persona_pack，旧锁可读；换身份/换包/首条锁定冲突保护不变", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const concise = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  assert.equal(concise.mode, "identity");
  if (concise.mode !== "identity") return;
  const first = bindValidatedChoice(fx.stateDir, "s-lock", concise);
  assert.equal(first.created, true);
  assert.equal(first.lock.persona_pack, "concise");
  const raw = JSON.parse(fs.readFileSync(sessionLockPath(fx.stateDir, "s-lock"), "utf8")) as Record<string, unknown>;
  assert.equal(raw["persona_pack"], "concise");
  assert.equal(raw["identity_id"], "alpha");
  // idempotent re-bind of the same pack
  assert.equal(bindValidatedChoice(fx.stateDir, "s-lock", concise).created, false);
  // same identity, different pack → SESSION_IDENTITY_LOCKED (both pre-bind and bind)
  const formal = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: "formal" },
  });
  assert.equal(formal.mode, "identity");
  if (formal.mode !== "identity") return;
  assertCode(() => bindValidatedChoice(fx.stateDir, "s-lock", formal), "SESSION_IDENTITY_LOCKED");
  // different identity → SESSION_IDENTITY_LOCKED
  const beta = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "beta" },
  });
  assert.equal(beta.mode, "identity");
  if (beta.mode !== "identity") return;
  assertCode(() => bindValidatedChoice(fx.stateDir, "s-lock", beta), "SESSION_IDENTITY_LOCKED");
  // lock unchanged after refused attempts
  assert.equal(readSessionLock(fx.stateDir, "s-lock")?.persona_pack, "concise");
  // session state reflects concise
  const st = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-lock",
    workspaceIdentity: "beta",
  });
  assert.equal(st.status, "locked");
  if (st.status === "locked" && st.mode === "identity") {
    assert.equal(st.persona_pack, "concise");
    assert.equal(st.identity_valid, true);
  } else {
    assert.fail("expected locked identity state");
  }

  // default pack: omitted on disk for identity lock; parser + state give default
  const dflt = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "beta" },
  });
  assert.equal(dflt.mode, "identity");
  if (dflt.mode !== "identity") return;
  assert.equal(dflt.personaPack, "default");
  bindValidatedChoice(fx.stateDir, "s-lock-default", dflt);
  const rawDflt = JSON.parse(fs.readFileSync(sessionLockPath(fx.stateDir, "s-lock-default"), "utf8")) as Record<string, unknown>;
  assert.equal("persona_pack" in rawDflt, false);
  assert.equal(readSessionLock(fx.stateDir, "s-lock-default")?.persona_pack, undefined);
  const stD = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-lock-default",
    workspaceIdentity: null,
  });
  assert.equal(stD.status, "locked");
  if (stD.status === "locked" && stD.mode === "identity") assert.equal(stD.persona_pack, "default");

  // legacy v0.2.1 lock (no mode/source/anchor/persona_pack) reads with default pack
  const legacyPath = sessionLockPath(fx.stateDir, "s-legacy");
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  const xCfg = loadIdentity(fx.betaDir);
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({
      schema: 1,
      session_id: "s-legacy",
      identity_uid: xCfg.uid,
      identity_id: "beta",
      persona_digest: sha256Hex(loadPersona(fx.betaDir, xCfg.persona).text),
      bound_at: "2026-01-01T00:00:00.000Z",
    })
  );
  const legacy = readSessionLock(fx.stateDir, "s-legacy");
  assert.ok(legacy);
  assert.equal(legacy!.persona_pack, undefined);
  const stL = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-legacy",
    workspaceIdentity: null,
  });
  assert.equal(stL.status, "locked");
  if (stL.status === "locked" && stL.mode === "identity") {
    assert.equal(stL.persona_pack, "default");
    assert.equal(stL.identity_valid, true);
  } else {
    assert.fail("expected locked legacy identity state");
  }

  // non-string persona_pack → corrupt lock; empty string is preserved by the parser
  const corruptRaw = JSON.stringify({
    schema: 1,
    session_id: "s-x",
    mode: "identity",
    source: "explicit",
    anchor_id: null,
    bound_at: "2026-01-01T00:00:00.000Z",
    identity_uid: "u",
    identity_id: "alpha",
    persona_digest: "d",
    persona_pack: 5,
  });
  const p = sessionLockPath(fx.stateDir, "s-x");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, corruptRaw);
  assertCode(() => readSessionLock(fx.stateDir, "s-x"), "SESSION_STATE_CORRUPT");

  // lock with an empty pack: parser accepts (string), state reports invalid pack (no default fallback)
  const emptyLockPath = sessionLockPath(fx.stateDir, "s-empty-pack");
  fs.writeFileSync(
    emptyLockPath,
    JSON.stringify({
      schema: 1,
      session_id: "s-empty-pack",
      mode: "identity",
      source: "explicit",
      anchor_id: null,
      bound_at: "2026-01-01T00:00:00.000Z",
      identity_uid: loadIdentity(fx.alphaDir).uid,
      identity_id: "alpha",
      persona_digest: "d",
      persona_pack: "",
    })
  );
  assert.equal(readSessionLock(fx.stateDir, "s-empty-pack")?.persona_pack, "");
  const stE = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-empty-pack",
    workspaceIdentity: null,
  });
  assert.equal(stE.status, "locked");
  if (stE.status === "locked" && stE.mode === "identity") {
    assert.equal(stE.identity_valid, false);
    assert.ok(stE.problem);
  } else {
    assert.fail("expected locked identity state");
  }

  // first-message lock guard still applies for a wake asking for another pack
  const rejected = await runWake({
    identityDir: fx.alphaDir,
    cfg: loadIdentity(fx.alphaDir),
    wakeConfig: wakeCfg(),
    stateDir: fx.stateDir,
    sessionId: "s-lock",
    personaPack: "formal",
  }).then(
    () => null,
    (e: unknown) => e
  );
  assert.ok(isAgentIdentityError(rejected), "wake must reject a pack change on a locked session");
  if (isAgentIdentityError(rejected)) {
    assert.equal(rejected.code, "SESSION_IDENTITY_LOCKED");
    assert.match(rejected.message, /concise/);
  }
  assert.equal(readSessionLock(fx.stateDir, "s-lock")?.persona_pack, "concise");
  assert.equal(readSessionLock(fx.stateDir, "s-lock")?.persona_digest, concise.personaDigest);
});

// ---------------------------------------------------------------------------
// 5. choice state / identities fields; RPC state/select personaPack path
// ---------------------------------------------------------------------------

test("D3a choice state/identities: persona_pack 与 persona_packs 字段；坏 pack 的身份 invalid 不拖死列表", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writePack(fx.betaDir, "broken", { schema: 1, slug: "broken", name: "坏", blocks: ["missing.md"] }, {});
  const list = listChoiceIdentities({ identitiesDir: fx.identitiesDir });
  const alpha = list.find((i) => i.id === "alpha");
  assert.ok(alpha?.valid);
  assert.deepEqual(
    alpha!.persona_packs!.map((p) => p.slug).sort(),
    ["concise", "default", "formal"]
  );
  assert.deepEqual(
    alpha!.persona_packs![0],
    { slug: "default", name: alpha!.persona_packs![0]!.name, description: alpha!.persona_packs![0]!.description, isDefault: true }
  );
  const conciseSum = alpha!.persona_packs!.find((p) => p.slug === "concise")!;
  assert.equal(conciseSum.name, "简洁");
  assert.equal(conciseSum.description, "更短的人格");
  assert.equal(conciseSum.isDefault, false);
  // identity whose pack cannot be loaded is reported invalid with a readable reason; alpha stays listed
  const beta = list.find((i) => i.id === "beta");
  assert.ok(beta, "other identities must still be listed");
  assert.equal(beta!.valid, false);
  assert.ok(beta!.error && /broken/.test(beta!.error.message));
  assert.equal(beta!.persona_packs, undefined);

  // valid pending state carries persona_pack
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-st",
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  const st = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-st",
    workspaceIdentity: null,
  });
  assert.equal(st.status, "pending");
  if (st.status === "pending") {
    assert.equal(st.persona_pack, "concise");
    if (st.mode === "identity") assert.equal(st.identity_id, "alpha");
  }
  // workspace state carries default persona_pack
  const ws = getSessionChoiceState({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-none-yet",
    workspaceIdentity: "alpha",
  });
  assert.equal(ws.status, "workspace");
  if (ws.status === "workspace") assert.equal(ws.persona_pack, "default");

  // remove the broken pack so beta is valid again for RPC
  fs.rmSync(path.join(fx.betaDir, "persona-packs"), { recursive: true, force: true });
  const agents = new Map<string, unknown>([["s-rpc", { id: "s-rpc" }]]);
  const service = new IdentityRpcService({
    config: { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    getAgent: (id) => agents.get(id),
    resolveWorkspace: {
      mapped: () => true,
      match: () => null,
      fallbackSlug: () => null,
      ensure: async () => fx.root,
    },
    warn: () => {},
  });
  const signal = new AbortController().signal;
  const call = async (endpoint: string, payload: unknown) =>
    (await service.call(endpoint, payload, signal)) as RpcResult<ClientState>;
  const okValue = (res: RpcResult<ClientState>): ClientState => {
    assert.equal(res.ok, true, res.ok ? "" : JSON.stringify(res.error));
    return res.value;
  };
  const initial = okValue(await call("state", { sessionId: "s-rpc" }));
  assert.equal(initial.selection.personaPack, "default");
  const alphaItem = initial.identities.items.find((i) => i.id === "alpha")!;
  assert.ok(alphaItem.persona_packs.some((p) => p.slug === "concise" && !p.isDefault));
  assert.equal(alphaItem.persona_packs.some((p) => p.isDefault), true);
  // old payload without personaPack still accepted
  assert.deepEqual(validateChoiceInput({ mode: "identity", identityId: "alpha" }), {
    mode: "identity",
    identityId: "alpha",
    anchorId: null,
  });
  assert.equal(
    (validateChoiceInput({ mode: "identity", identityId: "alpha", personaPack: null }) as { personaPack?: string }).personaPack,
    undefined
  );
  // select with personaPack → pending records the pack, state reflects it pending
  const selected = okValue(
    await call("select", {
      sessionId: "s-rpc",
      choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
    })
  );
  assert.equal(selected.selection.source, "pending");
  assert.equal(selected.selection.personaPack, "concise");
  assert.equal(readPendingChoice(fx.stateDir, "s-rpc")?.persona_pack, "concise");
  // select with a bad pack fails readably and leaves the previous pending intact
  const bad = await call("select", {
    sessionId: "s-rpc",
    choice: { mode: "identity", identityId: "alpha", personaPack: "ghost" },
  });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.error.message, /ghost/);
  assert.equal(readPendingChoice(fx.stateDir, "s-rpc")?.persona_pack, "concise");
  // select with personaPack:null = unspecified → default pending
  const selectedNull = okValue(
    await call("select", {
      sessionId: "s-rpc",
      choice: { mode: "identity", identityId: "alpha", personaPack: null },
    })
  );
  assert.equal(selectedNull.selection.personaPack, "default");
  const rawPending = JSON.parse(fs.readFileSync(pendingPath(fx.stateDir, "s-rpc"), "utf8")) as Record<string, unknown>;
  assert.equal("persona_pack" in rawPending, false);
  // invalid personaPack type rejected with INVALID_ARGS
  const badType = await call("select", {
    sessionId: "s-rpc",
    choice: { mode: "identity", identityId: "alpha", personaPack: 5 },
  });
  assert.equal(badType.ok, false);
  if (!badType.ok) assert.equal(badType.error.code, "INVALID_ARGS");
});

// ---------------------------------------------------------------------------
// 6. locked concise session → buildWakeForAgent keeps concise; default/old lock → default
// ---------------------------------------------------------------------------

test("D3a adapter: 已锁 concise 的会话走 buildWakeForAgent 仍用 concise digest；default 锁/旧锁仍 default", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const validated = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  assert.equal(validated.mode, "identity");
  if (validated.mode !== "identity") return;
  // buildWakeForChoice carries the validated pack and produces concise persona without locking
  const wake = await buildWakeForChoice("s-rpc-lock", validated, fx.stateDir);
  assert.match(wake.text, /## Persona\n\n简洁基座\n示例块/);
  assert.ok(!wake.text.includes("你是远。"));
  assert.equal(readSessionLock(fx.stateDir, "s-rpc-lock"), null, "buildWakeForChoice must not lock by itself");
  bindValidatedChoice(fx.stateDir, "s-rpc-lock", validated);
  assert.equal(readSessionLock(fx.stateDir, "s-rpc-lock")?.persona_pack, "concise");

  const cfg = { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir, identityDir: fx.alphaDir };
  const rebuilt = await buildWakeForAgent("s-rpc-lock", cfg, {});
  assert.match(rebuilt.text, /## Persona\n\n简洁基座\n示例块/);
  assert.ok(!rebuilt.text.includes("你是远。"));
  const cfgFromPack = loadIdentity(fx.alphaDir);
  const lockAfter = readSessionLock(fx.stateDir, "s-rpc-lock");
  assert.equal(lockAfter?.persona_pack, "concise");
  assert.equal(lockAfter?.persona_digest, validated.personaDigest);
  assert.equal(lockAfter?.persona_digest, sha256Hex(loadPersonaPack(fx.alphaDir, cfgFromPack, "concise").text));

  // same identity, default-locked session → buildWakeForAgent uses default (legacy) persona
  const dflt = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha" },
  });
  assert.equal(dflt.mode, "identity");
  if (dflt.mode !== "identity") return;
  bindValidatedChoice(fx.stateDir, "s-rpc-default", dflt);
  const rebuiltDefault = await buildWakeForAgent("s-rpc-default", cfg, {});
  assert.match(rebuiltDefault.text, /## Persona\n\n你是远。/);
  assert.ok(!rebuiltDefault.text.includes("简洁基座"));
  assert.equal(readSessionLock(fx.stateDir, "s-rpc-default")?.persona_pack, undefined);

  // old lock without persona_pack (legacy record) → default
  const legacyPath = sessionLockPath(fx.stateDir, "s-rpc-old");
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({
      schema: 1,
      session_id: "s-rpc-old",
      identity_uid: cfgFromPack.uid,
      identity_id: "alpha",
      persona_digest: sha256Hex(loadPersona(fx.alphaDir, cfgFromPack.persona).text),
      bound_at: "2026-01-01T00:00:00.000Z",
    })
  );
  const rebuiltOld = await buildWakeForAgent("s-rpc-old", cfg, {});
  assert.match(rebuiltOld.text, /## Persona\n\n你是远。/);
  assert.ok(!rebuiltOld.text.includes("简洁基座"));
});

test("D3a adapter: pre-step 绑定 pending(concise) 后 lock 记录 concise，后续 resume 走 concise", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const handlers = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const cleanups: Array<() => void> = [];
  const preSteps: Array<(payload: unknown, next: () => Promise<unknown>) => Promise<unknown>> = [];
  const ctx = {
    effect(callback: () => unknown) {
      const c = callback();
      if (typeof c === "function") cleanups.push(c as () => void);
      return c;
    },
    on(event: string, listener: unknown) {
      if (event === "agent/pre-step") {
        preSteps.push(listener as (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>);
        return () => {};
      }
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(listener as (...args: unknown[]) => unknown);
      return () => {};
    },
    inject() {},
    async emit(event: string, ...args: unknown[]) {
      for (const listener of [...(handlers.get(event) ?? [])]) await listener(...args);
    },
  };
  const cfg = { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir };
  apply(ctx as never, cfg);
  const messages: unknown[] = [];
  const agent = {
    id: "s-step",
    session: { id: "s-step", messages, deriveMessages: () => messages },
    inject() {},
  };
  await ctx.emit("agent/created", { agent, source: "startup" });
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-step",
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  const userMsg = { id: "u1", role: "user", content: [{ type: "text", text: "hi" }], source: { kind: "user" } };
  let i = 0;
  const next = async (): Promise<unknown> =>
    i >= preSteps.length
      ? { kind: "enter", messages: [userMsg] }
      : await preSteps[i++]!({ agent, messages: [userMsg], turn: 1, step: 1 }, next);
  const decision = (await next()) as { kind: string; messages: Array<{ content: Array<{ text?: string }> }> };
  assert.equal(decision.kind, "enter");
  const wake = decision.messages.find((m) => (m as { source?: { kind?: string } }).source?.kind === "agent-identity");
  assert.ok(wake, "wake message was prepended");
  assert.match(wake.content[0]!.text!, /## Persona\n\n简洁基座\n示例块/);
  const lock = readSessionLock(fx.stateDir, "s-step");
  assert.equal(lock?.persona_pack, "concise");
  assert.equal(lock?.identity_id, "alpha");
  // compaction/resume rebuild helper on the now-locked session still uses concise
  const rebuilt = await buildWakeForAgent("s-step", { ...cfg, identityDir: fx.alphaDir }, {});
  assert.match(rebuilt.text, /## Persona\n\n简洁基座\n示例块/);
  cleanups.forEach((c) => c());
});

// ---------------------------------------------------------------------------
// 7. CLI: choice set/state/identities + wake --persona-pack non-dry-run
// ---------------------------------------------------------------------------

test("D3a CLI: choice set/state/identities 带 pack；wake 非 dry-run 写/nodefault 省略；两会话同身份互不影响", (t) => {
  const home = makeTempDir("ai-d3a-cli-");
  t.after(() => rmrf(home));
  // init two identities via CLI (then set their display names)
  assert.equal(runCli(home, ["init", "alpha"]).status, 0);
  assert.equal(runCli(home, ["init", "beta"]).status, 0);
  const identitiesDir = path.join(home, "identities");
  const alphaDir = path.join(identitiesDir, "alpha");
  for (const [slug, display] of [["alpha", "远"], ["beta", "青岚"]] as const) {
    const idFile = path.join(identitiesDir, slug, "identity.json");
    const meta = JSON.parse(fs.readFileSync(idFile, "utf8")) as Record<string, unknown>;
    meta["name"] = display;
    fs.writeFileSync(idFile, JSON.stringify(meta, null, 2) + "\n", "utf8");
  }
  writePack(
    alphaDir,
    "concise",
    { schema: 1, slug: "concise", name: "简洁", description: "更短", blocks: ["00-base.md"] },
    { "00-base.md": "简洁基座" }
  );

  // choice identities --json has persona_packs
  const ids = runCli(home, ["choice", "identities", "--json"]);
  assert.equal(ids.status, 0, ids.stderr);
  const idsJson = JSON.parse(ids.stdout) as Array<{ id: string; valid: boolean; persona_packs?: Array<{ slug: string; isDefault: boolean }> }>;
  const alpha = idsJson.find((i) => i.id === "alpha")!;
  assert.ok(alpha.valid);
  assert.ok(alpha.persona_packs!.some((p) => p.slug === "concise" && !p.isDefault));
  assert.ok(alpha.persona_packs!.some((p) => p.isDefault));

  // choice set with pack → validates + pending has persona_pack
  const set1 = runCli(home, ["choice", "set", "s-c1", "identity", "alpha", "--persona-pack", "concise", "--json"]);
  assert.equal(set1.status, 0, set1.stderr);
  const set1Json = JSON.parse(set1.stdout) as { ok: boolean; pending: { persona_pack?: string }; validated: { personaPack?: string; personaDigest?: string } };
  assert.equal(set1Json.ok, true);
  assert.equal(set1Json.pending.persona_pack, "concise");
  assert.equal(set1Json.validated.personaPack, "concise");
  assert.equal(set1Json.validated.personaDigest, conciseDigest(alphaDir));

  // choice state has persona_pack concise
  const st1 = runCli(home, ["choice", "state", "s-c1", "--json"]);
  assert.equal(st1.status, 0, st1.stderr);
  const st1Json = JSON.parse(st1.stdout) as { ok: boolean; state: { status: string; persona_pack?: string } };
  assert.equal(st1Json.state.status, "pending");
  assert.equal(st1Json.state.persona_pack, "concise");

  // wake same session (non dry-run) succeeds and renders concise, lock records concise
  const w1 = runCli(home, ["wake", "alpha", "--session", "s-c1", "--json"]);
  assert.equal(w1.status, 0, w1.stderr);
  const w1Json = JSON.parse(w1.stdout) as { text: string; digest: string };
  assert.match(w1Json.text, /## Persona\n\n简洁基座/);
  assert.ok(!w1Json.text.includes("青岚"));
  const lock1Path = sessionLockPath(path.join(home, "state"), "s-c1");
  const lock1 = JSON.parse(fs.readFileSync(lock1Path, "utf8")) as SessionLock;
  assert.equal(lock1.persona_pack, "concise");
  assert.equal(lock1.identity_id, "alpha");
  // a leftover pending record is harmless once the lock exists; the lock wins
  const stAfterLock = getSessionChoiceState({
    stateDir: path.join(home, "state"),
    identitiesDir,
    sessionId: "s-c1",
    workspaceIdentity: null,
  });
  assert.equal(stAfterLock.status, "locked");
  if (stAfterLock.status === "locked") assert.equal(stAfterLock.persona_pack, "concise");

  // second session: same identity, default (no --persona-pack)
  const set2 = runCli(home, ["choice", "set", "s-c2", "identity", "alpha", "--json"]);
  assert.equal(set2.status, 0, set2.stderr);
  const set2Json = JSON.parse(set2.stdout) as { ok: boolean; pending: { persona_pack?: string }; validated: { personaPack?: string } };
  assert.equal(set2Json.ok, true);
  assert.equal(set2Json.pending.persona_pack, "default");
  assert.equal(set2Json.validated.personaPack, "default");
  const rawPending2 = JSON.parse(fs.readFileSync(pendingPath(path.join(home, "state"), "s-c2"), "utf8")) as Record<string, unknown>;
  assert.equal("persona_pack" in rawPending2, false);
  const w2 = runCli(home, ["wake", "alpha", "--session", "s-c2", "--json"]);
  assert.equal(w2.status, 0, w2.stderr);
  assert.ok(!(JSON.parse(w2.stdout) as { text: string }).text.includes("简洁基座"));
  const lock2 = readSessionLock(path.join(home, "state"), "s-c2");
  assert.ok(lock2);
  assert.equal(lock2!.persona_pack, undefined);
  assert.equal("persona_pack" in (JSON.parse(fs.readFileSync(sessionLockPath(path.join(home, "state"), "s-c2"), "utf8")) as Record<string, unknown>), false);

  // first session's lock is untouched by the second session
  const lock1Again = readSessionLock(path.join(home, "state"), "s-c1");
  assert.equal(lock1Again?.persona_pack, "concise");
  assert.equal(lock1Again?.persona_digest, lock1.persona_digest);

  // wake --persona-pack directly (no choice) is allowed and locks the pack
  const w3 = runCli(home, ["wake", "alpha", "--session", "s-c3", "--persona-pack", "concise", "--json"]);
  assert.equal(w3.status, 0, w3.stderr);
  assert.match((JSON.parse(w3.stdout) as { text: string }).text, /## Persona\n\n简洁基座/);
  assert.equal(readSessionLock(path.join(home, "state"), "s-c3")?.persona_pack, "concise");

  // missing pack via wake CLI → readable error mentioning the slug, no lock written
  const bad = runCli(home, ["wake", "alpha", "--session", "s-c4", "--persona-pack", "ghost"]);
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /ghost/);
  assert.equal(readSessionLock(path.join(home, "state"), "s-c4"), null);

  // choice set --persona-pack with mode none is rejected; bad pack rejected with readable error and exit 1
  const badNone = runCli(home, ["choice", "set", "s-c5", "none", "--persona-pack", "concise"]);
  assert.notEqual(badNone.status, 0);
  const badSet = runCli(home, ["choice", "set", "s-c6", "identity", "alpha", "--persona-pack", "ghost"]);
  assert.equal(badSet.status, 1);
  assert.match(badSet.stdout, /ghost/);
});

test("D3a CLI: wake --anchor 缺省继承旧锁的 concise，显式 --persona-pack 覆盖为新会话的 pack", (t) => {
  const home = makeTempDir("ai-d3a-anchor-");
  t.after(() => rmrf(home));
  assert.equal(runCli(home, ["init", "alpha"]).status, 0);
  const alphaDir = path.join(home, "identities", "alpha");
  writePack(alphaDir, "concise", { schema: 1, slug: "concise", name: "简洁", blocks: ["00-base.md"] }, { "00-base.md": "简洁基座" });
  writePack(alphaDir, "formal", { schema: 1, slug: "formal", name: "正式", blocks: ["00-base.md"] }, { "00-base.md": "正式基座" });
  const w1 = runCli(home, ["wake", "alpha", "--session", "s-old", "--persona-pack", "concise", "--json"]);
  assert.equal(w1.status, 0, w1.stderr);

  const wInherit = runCli(home, ["wake", "--anchor", "s-old", "--session", "s-new", "--json"]);
  assert.equal(wInherit.status, 0, wInherit.stderr);
  assert.match((JSON.parse(wInherit.stdout) as { text: string }).text, /## Persona\n\n简洁基座/);
  assert.equal(readSessionLock(path.join(home, "state"), "s-new")?.persona_pack, "concise");

  const wOverride = runCli(home, ["wake", "--anchor", "s-old", "--session", "s-new2", "--persona-pack", "formal", "--json"]);
  assert.equal(wOverride.status, 0, wOverride.stderr);
  assert.match((JSON.parse(wOverride.stdout) as { text: string }).text, /## Persona\n\n正式基座/);
  assert.equal(readSessionLock(path.join(home, "state"), "s-new2")?.persona_pack, "formal");
  // the old lock is read-only and keeps concise
  assert.equal(readSessionLock(path.join(home, "state"), "s-old")?.persona_pack, "concise");
});

test("D3.1 RPC switchPersona: 已锁会话切包成功返回新 state，身份不改；坏包报错不写", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const concise = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  assert.equal(concise.mode, "identity");
  if (concise.mode !== "identity") return;
  bindValidatedChoice(fx.stateDir, "s-d31-rpc", concise);
  const service = new IdentityRpcService({
    config: { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    getAgent: (id) => (id === "s-d31-rpc" ? { id } : undefined),
    resolveWorkspace: {
      mapped: () => true,
      match: () => null,
      fallbackSlug: () => null,
      ensure: async () => fx.root,
    },
    warn: () => {},
  });
  const signal = new AbortController().signal;
  const stateBefore = (await service.call("state", { sessionId: "s-d31-rpc" }, signal)) as RpcResult<ClientState>;
  assert.equal(stateBefore.ok, true);
  if (!stateBefore.ok) return;
  assert.equal(stateBefore.value.selection.personaPack, "concise");

  const switched = (await service.call(
    "switchPersona",
    { sessionId: "s-d31-rpc", personaPack: "formal" },
    signal
  )) as RpcResult<ClientState>;
  assert.equal(switched.ok, true, switched.ok ? "" : JSON.stringify(switched.error));
  if (!switched.ok) return;
  assert.equal(switched.value.selection.source, "locked");
  assert.equal(switched.value.selection.identityId, "alpha");
  assert.equal(switched.value.selection.personaPack, "formal");
  assert.equal(switched.value.selection.personaSwitches?.length, 1);
  const lockAfter = readSessionLock(fx.stateDir, "s-d31-rpc");
  assert.equal(lockAfter?.identity_id, "alpha");
  assert.equal(lockAfter?.persona_pack, "formal");
  assert.equal(lockAfter?.persona_switches?.[0]?.by, "client");
  assert.equal(lockAfter?.persona_switches?.[0]?.from, "concise");
  assert.equal(lockAfter?.persona_switches?.[0]?.to, "formal");

  const lockRaw = fs.readFileSync(sessionLockPath(fx.stateDir, "s-d31-rpc"), "utf8");
  const bad = (await service.call(
    "switchPersona",
    { sessionId: "s-d31-rpc", personaPack: "ghost" },
    signal
  )) as RpcResult<ClientState>;
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.match(bad.error.message, /ghost/);
  assert.equal(fs.readFileSync(sessionLockPath(fx.stateDir, "s-d31-rpc"), "utf8"), lockRaw);
});

test("D3.1 switchPersonaPackValidated: 只改人格包字段并追加 switch 记录，幂等与坏包不写", (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const concise = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "alpha", personaPack: "concise" },
  });
  assert.equal(concise.mode, "identity");
  if (concise.mode !== "identity") return;
  bindValidatedChoice(fx.stateDir, "s-switch", concise);
  const before = readSessionLock(fx.stateDir, "s-switch");
  assert.ok(before);
  const lockPath = sessionLockPath(fx.stateDir, "s-switch");
  const beforeRaw = fs.readFileSync(lockPath, "utf8");

  const changed = switchPersonaPackValidated({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-switch",
    personaPack: "formal",
    by: "cli",
    at: "2026-12-16T13:00:00.000Z",
  });
  assert.equal(changed.changed, true);
  assert.equal(changed.seq, 1);
  const after = readSessionLock(fx.stateDir, "s-switch");
  assert.ok(after);
  assert.equal(after.identity_id, "alpha");
  assert.equal(after.identity_uid, before!.identity_uid);
  assert.equal(after.anchor_id, before!.anchor_id);
  assert.equal(after.persona_pack, "formal");
  assert.equal(after.persona_switches?.length, 1);
  assert.deepEqual(after.persona_switches?.[0], {
    seq: 1,
    from: "concise",
    to: "formal",
    at: "2026-12-16T13:00:00.000Z",
    by: "cli",
  });

  const rawAfterSwitch = fs.readFileSync(lockPath, "utf8");
  const same = switchPersonaPackValidated({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s-switch",
    personaPack: "formal",
  });
  assert.equal(same.changed, false);
  assert.equal(same.seq, null);
  assert.equal(fs.readFileSync(lockPath, "utf8"), rawAfterSwitch);
  assert.equal(readSessionLock(fx.stateDir, "s-switch")?.persona_switches?.length, 1);

  assertCode(
    () =>
      switchPersonaPackValidated({
        stateDir: fx.stateDir,
        identitiesDir: fx.identitiesDir,
        sessionId: "s-switch",
        personaPack: "ghost",
      }),
    "IDENTITY_INVALID"
  );
  assert.equal(fs.readFileSync(lockPath, "utf8"), rawAfterSwitch);
  assert.notEqual(beforeRaw, rawAfterSwitch);
});



test("P0-3 RPC: deleteIdentity rejects locks even with force=true; detachSessions=true passes through and returns backupId/detachedLocks", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  // Clean broken packs left by fixture? Not needed for alpha; ensure beta is valid too.
  fs.rmSync(path.join(fx.betaDir, "persona-packs"), { recursive: true, force: true });
  const alphaDir = path.join(fx.identitiesDir, "alpha");
  const uid = JSON.parse(fs.readFileSync(path.join(alphaDir, "identity.json"), "utf8")).uid as string;
  // Lock s-rpc-del to alpha using the validated choice helper (keeps the real lock schema).
  const validated = validateChoice({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir, choice: { mode: "identity", identityId: "alpha" } });
  assert.equal(validated.mode, "identity");
  if (validated.mode !== "identity") return;
  bindValidatedChoice(fx.stateDir, "s-rpc-del", validated);
  assert.equal(readSessionLock(fx.stateDir, "s-rpc-del")?.identity_id, "alpha");
  assert.equal(readSessionLock(fx.stateDir, "s-rpc-del")?.identity_uid, uid);

  const agents = new Map<string, unknown>([["s-rpc-del", { id: "s-rpc-del" }]]);
  const service = new IdentityRpcService({
    config: { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    getAgent: (id) => agents.get(id),
    resolveWorkspace: {
      mapped: () => true,
      match: () => null,
      fallbackSlug: () => null,
      ensure: async () => fx.root,
    },
    warn: () => {},
  });
  const signal = new AbortController().signal;

  const preview = (await service.call(
    "identityDeletePreview",
    { sessionId: "s-rpc-del", identityId: "alpha" },
    signal
  )) as RpcResult<{ canDelete: boolean; canForce: boolean; canDetachSessions: boolean }>;
  assert.equal(preview.ok, true, preview.ok ? "" : JSON.stringify(preview.error));
  if (preview.ok) {
    assert.equal(preview.value.canForce, false);
    assert.equal(preview.value.canDetachSessions, true);
  }

  // Old semantics via RPC: force=true must NOT detach a locked session.
  const forced = (await service.call(
    "deleteIdentity",
    { sessionId: "s-rpc-del", identityId: "alpha", confirm: "alpha", force: true },
    signal
  )) as RpcResult<unknown>;
  assert.equal(forced.ok, false);
  if (!forced.ok) assert.match(forced.error.message, /--detach-sessions/);
  assert.equal(readSessionLock(fx.stateDir, "s-rpc-del")?.identity_id, "alpha");

  // Non-boolean detachSessions is rejected as invalid args.
  const bad = (await service.call(
    "deleteIdentity",
    { sessionId: "s-rpc-del", identityId: "alpha", confirm: "alpha", detachSessions: "yes" },
    signal
  )) as RpcResult<unknown>;
  assert.equal(bad.ok, false);

  // Explicit detachSessions passes through and deletes.
  const detached = (await service.call(
    "deleteIdentity",
    { sessionId: "s-rpc-del", identityId: "alpha", confirm: "alpha", detachSessions: true },
    signal
  )) as RpcResult<{ state: ClientState; deleted: { identityId: string; backupId: string; detachedLocks: number; detachedPending: number } }>;
  assert.equal(detached.ok, true, detached.ok ? "" : JSON.stringify(detached.error));
  if (!detached.ok) return;
  assert.equal(detached.value.deleted.identityId, "alpha");
  assert.equal(detached.value.deleted.detachedLocks, 1);
  assert.ok(detached.value.deleted.backupId.length > 0);
  assert.equal(fs.existsSync(alphaDir), false);
  assert.equal(readSessionLock(fx.stateDir, "s-rpc-del"), null);
  const state = (await service.call("state", { sessionId: "s-rpc-del" }, signal)) as RpcResult<ClientState>;
  assert.equal(state.ok, true, state.ok ? "" : JSON.stringify(state.error));
  if (state.ok) assert.equal(state.value.selection.source, "none");
});
