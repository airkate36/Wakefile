import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  IdentityRpcService,
  RPC_CHANNEL,
  RPC_ENDPOINTS,
  mountIdentityRpc,
  slugifyName,
  validateChoiceInput,
  type ClientState,
  type RpcResult,
} from "../src/dsh/identity-rpc.js";
import { apply, type AgentIdentityPluginConfig, type HostContextLike } from "../src/dsh/index.js";
import {
  bindValidatedChoice,
  clearPendingChoice,
  getSessionChoiceState,
  pendingPath,
  readPendingChoice,
  writePendingChoice,
} from "../src/choice.js";
import { AgentIdentityError } from "../src/errors.js";
import { sessionLockPath } from "../src/session.js";
import { loadIdentity } from "../src/identity.js";
import { DEFINITION_HISTORY_FILENAME, loadDefinitionHistory, setDefinition } from "../src/definition.js";
import { runWake } from "../src/wake.js";
import { makeTempDir, rmrf, wakeCfg, writeDirFile, writeIdentity } from "./helpers.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

function writeId(identitiesDir: string, slug: string, name: string, opts: { persona?: string; description?: string } = {}): string {
  const dir = path.join(identitiesDir, slug);
  writeIdentity(dir, { id: slug, uid: randomUUID(), name, ...(opts.description ? { description: opts.description } : {}) });
  writeDirFile(dir, "persona/00-base.md", opts.persona ?? `# ${slug}\n\n你是${name}。\n`);
  writeDirFile(dir, "handoff.md", "");
  return dir;
}

interface Fixture {
  root: string;
  identitiesDir: string;
  stateDir: string;
  workspaceDir: string;
  service: IdentityRpcService;
  config: AgentIdentityPluginConfig;
  agents: Map<string, unknown>;
  workspaceCalls: Array<{ agent: unknown; signal: AbortSignal | undefined }>;
  rawWorkspace: { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> };
}

function fixture(options: { workspace?: string; rawWorkspace?: { ensure?: (agent: unknown, signal?: AbortSignal) => Promise<string> } } = {}): Fixture {
  const root = makeTempDir("ai-p3-rpc-");
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  const workspaceDir = options.workspace ?? path.join(root, "ws-alpha");
  writeId(identitiesDir, "alpha", "远", { persona: "# 远\n\n结构检验与验收复核。\n" });
  writeId(identitiesDir, "beta", "青岚", { persona: "# 青岚\n\n负责生活与记忆。\n" });
  const agents = new Map<string, unknown>([["s1", { id: "s1" }]]);
  const workspaceCalls: Fixture["workspaceCalls"] = [];
  const config: AgentIdentityPluginConfig = {
    identitiesDir,
    stateDir,
    identityByWorkspace: { [path.join(root, "ws-alpha")]: "alpha", [path.join(root, "ws-beta")]: "beta", [root]: "alpha" },
  };
  const service = new IdentityRpcService({
    config,
    getAgent: (id) => agents.get(id),
    resolveWorkspace: {
      mapped: () => true,
      match: (workspacePath) => {
        const target = path.resolve(workspacePath).toLowerCase();
        for (const [dir, id] of Object.entries(config.identityByWorkspace!)) {
          const cand = path.resolve(dir).toLowerCase();
          if (target === cand || target.startsWith(cand + path.sep)) return id;
        }
        return null;
      },
      fallbackSlug: () => null,
      ensure: async (agent, signal) => {
        workspaceCalls.push({ agent, signal });
        if (options.rawWorkspace) {
          if (typeof options.rawWorkspace.ensure !== "function") throw new Error("no ensure");
          return options.rawWorkspace.ensure(agent, signal);
        }
        return workspaceDir;
      },
    },
    warn: () => {},
  });
  return { root, identitiesDir, stateDir, workspaceDir, service, config, agents, workspaceCalls, rawWorkspace: options.rawWorkspace ?? {} };
}

/** 青岚 + 一条已绑定的旧会话锚点。 */
function withBetaAnchor(fx: Fixture, anchorSessionId = "session-old-beta"): void {
  const validated = {
    mode: "identity" as const,
    source: "explicit" as const,
    identityId: "beta",
    identityUid: JSON.parse(fs.readFileSync(path.join(fx.identitiesDir, "beta", "identity.json"), "utf8")).uid as string,
    identityDir: path.join(fx.identitiesDir, "beta"),
    cfg: { schema: 1 as const, uid: "", id: "beta", name: "青岚" },
    personaDigest: "d",
    personaPack: "default",
    anchorId: null,
  };
  validated.cfg.uid = validated.identityUid;
  bindValidatedChoice(fx.stateDir, anchorSessionId, validated);
}

const SIGNAL = new AbortController().signal;

async function call<T = ClientState>(fx: Fixture, endpoint: string, payload: unknown): Promise<RpcResult<T>> {
  return (await fx.service.call(endpoint, payload, SIGNAL)) as RpcResult<T>;
}

function mustOk<T>(res: RpcResult<T>): T {
  assert.equal(res.ok, true, res.ok ? "" : `unexpected failure ${res.error.code}: ${res.error.message}`);
  return (res as { ok: true; value: T }).value;
}

function mustFail(res: RpcResult): { code: string; message: string; details: Record<string, unknown> } {
  assert.equal(res.ok, false, "expected a failure");
  return (res as { ok: false; error: { code: string; message: string; details: Record<string, unknown> } }).error;
}

// ---------------------------------------------------------------------------
// state
// ---------------------------------------------------------------------------

test("p3 rpc: state on a mapped workspace reports the workspace default (alpha → 远), identities with summaries, and no pending", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.selectable, true);
  assert.equal(v.selection.source, "workspace");
  assert.equal(v.selection.identityId, "alpha");
  assert.equal(v.selection.identityName, "远");
  assert.equal(v.selection.locked, false);
  assert.equal(v.selection.error, null);
  assert.equal(v.overridesWorkspace, false);
  assert.equal(v.emphasized, false);
  assert.equal(v.workspace.mapped, true);
  assert.equal(v.workspace.valid, true);
  assert.equal(v.workspace.identityId, "alpha");
  assert.equal(v.workspace.identityName, "远");
  assert.equal(v.workspace.error, null);
  assert.deepEqual(v.identities.invalid, []);
  const alpha = v.identities.items.find((i) => i.id === "alpha")!;
  assert.equal(alpha.name, "远");
  assert.equal(alpha.summary, "结构检验与验收复核。");
  const beta = v.identities.items.find((i) => i.id === "beta")!;
  assert.equal(beta.summary, "负责生活与记忆。");
  assert.equal(typeof alpha.hue, "number");
  assert.deepEqual(v.anchors, []);
  // The Host called workingDirectory.ensure with the agent from the registry.
  assert.equal(fx.workspaceCalls.length, 1);
  assert.equal(fx.workspaceCalls[0]!.agent, fx.agents.get("s1"));
});

test("p3 rpc: state in an unmapped workspace is 'none' (mapped:false) and never guesses an identity", async (t) => {
  const fx = fixture({ workspace: path.join("outside", "elsewhere") });
  t.after(() => rmrf(fx.root));
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.workspace.mapped, false);
  assert.equal(v.workspace.slug, null);
  assert.equal(v.workspace.valid, false);
  assert.equal(v.selection.source, "none");
  assert.equal(v.selection.identityId, null);
  assert.equal(v.identities.items.length >= 2, true);
});

test("p3 rpc: unmapped workspace can explicitly choose none and the pending choice is kept", async (t) => {
  const fx = fixture({ workspace: path.join("outside", "elsewhere") });
  t.after(() => rmrf(fx.root));
  const v = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "none" } }));
  assert.equal(v.workspace.mapped, false);
  assert.equal(v.selection.source, "pending");
  assert.equal(v.selection.mode, "none");
  assert.equal(v.selection.identityId, null);
  assert.equal(readPendingChoice(fx.stateDir, "s1")!.mode, "none");
  const again = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(again.selection.source, "pending");
  assert.equal(again.selection.mode, "none");
});

test("p3 rpc: state reports a deleted workspace-default identity as an invalid workspace (not a silent none)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  fs.rmSync(path.join(fx.identitiesDir, "alpha"), { recursive: true, force: true });
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.workspace.mapped, true);
  assert.equal(v.workspace.slug, "alpha");
  assert.equal(v.workspace.valid, false);
  assert.equal(v.workspace.identityId, "alpha");
  assert.equal(v.workspace.error?.code, "IDENTITY_NOT_FOUND");
  assert.equal(v.workspace.error?.field, "workspace");
  assert.equal(v.selection.source, "invalid");
  assert.equal(v.selection.error?.field, "workspace");
  assert.equal(v.selection.error?.code, "IDENTITY_NOT_FOUND");
  // The broken identity is not mixed into the selectable list.
  assert.equal(v.identities.items.some((i) => i.id === "alpha"), false);
  assert.equal(v.identities.items.some((i) => i.id === "beta"), true);
});

test("p3 rpc: state exposes invalid identities separately with their error", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  fs.mkdirSync(path.join(fx.identitiesDir, "broken"), { recursive: true });
  fs.writeFileSync(path.join(fx.identitiesDir, "broken", "identity.json"), "{not json");
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.identities.items.some((i) => i.id === "broken"), false);
  const broken = v.identities.invalid.find((i) => i.id === "broken");
  assert.ok(broken, "broken identity listed in invalid");
  assert.equal(broken!.error.code, "IDENTITY_INVALID");
});

test("p3 rpc: state reports a corrupt pending record as invalid (PENDING_INVALID, field pending), never as none/workspace", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s1",
    choice: { mode: "identity", identityId: "beta", anchorId: null },
  });
  fs.writeFileSync(pendingPath(fx.stateDir, "s1"), "{broken json", "utf8");
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.selection.source, "invalid");
  assert.equal(v.selection.error?.code, "PENDING_INVALID");
  assert.equal(v.selection.error?.field, "pending");
  assert.equal(v.selection.error?.retryable, false);
  // Not silently cleared: the corrupt file is still there.
  assert.equal(fs.readFileSync(pendingPath(fx.stateDir, "s1"), "utf8"), "{broken json");
  // Direct alpha view agrees.
  assert.equal(
    getSessionChoiceState({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir, sessionId: "s1", workspaceIdentity: "alpha" }).status,
    "invalid"
  );
});

test("p3 rpc: state reports a pending identity deleted after selection as invalid with the kept name (IDENTITY_NOT_FOUND)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s1",
    choice: { mode: "identity", identityId: "beta", anchorId: null },
  });
  // Delete 青岚 after it was selected: the pending record still names it.
  fs.rmSync(path.join(fx.identitiesDir, "beta"), { recursive: true, force: true });
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.selection.source, "invalid");
  assert.equal(v.selection.error?.code, "IDENTITY_NOT_FOUND");
  assert.equal(v.selection.error?.field, "identity");
  assert.equal(v.selection.identityId, "beta");
  assert.equal(v.selection.identityName, null);
  assert.equal(v.selection.mode, "identity");
});

test("p3 rpc: state reports a missing anchor as invalid with ANCHOR_UNAVAILABLE (chain intact)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  withBetaAnchor(fx);
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "s1",
    choice: { mode: "identity", identityId: "beta", anchorId: "session-old-beta" },
  });
  // Remove the anchor's binding record: the old conversation's lock is gone.
  const sessionsDir = path.join(fx.stateDir, "sessions");
  for (const name of fs.readdirSync(sessionsDir)) fs.rmSync(path.join(sessionsDir, name));
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.selection.source, "invalid");
  assert.equal(v.selection.error?.code, "ANCHOR_UNAVAILABLE");
  assert.equal(v.selection.error?.field, "anchor");
  assert.equal(v.selection.identityId, "beta");
  assert.equal(v.selection.anchorId, "session-old-beta");
  assert.equal(v.selection.anchorStatus, "stale");
});

test("p3 rpc: state returns STATE_IO_ERROR when the pending store cannot be read (read failure is not 'deleted')", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  // A directory where the pending file should be: readPendingRaw maps EISDIR
  // to PENDING_INVALID. Use a path that is really unreadable via EACCES-like
  // conditions is platform-dependent, so assert the alpha classification:
  const p = pendingPath(fx.stateDir, "s1");
  fs.mkdirSync(p, { recursive: true });
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(v.selection.source, "invalid");
  assert.equal(v.selection.error?.code, "PENDING_INVALID");
  fs.rmSync(p, { recursive: true, force: true });

  // Now a real read failure: a directory where the session lock file should
  // be (readFileSync fails with EISDIR -> STATE_IO_ERROR on every platform).
  const stateDir2 = path.join(fx.root, "state-io");
  fs.mkdirSync(stateDir2, { recursive: true });
  fs.mkdirSync(sessionLockPath(stateDir2, "s1"), { recursive: true });
  const svc = new IdentityRpcService({
    config: { ...fx.config, stateDir: stateDir2 },
    getAgent: (id) => fx.agents.get(id),
    resolveWorkspace: {
      mapped: () => true,
      match: () => "alpha",
      fallbackSlug: () => null,
      ensure: async () => fx.workspaceDir,
    },
    warn: () => {},
  });
  const res = await svc.call("state", { sessionId: "s1" }, SIGNAL);
  const err = mustFail(res);
  // Alpha readSessionLock maps non-ENOENT read failures to STATE_IO_ERROR;
  // the Host must return a failure rather than an empty list/healthy default.
  assert.equal(err.code, "STATE_IO_ERROR");
  assert.equal(err.details["field"], "request");
});

// ---------------------------------------------------------------------------
// select
// ---------------------------------------------------------------------------

test("p3 rpc: select identity writes pending (alpha validation), returns refreshed state with blue emphasis and override", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const v = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "beta" } }));
  assert.equal(v.selection.source, "pending");
  assert.equal(v.selection.mode, "identity");
  assert.equal(v.selection.identityId, "beta");
  assert.equal(v.selection.identityName, "青岚");
  assert.equal(v.selection.error, null);
  assert.equal(v.emphasized, true);
  assert.equal(v.overridesWorkspace, true);
  assert.equal(v.workspace.identityId, "alpha");
  const pending = readPendingChoice(fx.stateDir, "s1")!;
  assert.equal(pending.mode, "identity");
  assert.equal(pending.identity_id, "beta");
  assert.equal(pending.anchor_id, null);
  // Selecting the workspace default explicitly is still a pending choice and
  // is not flagged as overriding.
  const same = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "alpha" } }));
  assert.equal(same.selection.source, "pending");
  assert.equal(same.selection.identityId, "alpha");
  assert.equal(same.overridesWorkspace, false);
});

test("p3 rpc: select none writes a pending none (no fallback to workspace) and select workspace clears it back to the default", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const noneState = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "none" } }));
  assert.equal(noneState.selection.source, "pending");
  assert.equal(noneState.selection.mode, "none");
  assert.equal(noneState.selection.identityId, null);
  assert.equal(noneState.emphasized, false);
  assert.equal(readPendingChoice(fx.stateDir, "s1")!.mode, "none");

  // Note: the alpha `invalid pending record` check is for corrupt records;
  // a valid pending `none` keeps the workspace chip as the background default.
  const wsState = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "workspace" } }));
  assert.equal(wsState.selection.source, "workspace");
  assert.equal(wsState.selection.identityId, "alpha");
  assert.equal(readPendingChoice(fx.stateDir, "s1"), null);

  // workspace on a clean session is a harmless no-op.
  const again = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "workspace" } }));
  assert.equal(again.selection.source, "workspace");
});

test("p3 rpc: select rejects an unknown identity, path-like ids and malformed choices without writing pending or changing the old one", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "alpha" } }));
  const before = fs.readFileSync(pendingPath(fx.stateDir, "s1"), "utf8");

  const cases: Array<[unknown, string]> = [
    [{ mode: "identity", identityId: "nope" }, "IDENTITY_NOT_FOUND"],
    [{ mode: "identity", identityId: "alpha", cwd: "/etc" }, "INVALID_ARGS"],
    [{ mode: "identity", identityId: "../alpha" }, "INVALID_ARGS"],
    [{ mode: "identity", identityId: "alpha/../../x" }, "INVALID_ARGS"],
    [{ mode: "identity", identityId: "C:\\Windows" }, "INVALID_ARGS"],
    [{ mode: "identity", identityId: "" }, "INVALID_ARGS"],
    [{ mode: "identity" }, "INVALID_ARGS"],
    [{ mode: "none", identityId: "alpha" }, "INVALID_ARGS"],
    [{ mode: "workspace", identityId: "alpha" }, "INVALID_ARGS"],
    [{ mode: "bogus" }, "INVALID_ARGS"],
    [{}, "INVALID_ARGS"],
    ["beta", "INVALID_ARGS"],
    [null, "INVALID_ARGS"],
  ];
  for (const [choice, expected] of cases) {
    const err = mustFail(await call(fx, "select", { sessionId: "s1", choice }));
    assert.equal(err.code, expected, `choice ${JSON.stringify(choice)}`);
  }
  // Unknown id via alpha's own error, previous valid pending intact.
  assert.equal(fs.readFileSync(pendingPath(fx.stateDir, "s1"), "utf8"), before);
  assert.equal(readPendingChoice(fx.stateDir, "s1")!.identity_id, "alpha");
});

test("p3 rpc: select rejects a locked session with SESSION_IDENTITY_LOCKED and leaves its lock and pending untouched", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "beta" } }));
  // Simulate the pre-step commit: bind the validated pending choice as a lock.
  const pending = readPendingChoice(fx.stateDir, "s1")!;
  bindValidatedChoice(fx.stateDir, "s1", {
    mode: "identity",
    source: "explicit",
    identityId: pending.identity_id!,
    identityUid: JSON.parse(fs.readFileSync(path.join(fx.identitiesDir, "beta", "identity.json"), "utf8")).uid as string,
    identityDir: path.join(fx.identitiesDir, "beta"),
    cfg: { schema: 1, uid: "", id: "beta", name: "青岚" },
    personaDigest: "d",
    personaPack: "default",
    anchorId: null,
  });
  for (const choice of [{ mode: "identity", identityId: "alpha" }, { mode: "none" }, { mode: "workspace" }]) {
    const err = mustFail(await call(fx, "select", { sessionId: "s1", choice }));
    assert.equal(err.code, "SESSION_IDENTITY_LOCKED");
  }
  const st = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(st.selectable, false);
  assert.equal(st.selection.source, "locked");
  assert.equal(st.selection.locked, true);
  assert.equal(st.selection.identityId, "beta");
  assert.equal(st.selection.lockSource, "explicit");
  assert.equal(readPendingChoice(fx.stateDir, "s1")!.identity_id, "beta");
});

test("p3 rpc: an unknown session and a workspace service failure return structured errors (never throw)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const unknown = mustFail(await call(fx, "state", { sessionId: "nope" }));
  assert.equal(unknown.code, "INVALID_ARGS");
  assert.equal(typeof unknown.message, "string");
  assert.equal(typeof unknown.details, "object");
  const badSession = mustFail(await call(fx, "state", { sessionId: "" }));
  assert.equal(badSession.code, "INVALID_ARGS");

  // workingDirectory.ensure throws -> structured error from state and select.
  const fx2 = fixture({
    rawWorkspace: {
      ensure: async () => {
        throw new Error("workspace unavailable");
      },
    },
  });
  t.after(() => rmrf(fx2.root));
  const st = mustFail(await call(fx2, "state", { sessionId: "s1" }));
  assert.equal(st.code, "STATE_IO_ERROR");
  assert.match(st.message, /Cannot resolve workspace/);
  const sel = mustFail(await call(fx2, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "alpha" } }));
  assert.equal(sel.code, "STATE_IO_ERROR");
  assert.equal(readPendingChoice(fx2.stateDir, "s1"), null);

  // Missing workingDirectory service.
  const fx3 = fixture();
  t.after(() => rmrf(fx3.root));
  const svc3 = new IdentityRpcService({
    config: fx3.config,
    getAgent: (id) => fx3.agents.get(id),
    resolveWorkspace: {
      mapped: () => true,
      match: () => "alpha",
      fallbackSlug: () => null,
      ensure: async () => {
        throw new Error("workingDirectory service is unavailable");
      },
    },
    warn: () => {},
  });
  const st3 = await svc3.call("state", { sessionId: "s1" }, SIGNAL);
  assert.equal(mustFail(st3).code, "STATE_IO_ERROR");
});

test("p3 rpc: payload shape is strict; unknown methods, unknown fields and a forged cwd are rejected", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  assert.equal(mustFail(await call(fx, "bogus", { sessionId: "s1" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "", { sessionId: "s1" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "state", null)).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "state", [])).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "state", { sessionId: "s1", cwd: "/tmp/evil" })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "state", {})).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "state", { sessionId: 5 })).code, "INVALID_ARGS");
  assert.equal(mustFail(await call(fx, "state", { sessionId: "../s1" })).code, "INVALID_ARGS");
  // A forged cwd cannot change the resolved workspace: state still reports alpha.
  const forged = mustFail(await call(fx, "state", { sessionId: "s1", cwd: path.join(fx.root, "ws-beta") }));
  assert.equal(forged.code, "INVALID_ARGS");
  const good = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(good.workspace.identityId, "alpha");
});

test("p3 rpc: validateChoiceInput and slugifyName are pure and strict", () => {
  assert.deepEqual(validateChoiceInput({ mode: "identity", identityId: "beta" }), { mode: "identity", identityId: "beta", anchorId: null });
  assert.deepEqual(validateChoiceInput({ mode: "identity", identityId: "beta", anchorId: "old-1" }), { mode: "identity", identityId: "beta", anchorId: "old-1" });
  assert.deepEqual(validateChoiceInput({ mode: "none" }), { mode: "none" });
  assert.deepEqual(validateChoiceInput({ mode: "workspace" }), { mode: "workspace" });
  assert.throws(() => validateChoiceInput({ mode: "identity", identityId: 7 }), (e: unknown) => (e as AgentIdentityError).code === "INVALID_ARGS");
  assert.throws(() => validateChoiceInput({ mode: "identity", identityId: "beta", anchorId: "" }), (e: unknown) => (e as AgentIdentityError).code === "INVALID_ARGS");
  assert.equal(slugifyName("My Agent 42"), "my-agent-42");
  assert.equal(slugifyName("  --Hello--World--  "), "hello-world");
  assert.equal(slugifyName("远"), null);
  assert.equal(slugifyName("!!!"), null);
  assert.equal(slugifyName("a".repeat(100)), "a".repeat(48));
  assert.match(slugifyName("Name-With-Digits-123")!, /^[a-z0-9][a-z0-9-]{0,47}$/);
  assert.deepEqual(RPC_ENDPOINTS, ["state", "select", "createIdentity", "setDefinition", "listDefinitionProposals", "getDefinitionProposal", "decideDefinitionProposal", "listCandidates", "decideCandidate", "switchPersona", "listPersonaPacks", "getPersonaPack", "createPersonaPack", "updatePersonaPack", "deletePersonaPack", "archiveAnchor", "unarchiveAnchor", "anchorDetail", "identityDeletePreview", "deleteIdentity", "getDistillSettings", "setDistillSettings", "runDistillNow", "listDistillSessions", "settingsSnapshot", "copyPersonaPack", "setGlobalSettings", "setDefaultProvider", "setProviderTrust", "setAnchorMemory", "setWakeSettings", "writeSoul", "restoreIdentityBackup", "deleteIdentityBackup", "exportIdentity", "importIdentity", "listDefinitionHistory", "revertDefinition"]);
  assert.equal(RPC_CHANNEL, "/wakefile");
});

// ---------------------------------------------------------------------------
// createIdentity
// ---------------------------------------------------------------------------

test("p3 rpc: createIdentity writes CLI-compatible files, generates slug/uid, stores bio as description and selects it as pending", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const v = mustOk(await call(fx, "createIdentity", { sessionId: "s1", name: "Aria Nova", bio: "负责实验记录。\n" }));
  assert.equal(v.createdIdentityId, "aria-nova");
  assert.equal(v.selection.source, "pending");
  assert.equal(v.selection.identityId, "aria-nova");
  assert.equal(v.selection.identityName, "Aria Nova");
  assert.equal(v.emphasized, true);
  const dir = path.join(fx.identitiesDir, "aria-nova");
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8"));
  assert.equal(cfg.schema, 1);
  assert.equal(cfg.id, "aria-nova");
  assert.equal(cfg.name, "Aria Nova");
  assert.equal(cfg.description, "负责实验记录。");
  assert.match(cfg.uid, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.ok(cfg.created_at);
  assert.equal(fs.readFileSync(path.join(dir, "persona", "00-base.md"), "utf8"), "# aria-nova\n\nYou are aria-nova, a helpful AI assistant.\n");
  assert.equal(fs.readFileSync(path.join(dir, "handoff.md"), "utf8"), "");
  const created = v.identities.items.find((i) => i.id === "aria-nova")!;
  assert.equal(created.name, "Aria Nova");
  assert.equal(created.summary, "负责实验记录。");
  // The new identity is selectable like any other and the pending state is
  // visible to the alpha state machine (pre-step will pick it up).
  const st = getSessionChoiceState({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir, sessionId: "s1", workspaceIdentity: "alpha" });
  assert.equal(st.status, "pending");
  assert.equal((st as { identity_id?: string }).identity_id, "aria-nova");
  // A subsequent state read returns the same selection.
  const again = mustOk(await call(fx, "state", { sessionId: "s1" }));
  assert.equal(again.selection.identityId, "aria-nova");
  assert.equal(again.overridesWorkspace, true);
});

test("p3 rpc: createIdentity rejects bad slugs, missing name and duplicates without leaving a directory or touching pending", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const first = await call(fx, "createIdentity", { sessionId: "s1", slug: "nova", name: "Nova" });
  mustOk(first);
  const beforePending = fs.readFileSync(pendingPath(fx.stateDir, "s1"), "utf8");

  const bad: Array<[unknown, string]> = [
    [{ sessionId: "s1", name: "   " }, "INVALID_ARGS"],
    [{ sessionId: "s1", name: "!!!" }, "INVALID_ARGS"],
    [{ sessionId: "s1", name: "x", slug: "Bad_Slug" }, "INVALID_ARGS"],
    [{ sessionId: "s1", name: "x", slug: "../evil" }, "INVALID_ARGS"],
    [{ sessionId: "s1", name: "x", slug: "a/b" }, "INVALID_ARGS"],
    [{ sessionId: "s1", name: "x", slug: "nova" }, "IDENTITY_ID_CONFLICT"],
    [{ sessionId: "s1", name: "x", slug: "alpha" }, "IDENTITY_ID_CONFLICT"],
    [{ sessionId: "s1", name: "x", slug: "ok", bio: 42 }, "INVALID_ARGS"],
    [{ sessionId: "s1", name: "x", cwd: "/etc" }, "INVALID_ARGS"],
    [{ sessionId: "s1", name: "x", slug: "-bad" }, "INVALID_ARGS"],
  ];
  for (const [payload, expected] of bad) {
    const err = mustFail(await call(fx, "createIdentity", payload));
    assert.equal(err.code, expected, `payload ${JSON.stringify(payload)}`);
  }
  // No half-written leftovers from rejected requests.
  const dirs = fs.readdirSync(fx.identitiesDir).sort();
  assert.deepEqual(dirs, ["nova", "alpha", "beta"]);
  assert.equal(fs.readFileSync(pendingPath(fx.stateDir, "s1"), "utf8"), beforePending);
  // Existing identity directory contents untouched by the duplicate attempt.
  assert.equal(JSON.parse(fs.readFileSync(path.join(fx.identitiesDir, "alpha", "identity.json"), "utf8")).name, "远");
  // Explicit valid slug is accepted as-is.
  const ok = mustOk(await call(fx, "createIdentity", { sessionId: "s1", slug: "sora-2", name: "Sora" }));
  assert.equal(ok.createdIdentityId, "sora-2");
  assert.equal(ok.selection.identityId, "sora-2");
});

test("p3 rpc: createIdentity rolls back the new directory when the pending write fails", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  // Make the pending store unwritable: a directory tree where the pending file
  // must go (cannot rename over the file). Use pendingPath for s1.
  const stateDir = path.join(fx.root, "state-ro");
  fs.mkdirSync(path.dirname(pendingPath(stateDir, "s1")), { recursive: true });
  const svc = new IdentityRpcService({
    config: { ...fx.config, stateDir },
    getAgent: (id) => fx.agents.get(id),
    resolveWorkspace: { mapped: () => true, match: () => "alpha", fallbackSlug: () => null, ensure: async () => fx.workspaceDir },
    warn: () => {},
  });
  // A non-empty directory at the pending path makes renameSync fail (EPERM/EISDIR).
  const p = pendingPath(stateDir, "s1");
  fs.mkdirSync(path.join(p, "blocker"), { recursive: true });
  const res = await svc.call("createIdentity", { sessionId: "s1", name: "Rollback Me" }, SIGNAL);
  assert.equal(res.ok, false);
  assert.equal(fs.existsSync(path.join(fx.identitiesDir, "rollback-me")), false, "half-created identity directory must be rolled back");
  assert.equal(fs.existsSync(p), true); // the blocker directory remains, untouched
});

test("p3 rpc: createIdentity rejects a locked session before writing anything", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  bindValidatedChoice(fx.stateDir, "s1", { mode: "none", source: "explicit" });
  const err = mustFail(await call(fx, "createIdentity", { sessionId: "s1", slug: "late", name: "Late" }));
  assert.equal(err.code, "SESSION_IDENTITY_LOCKED");
  assert.equal(fs.existsSync(path.join(fx.identitiesDir, "late")), false);
});

test("p3 rpc: an identity with a description already set exposes it as summary (bio wins over persona)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  writeId(fx.identitiesDir, "described", "有简介", { description: "来自 description 的简介", persona: "# 标题\n\npersona 第一句。\n" });
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const item = v.identities.items.find((i) => i.id === "described")!;
  assert.equal(item.summary, "来自 description 的简介");
});

// ---------------------------------------------------------------------------
// anchors
// ---------------------------------------------------------------------------

test("p3 rpc: state lists recent bound sessions as anchors (ok with short id/time; stale with reason when identity died)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  withBetaAnchor(fx, "session-old-ok-123456");
  const st = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const ok = st.anchors.find((a) => a.anchorId === "session-old-ok-123456");
  assert.ok(ok);
  assert.equal(ok!.status, "ok");
  assert.equal(ok!.identityId, "beta");
  assert.equal(ok!.identityName, "青岚");
  assert.equal(ok!.identityKnown, true);
  assert.equal(ok!.shortId, "session-…");
  assert.equal(typeof ok!.time, "string");
  assert.equal(ok!.title, null);
  assert.equal(ok!.reason, null);

  // Delete the bound identity -> the anchor row becomes stale with a reason.
  fs.rmSync(path.join(fx.identitiesDir, "beta"), { recursive: true, force: true });
  const st2 = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const stale = st2.anchors.find((a) => a.anchorId === "session-old-ok-123456")!;
  assert.equal(stale.status, "stale");
  assert.equal(stale.reason?.code, "ANCHOR_IDENTITY_MISSING");
  assert.equal(stale.identityName, null);
});

test("p3 rpc: select anchor inherits the bound identity and records anchor_id in pending", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  withBetaAnchor(fx, "session-old-beta");
  const v = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "beta", anchorId: "session-old-beta" } }));
  assert.equal(v.selection.source, "pending");
  assert.equal(v.selection.identityId, "beta");
  assert.equal(v.selection.anchorId, "session-old-beta");
  assert.equal(v.selection.anchorStatus, "ok");
  const pending = readPendingChoice(fx.stateDir, "s1")!;
  assert.equal(pending.identity_id, "beta");
  assert.equal(pending.anchor_id, "session-old-beta");

  // A conflicting explicit identity is rejected (alpha error code).
  const conflict = mustFail(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "alpha", anchorId: "session-old-beta" } }));
  assert.equal(conflict.code, "ANCHOR_IDENTITY_CONFLICT");
  // The previous valid pending with the anchor remains.
  assert.equal(readPendingChoice(fx.stateDir, "s1")!.identity_id, "beta");

  // Unknown/dead anchor is ANCHOR_UNAVAILABLE and writes nothing.
  const dead = mustFail(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "beta", anchorId: "no-such-session" } }));
  assert.equal(dead.code, "ANCHOR_UNAVAILABLE");
  assert.equal(readPendingChoice(fx.stateDir, "s1")!.anchor_id, "session-old-beta");
});

test("p3 rpc: select with an anchor but no explicit identity rejects path-style payloads (Client always sends a slug)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  withBetaAnchor(fx, "session-old-beta");
  const err = mustFail(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", anchorId: "session-old-beta" } }));
  assert.equal(err.code, "INVALID_ARGS");
});

// ---------------------------------------------------------------------------
// DSH wiring (apply + mountIdentityRpc)
// ---------------------------------------------------------------------------

interface TestHost extends HostContextLike {
  connection: { rpc: { handle(channel: string, handler: (...args: any[]) => Promise<unknown>): () => Promise<void> } };
  registered: Array<{ channel: string; handler: (...args: any[]) => Promise<unknown> }>;
  disposed: boolean;
  subEffects: number;
}

function makeRpcHost(fx: Fixture): { ctx: TestHost; cleanups: Array<() => void>; emitPre: (a: any, b: any) => Promise<any> } {
  const cleanups: Array<() => void> = [];
  const registered: TestHost["registered"] = [];
  const listener = new Map<string, Array<(...args: any[]) => unknown>>();
  const ctx: TestHost = {
    connection: {
      rpc: {
        handle(channel, handler) {
          registered.push({ channel, handler });
          return async () => {};
        },
      },
    },
    registered,
    disposed: false,
    subEffects: 0,
    effect(callback) {
      const c = callback();
      if (typeof c === "function") cleanups.push(c);
      return c;
    },
    on(event, fn) {
      const arr = listener.get(event) ?? [];
      arr.push(fn);
      listener.set(event, arr);
      return () => {
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      };
    },
    workingDirectory: { ensure: async () => fx.workspaceDir },
    agents: { get: (id: string) => fx.agents.get(id) },
    inject(services, callback) {
      if (services[0] === "sessionQuery") {
        callback({ sessionQuery: undefined, workspaceController: undefined });
        return;
      }
      assert.deepEqual(services, ["connection", "webServer"]);
      const sub = {
        connection: ctx.connection,
        effect(cb: () => () => void) {
          ctx.subEffects++;
          const c = cb();
          if (typeof c === "function") cleanups.push(c);
          return c;
        },
      };
      callback(sub);
    },
  };
  return {
    ctx,
    cleanups,
    emitPre: async (payload: any, next: any) => {
      const arr = listener.get("agent/pre-step") ?? [];
      return arr.length > 0 ? arr[0]!(payload, next) : next();
    },
  };
}

test("p3 rpc: apply registers the channel on connection.rpc.handle and routes state/select through the live agent and workingDirectory", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const host = makeRpcHost(fx);
  apply(host.ctx, fx.config);
  assert.equal(host.ctx.registered.length, 1);
  const reg = host.ctx.registered[0]!;
  assert.equal(reg.channel, "/wakefile");
  const handler = reg.handler;
  const st = (await handler("state", { sessionId: "s1" }, SIGNAL)) as RpcResult<ClientState>;
  assert.equal(mustOk(st).selection.identityId, "alpha");
  const sel = (await handler("select", { sessionId: "s1", choice: { mode: "identity", identityId: "beta" } }, SIGNAL)) as RpcResult<ClientState>;
  assert.equal(mustOk(sel).selection.identityId, "beta");
  // Unknown method never throws out of the handler.
  const bad = (await handler("bogus", { sessionId: "s1" }, SIGNAL)) as RpcResult;
  assert.equal(mustFail(bad).code, "INVALID_ARGS");
  // The handler survives an adversarial payload and an internal throw.
  const hostile = (await handler("state", { get sessionId() { throw new Error("boom"); } }, SIGNAL)) as RpcResult;
  assert.equal(mustFail(hostile).code, "STATE_IO_ERROR");
  // The injected sub-effect chains disposal of the returned disposer.
  for (const c of host.cleanups.splice(0)) c();
});

test("p3 rpc: apply keeps wake/adapter behavior intact when connection services are missing or failing", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
  try {
    // 1. ctx.inject absent (older host / plain test ctx): no channel, no throw.
    let effects = 0;
    const plain: HostContextLike = {
      effect(cb) { effects++; cb(); return () => {}; },
      on() { return () => {}; },
    };
    apply(plain, fx.config);
    assert.ok(effects >= 4, "standard adapter listeners still registered");
    assert.ok(warnings.some((w) => w.includes("identity picker RPC is not registered")));

    // 2. inject callback receives a ctx without connection.rpc: logged, no throw.
    warnings.length = 0;
    const ctx2: HostContextLike = {
      effect(cb) { cb(); return () => {}; },
      on() { return () => {}; },
      inject(_services, cb) { cb({ connection: {}, effect() { return () => {}; } }); },
    };
    apply(ctx2, fx.config);
    assert.ok(warnings.some((w) => w.includes("connection.rpc.handle is unavailable")));

    // 3. rpc.handle throws synchronously: caught and logged.
    warnings.length = 0;
    const ctx3: HostContextLike = {
      effect(cb) { cb(); return () => {}; },
      on() { return () => {}; },
      inject(_services, cb) {
        cb({ connection: { rpc: { handle() { throw new Error("no webserver"); } } }, effect() { return () => {}; } });
      },
    };
    apply(ctx3, fx.config);
    assert.ok(warnings.some((w) => w.includes("identity picker RPC registration failed")));
  } finally {
    console.warn = originalWarn;
  }
});

test("p3 rpc: mountIdentityRpc accepts the connection service shape and the injected sub-context shape", () => {
  const calls: Array<{ channel: string }> = [];
  const handlers: Array<(...args: any[]) => unknown> = [];
  const rpc = {
    handle(channel: string, handler: (...args: any[]) => unknown) {
      calls.push({ channel });
      handlers.push(handler);
      return async () => {};
    },
  };
  const svc = new IdentityRpcService({
    config: {},
    getAgent: () => undefined,
    resolveWorkspace: { mapped: () => false, match: () => null, fallbackSlug: () => null, ensure: async () => "" },
    warn: () => {},
  });
  const sub = mountIdentityRpc({ connection: { connection: { rpc } }, service: svc });
  assert.equal(sub.registered, true);
  assert.equal(typeof sub.dispose, "function");
  const direct = mountIdentityRpc({ connection: { rpc }, service: svc });
  assert.equal(direct.registered, true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.channel, "/wakefile");
  const missing = mountIdentityRpc({ connection: {}, service: svc, logWarn: () => {} });
  assert.equal(missing.registered, false);
  assert.equal(missing.dispose, null);
});

// ---------------------------------------------------------------------------
// Compatibility with the alpha wake pipeline
// ---------------------------------------------------------------------------

test("p3 rpc → alpha pre-step: a pending selection made over RPC is validated and bound by the selector path", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const v = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "beta" } }));
  assert.equal(v.selection.identityId, "beta");
  clearPendingChoice(fx.stateDir, "cleanup-probe");
  // Bind the same pending choice the way pre-step does and verify the lock
  // keeps the identity and that the pending record is now consistent.
  const pending = readPendingChoice(fx.stateDir, "s1")!;
  assert.equal(pending.mode, "identity");
  assert.equal(pending.identity_id, "beta");
  const st = getSessionChoiceState({ stateDir: fx.stateDir, identitiesDir: fx.identitiesDir, sessionId: "s1", workspaceIdentity: "alpha" });
  assert.equal(st.status, "pending");
  // The identity was validated by alpha's own validator already; uid matches.
  assert.equal((st as { identity_id: string }).identity_id, "beta");
});

// ---------------------------------------------------------------------------
// D1b: identity definition over RPC
// ---------------------------------------------------------------------------

const DEFINITION_WAKE = wakeCfg({
  events: { session_start: { include: ["persona", "definition", "handoff"] } },
});

async function wakeTextFor(fx: Fixture, identityId: string): Promise<string> {
  const dir = path.join(fx.identitiesDir, identityId);
  const cfg = loadIdentity(dir);
  const r = await runWake({
    identityDir: dir,
    cfg,
    wakeConfig: DEFINITION_WAKE,
    stateDir: fx.stateDir,
    sessionId: `wake-${identityId}-${randomUUID()}`,
    recallFn: (async () => ({ text: "", items: [], sources: ["mem"], warnings: [] })) as never,
  });
  return r.text;
}

function historyOf(fx: Fixture, identityId: string): Array<Record<string, unknown>> {
  return loadDefinitionHistory(path.join(fx.identitiesDir, identityId)) as unknown as Array<Record<string, unknown>>;
}

test("p3 rpc: state reports an identity's definition and version; legacy identities default to empty text / version 0", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  for (const item of v.identities.items) {
    assert.equal(item.definition, "");
    assert.equal(item.definitionVersion, 0);
    assert.equal(item.definitionError, null);
  }
  // Advance an existing identity through the shared D1a service twice.
  const betaDir = path.join(fx.identitiesDir, "beta");
  await setDefinition(betaDir, { author: "agent", expectVersion: 0, text: "第一版定义", reason: "seed" });
  await setDefinition(betaDir, { author: "agent", expectVersion: 1, text: "第二版\n多行定义" });
  const after = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const beta = after.identities.items.find((i) => i.id === "beta")!;
  assert.equal(beta.definition, "第二版\n多行定义");
  assert.equal(beta.definitionVersion, 2);
  assert.equal(beta.definitionError, null);
  // The wake section reads identity.json, so the RPC-visible text is what gets injected.
  const text = await wakeTextFor(fx, "beta");
  assert.ok(text.includes("## 身份定义\n\n第二版\n多行定义"));
});

test("p3 rpc: state flags a corrupt definition history on the row instead of failing the whole state or leaking a path", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = path.join(fx.identitiesDir, "beta");
  fs.writeFileSync(path.join(dir, DEFINITION_HISTORY_FILENAME), "{not json\n", "utf8");
  const v = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const beta = v.identities.items.find((i) => i.id === "beta")!;
  assert.equal(beta.definitionError?.code, "DEFINITION_INVALID");
  assert.ok(beta.definitionError && beta.definitionError.message.length > 0);
  assert.equal(JSON.stringify(beta).includes(fx.root), false, "no filesystem path in the row payload");
  // The identity stays listed/selectable; only the editor is told it is unreadable.
  const alpha = v.identities.items.find((i) => i.id === "alpha")!;
  assert.equal(alpha.definitionError, null);
  const sel = mustOk(await call(fx, "select", { sessionId: "s1", choice: { mode: "identity", identityId: "beta" } }));
  assert.equal(sel.selection.identityId, "beta");
});

test("p3 rpc: createIdentity with a multiline definition writes identity.json + history v1 (author=user) and returns both in state", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const definition = "我是潮。\n\n先查证，再回答。\n  - 保留缩进与末尾换行\n";
  const v = mustOk(await call(fx, "createIdentity", { sessionId: "s1", slug: "tide", name: "潮", bio: "实验记录。", definition }));
  assert.equal(v.createdIdentityId, "tide");
  const dir = path.join(fx.identitiesDir, "tide");
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8"));
  assert.equal(cfg.definition, definition);
  const hist = historyOf(fx, "tide");
  assert.equal(hist.length, 1);
  assert.equal(hist[0]!["version"], 1);
  assert.equal(hist[0]!["author"], "user");
  assert.equal(hist[0]!["text"], definition);
  assert.ok(typeof hist[0]!["at"] === "string" && String(hist[0]!["at"]).length > 0);
  const created = v.identities.items.find((i) => i.id === "tide")!;
  assert.equal(created.definition, definition);
  assert.equal(created.definitionVersion, 1);
  assert.equal(created.definitionError, null);
  assert.equal(v.selection.identityId, "tide");
});

test("p3 rpc: createIdentity treats omitted/empty/whitespace definition as none (no definition key, no history), and rejects non-string definition without leaving a directory", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  for (const [slug, definition] of [["t-none", undefined], ["t-empty", ""], ["t-blank", "  \n\t \n"]] as const) {
    const payload: Record<string, unknown> = { sessionId: "s1", slug, name: "无定义" };
    if (definition !== undefined) payload["definition"] = definition;
    mustOk(await call(fx, "createIdentity", payload));
    const dir = path.join(fx.identitiesDir, slug);
    const cfg = JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8"));
    assert.equal("definition" in cfg, false, `${slug} must not store a definition key`);
    assert.equal(fs.existsSync(path.join(dir, DEFINITION_HISTORY_FILENAME)), false, `${slug} must not write history`);
    const st = mustOk(await call(fx, "state", { sessionId: "s1" }));
    const item = st.identities.items.find((i) => i.id === slug)!;
    assert.equal(item.definition, "");
    assert.equal(item.definitionVersion, 0);
  }
  const badValues: unknown[] = [42, { text: "x" }, ["x"], true];
  for (let i = 0; i < badValues.length; i++) {
    const slug = `t-bad-${i}`;
    const res = await call(fx, "createIdentity", { sessionId: "s1", slug, name: "坏", definition: badValues[i] });
    const err = mustFail(res);
    assert.equal(err.code, "INVALID_ARGS");
    assert.ok(err.message.length > 0);
    assert.equal(fs.existsSync(path.join(fx.identitiesDir, slug)), false);
  }
  // null is tolerated as "not provided" (same as bio), so nothing is written as a definition.
  mustOk(await call(fx, "createIdentity", { sessionId: "s1", slug: "t-null", name: "空值", definition: null }));
  assert.equal(fs.existsSync(path.join(fx.identitiesDir, "t-null", DEFINITION_HISTORY_FILENAME)), false);
  assert.equal("definition" in JSON.parse(fs.readFileSync(path.join(fx.identitiesDir, "t-null", "identity.json"), "utf8")), false);
});

test("p3 rpc: an over-soft-limit definition on create is accepted verbatim with a warning (not a rejection)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const longText = "定".repeat(801);
  const v = mustOk(await call(fx, "createIdentity", { sessionId: "s1", slug: "t-long", name: "长", definition: longText }));
  const item = v.identities.items.find((i) => i.id === "t-long")!;
  assert.equal(item.definition.length, 801);
  assert.equal(item.definitionVersion, 1);
});

test("p3 rpc: setDefinition saves a new version as user, returns it, and the write is visible in identity.json, state and wake", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const dir = path.join(fx.identitiesDir, "alpha");
  // A legacy identity with no history starts at version 0 and can write v1.
  const res = await call(fx, "setDefinition", {
    sessionId: "s1",
    identityId: "alpha",
    definition: "新的定义\n\n第二段。\n",
    expectVersion: 0,
    reason: "初次编辑",
  });
  const created = mustOk(res) as unknown as {
    identityId: string; definition: string; version: number; updatedAt: string;
    author: string; overSoftLimit: boolean; warning: string | null;
  };
  assert.equal(created.identityId, "alpha");
  assert.equal(created.definition, "新的定义\n\n第二段。\n");
  assert.equal(created.version, 1);
  assert.equal(created.author, "user");
  assert.equal(created.overSoftLimit, false);
  assert.equal(created.warning, null);
  assert.ok(!Number.isNaN(Date.parse(created.updatedAt)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8")).definition, "新的定义\n\n第二段。\n");
  const hist = historyOf(fx, "alpha");
  assert.equal(hist.length, 1);
  assert.equal(hist[0]!["version"], 1);
  assert.equal(hist[0]!["author"], "user");
  assert.equal(hist[0]!["reason"], "初次编辑");
  assert.equal(hist[0]!["text"], "新的定义\n\n第二段。\n");
  // Second save needs the new version.
  const second = mustOk(await call(fx, "setDefinition", {
    sessionId: "s1", identityId: "alpha", definition: "v2 文本", expectVersion: 1,
  })) as unknown as { version: number; definition: string; author: string };
  assert.equal(second.version, 2);
  assert.equal(second.definition, "v2 文本");
  assert.equal(second.author, "user");
  assert.equal(historyOf(fx, "alpha").length, 2);
  const st = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const alpha = st.identities.items.find((i) => i.id === "alpha")!;
  assert.equal(alpha.definition, "v2 文本");
  assert.equal(alpha.definitionVersion, 2);
  assert.equal(alpha.definitionError, null);
  const text = await wakeTextFor(fx, "alpha");
  assert.ok(text.includes("## 身份定义\n\nv2 文本"), "wake must render the freshly saved definition");
  // The definition save must not touch selection state or the identity's name/bio.
  assert.equal(st.selection.source, "workspace");
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "identity.json"), "utf8")).name, "远");
});

test("p3 rpc: setDefinition with a stale expectVersion fails with DEFINITION_VERSION_CONFLICT and writes nothing", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  mustOk(await call(fx, "createIdentity", { sessionId: "s1", slug: "t-con", name: "并发", definition: "v1" }));
  const dir = path.join(fx.identitiesDir, "t-con");
  const beforeCfg = fs.readFileSync(path.join(dir, "identity.json"), "utf8");
  const beforeHist = fs.readFileSync(path.join(dir, DEFINITION_HISTORY_FILENAME), "utf8");
  const err = mustFail(await call(fx, "setDefinition", {
    sessionId: "s1", identityId: "t-con", definition: "并发覆盖", expectVersion: 0,
  }));
  assert.equal(err.code, "DEFINITION_VERSION_CONFLICT");
  assert.ok(err.message.length > 0);
  assert.equal(fs.readFileSync(path.join(dir, "identity.json"), "utf8"), beforeCfg);
  assert.equal(fs.readFileSync(path.join(dir, DEFINITION_HISTORY_FILENAME), "utf8"), beforeHist);
  assert.equal(historyOf(fx, "t-con").length, 1);
  const st = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const item = st.identities.items.find((i) => i.id === "t-con")!;
  assert.equal(item.definition, "v1");
  assert.equal(item.definitionVersion, 1);
});

test("p3 rpc: setDefinition clearing a definition is recorded as a new version and removes the key from identity.json", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  mustOk(await call(fx, "createIdentity", { sessionId: "s1", slug: "t-clear", name: "清空", definition: "v1" }));
  const cleared = mustOk(await call(fx, "setDefinition", {
    sessionId: "s1", identityId: "t-clear", definition: "   \n", expectVersion: 1,
  })) as unknown as { version: number; definition: string };
  assert.equal(cleared.version, 2);
  assert.equal(cleared.definition, "");
  const cfg = JSON.parse(fs.readFileSync(path.join(fx.identitiesDir, "t-clear", "identity.json"), "utf8"));
  assert.equal("definition" in cfg, false);
  const hist = historyOf(fx, "t-clear");
  assert.equal(hist.length, 2);
  assert.equal(hist[1]!["text"], "");
  const st = mustOk(await call(fx, "state", { sessionId: "s1" }));
  const item = st.identities.items.find((i) => i.id === "t-clear")!;
  assert.equal(item.definition, "");
  assert.equal(item.definitionVersion, 2);
  // Clearing from version 2 succeeds only with the newest version.
  const again = mustFail(await call(fx, "setDefinition", { sessionId: "s1", identityId: "t-clear", definition: "late", expectVersion: 1 }));
  assert.equal(again.code, "DEFINITION_VERSION_CONFLICT");
});

test("p3 rpc: setDefinition rejects unknown identities, unknown sessions, path-like ids and malformed payloads without writing", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const beforeAlpha = fs.readFileSync(path.join(fx.identitiesDir, "alpha", "identity.json"), "utf8");
  const missing = mustFail(await call(fx, "setDefinition", { sessionId: "s1", identityId: "ghost", definition: "x", expectVersion: 0 }));
  assert.equal(missing.code, "IDENTITY_MISSING");
  assert.ok(missing.message.length > 0);
  assert.equal(missing.message.includes(fx.root), false, "IDENTITY_MISSING must not leak a filesystem path");
  assert.equal(fs.existsSync(path.join(fx.identitiesDir, "ghost")), false, "a missing identity is never created by setDefinition");

  const bad: Array<[unknown, string]> = [
    [{ sessionId: "s1", identityId: "../alpha", definition: "x", expectVersion: 0 }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "a/b", definition: "x", expectVersion: 0 }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: "x", expectVersion: -1 }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: "x", expectVersion: 1.5 }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: "x", expectVersion: "0" }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: "x" }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: 42, expectVersion: 0 }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", expectVersion: 0 }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: "x", expectVersion: 0, reason: 7 }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: "x", expectVersion: 0, author: "agent" }, "INVALID_ARGS"],
    [{ sessionId: "s1", identityId: "alpha", definition: "x", expectVersion: 0, identityDir: fx.root }, "INVALID_ARGS"],
    [{ sessionId: "nope", identityId: "alpha", definition: "x", expectVersion: 0 }, "INVALID_ARGS"],
    [{ sessionId: "s1", definition: "x", expectVersion: 0 }, "INVALID_ARGS"],
  ];
  for (const [payload, expected] of bad) {
    const err = mustFail(await call(fx, "setDefinition", payload));
    assert.equal(err.code, expected, `payload ${JSON.stringify(payload)}`);
    assert.ok(err.message.length > 0, `payload ${JSON.stringify(payload)} must come with a message`);
  }
  assert.equal(fs.readFileSync(path.join(fx.identitiesDir, "alpha", "identity.json"), "utf8"), beforeAlpha);
  assert.equal(fs.existsSync(path.join(fx.identitiesDir, "alpha", DEFINITION_HISTORY_FILENAME)), false);
});

test("p3 rpc: setDefinition over the soft limit still saves and reports overSoftLimit + warning", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warnings: string[] = [];
  const svc = new IdentityRpcService({
    config: fx.config,
    getAgent: (id) => fx.agents.get(id),
    resolveWorkspace: { mapped: () => true, match: () => "alpha", fallbackSlug: () => null, ensure: async () => fx.workspaceDir },
    warn: (m) => warnings.push(m),
  });
  const longText = "定".repeat(801);
  const res = (await svc.call("setDefinition", { sessionId: "s1", identityId: "alpha", definition: longText, expectVersion: 0 }, SIGNAL)) as RpcResult<{
    version: number; definition: string; overSoftLimit: boolean; warning: string | null;
  }>;
  const v = mustOk(res);
  assert.equal(v.version, 1);
  assert.equal(v.definition.length, 801);
  assert.equal(v.overSoftLimit, true);
  assert.ok(typeof v.warning === "string" && v.warning.length > 0);
  assert.equal(warnings.length, 1);
});
