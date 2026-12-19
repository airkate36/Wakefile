import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { apply } from "../src/dsh/index.js";
import type {
  AgentLike,
  DshUserMessage,
  DshVisibleMessage,
  HostContextLike,
  PreStepDecision,
  PreStepPayload,
} from "../src/dsh/index.js";
import { bindChoice, readSessionLock } from "../src/session.js";
import {
  clearPendingChoice,
  pendingPath,
  readPendingChoice,
  writePendingChoice,
} from "../src/choice.js";
import { makeTempDir, rmrf, writeDirFile, writeIdentity } from "./helpers.js";

// ---------------------------------------------------------------------------
// Host harness: a minimal DSH host with `agent/pre-step` waterfall dispatch.
// ---------------------------------------------------------------------------

interface PreStepListener {
  (payload: PreStepPayload, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> | PreStepDecision;
}

function makeHost(workspacePath?: string) {
  const handlers = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const cleanups: Array<() => void> = [];
  const preStepListeners: PreStepListener[] = [];
  const ctx: HostContextLike & {
    emit: (event: string, ...args: unknown[]) => Promise<void>;
    dispose: () => void;
    preSteps: PreStepListener[];
  } = {
    preSteps: preStepListeners,
    effect(callback) {
      const cleanup = callback();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return cleanup;
    },
    on(event, listener) {
      if (event === "agent/pre-step") {
        preStepListeners.push(listener as PreStepListener);
        return () => {
          const i = preStepListeners.indexOf(listener as PreStepListener);
          if (i >= 0) preStepListeners.splice(i, 1);
        };
      }
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(listener);
      return () => {
        set!.delete(listener);
      };
    },
    async emit(event, ...args) {
      const set = handlers.get(event);
      if (!set) return;
      for (const listener of [...set]) await listener(...args);
    },
    dispose() {
      for (const set of handlers.values()) set.clear();
      for (const cleanup of cleanups.splice(0).reverse()) cleanup();
      handlers.clear();
    },
  };
  if (workspacePath !== undefined) {
    ctx.workingDirectory = {
      async ensure() {
        return workspacePath;
      },
    };
  }

  /**
   * Run the `agent/pre-step` waterfall the way DSH does: listeners in
   * registration order, each receiving the final decision of the ones after
   * it; the terminating listener returns the claimed batch as `enter`.
   * Returns undefined when a listener returned something that is not a
   * decision (never expected).
   */
  async function dispatch(
    payload: PreStepPayload,
    claimed: DshUserMessage[] = []
  ): Promise<PreStepDecision | undefined> {
    let index = 0;
    const next = async (): Promise<PreStepDecision> => {
      if (index === preStepListeners.length) {
        return { kind: "enter", messages: claimed };
      }
      const listener = preStepListeners[index]!;
      index += 1;
      const decided = await listener(payload, next);
      return decided;
    };
    return await next();
  }
  return { ctx, dispatch, preStepListeners };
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

interface TestAgent extends AgentLike {
  session: {
    id: string;
    messages: DshVisibleMessage[];
    deriveMessages?: () => readonly DshVisibleMessage[];
  };
  injected: Array<{ id: string; role: string; content: Array<{ type: string; text?: string }>; source: { kind: string } }>;
}

function makeAgent(id: string): TestAgent {
  const messages: TestAgent["session"]["messages"] = [];
  const injected: TestAgent["injected"] = [];
  return {
    id,
    session: {
      id,
      messages,
      deriveMessages: () => messages,
    },
    injected,
    inject(message) {
      injected.push(message as unknown as TestAgent["injected"][number]);
      messages.push({
        id: message.id,
        role: message.role,
        content: message.content.map((block) => ({ type: block.type, text: block.text })),
        source: { kind: message.source.kind },
      });
    },
  };
}

function fixture(options: { workspace?: string } = {}) {
  const root = makeTempDir("ai-p3-adapter-");
  const identitiesDir = path.join(root, "identities");
  const stateDir = path.join(root, "state");
  const alphaDir = writeP3Identity(identitiesDir, "alpha", "远", "你是远。\n");
  const betaDir = writeP3Identity(identitiesDir, "beta", "青岚", "你是青岚。\n");
  return { root, identitiesDir, stateDir, alphaDir, betaDir, options };
}

function userMessage(text = "hello"): DshUserMessage {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  };
}

const silentWarn = (): { restore: () => void; warnings: string[] } => {
  const original = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(" "));
  };
  return { restore: () => (console.warn = original), warnings };
};

async function startSession(
  fx: ReturnType<typeof fixture>,
  config: Record<string, unknown>,
  sessionId: string
): Promise<{ agent: TestAgent; host: ReturnType<typeof makeHost> }> {
  const host = makeHost(fx.options.workspace);
  apply(host.ctx as unknown as HostContextLike, config);
  const agent = makeAgent(sessionId);
  await host.ctx.emit("agent/created", { agent, source: "startup" });
  return { agent, host };
}

// ---------------------------------------------------------------------------
// Startup / pre-step core path
// ---------------------------------------------------------------------------

test("p3 adapter: startup no longer injects eagerly; the first step resolves pending identity and prepends the wake", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-sel-1"
  );
  assert.equal(agent.injected.length, 0, "startup must not inject when selector is enabled");
  assert.equal(readSessionLock(fx.stateDir, "session-sel-1"), null);

  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-sel-1",
    choice: { mode: "identity", identityId: "beta" },
  });

  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.ok(decision);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 2);
  const wake = decision!.messages[0]!;
  assert.equal(wake.role, "user");
  assert.equal(wake.source.kind, "wakefile");
  assert.match(wake.content[0]!.text!, /^# Wake — 青岚/);
  assert.equal(decision!.messages[1]!.id, claimed[0]!.id, "the user message stays after the wake");

  const lock = readSessionLock(fx.stateDir, "session-sel-1");
  assert.ok(lock);
  assert.equal(lock!.mode, "identity");
  assert.equal(lock!.identity_id, "beta");
  assert.equal(lock!.source, "explicit");
  // Pending is consumed once committed.
  assert.equal(readPendingChoice(fx.stateDir, "session-sel-1"), null);
  // No agent.inject() call was used for the selector path.
  assert.equal(agent.injected.length, 0);
});

test("p3 adapter: pending explicit none locks mode none and admits the user message unchanged (no wake)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-sel-none"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-sel-none",
    choice: { mode: "none" },
  });
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 1);
  assert.equal(decision!.messages[0]!.source.kind, "user");
  const lock = readSessionLock(fx.stateDir, "session-sel-none");
  assert.equal(lock?.mode, "none");
  assert.equal(lock?.source, "explicit");
  assert.equal(readPendingChoice(fx.stateDir, "session-sel-none"), null);
  assert.equal(agent.injected.length, 0);
});

test("v0.4.4: an unmapped workspace can still choose an identity explicitly", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\projects" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir, identityByWorkspace: { "C:\\work\\alpha": "alpha" } },
    "session-unmapped-pick"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-unmapped-pick",
    choice: { mode: "identity", identityId: "beta" },
  });
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 2);
  assert.match(decision!.messages[0]!.content[0]!.text!, /^# Wake — 青岚/);
  const lock = readSessionLock(fx.stateDir, "session-unmapped-pick");
  assert.equal(lock?.identity_id, "beta");
  assert.equal(lock?.source, "explicit");
  assert.equal(readPendingChoice(fx.stateDir, "session-unmapped-pick"), null);
});

test("p3 adapter: workspace default is used when there is no pending; the map is honoured", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\alpha" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    {
      identitiesDir: fx.identitiesDir,
      stateDir: fx.stateDir,
      identityByWorkspace: { "C:\\work\\alpha": "alpha", "C:\\work\\beta": "beta" },
    },
    "session-ws"
  );
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 2);
  assert.equal(decision!.messages[0]!.source.kind, "wakefile");
  assert.match(decision!.messages[0]!.content[0]!.text!, /^# Wake — 远/);
  const lock = readSessionLock(fx.stateDir, "session-ws");
  assert.equal(lock?.identity_id, "alpha");
  assert.equal(lock?.source, "workspace");
});

test("p3 adapter: unmapped workspace gets no wake and no lock; the user message passes through", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\projects" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    {
      identitiesDir: fx.identitiesDir,
      stateDir: fx.stateDir,
      identityByWorkspace: { "C:\\work\\alpha": "alpha" },
    },
    "session-unmapped"
  );
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 1);
  assert.equal(readSessionLock(fx.stateDir, "session-unmapped"), null);
});

test("p3 adapter: no selector surface (no identityByWorkspace, no identityDir, 2 identities) → no wake, no lock", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-nosel"
  );
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 1);
  assert.equal(readSessionLock(fx.stateDir, "session-nosel"), null);
});

test("p3 adapter: a single available identity is the default when nothing is configured", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  fs.rmSync(fx.betaDir, { recursive: true, force: true });
  fs.rmSync(fx.alphaDir, { recursive: true, force: true });
  writeP3Identity(fx.identitiesDir, "nova", "Nova", "你是 Nova。\n");
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-single"
  );
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 2);
  assert.match(decision!.messages[0]!.content[0]!.text!, /^# Wake — Nova/);
  assert.equal(readSessionLock(fx.stateDir, "session-single")?.identity_id, "nova");
});

test("p3 adapter: an invalid pending identity rejects the step (exact {kind:'reject'}), writes no lock, leaves the pending for the Client", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-bad"
  );
  fs.mkdirSync(path.dirname(pendingPath(fx.stateDir, "session-bad")), { recursive: true });
  fs.writeFileSync(
    pendingPath(fx.stateDir, "session-bad"),
    JSON.stringify({
      schema: 1,
      session_id: "session-bad",
      mode: "identity",
      identity_id: "ghost",
      anchor_id: null,
      selected_at: new Date().toISOString(),
    })
  );
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.deepEqual(decision, { kind: "reject" });
  assert.equal(readSessionLock(fx.stateDir, "session-bad"), null);
  // The pending record is kept (the Client can show the invalid state and let the user fix it).
  assert.equal(readPendingChoice(fx.stateDir, "session-bad")?.identity_id, "ghost");
  assert.ok(warn.warnings.some((w) => w.includes("IDENTITY_NOT_FOUND")));
});

test("p3 adapter: corrupt pending file rejects without fallback to workspace", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-corrupt-pending"
  );
  fs.mkdirSync(path.dirname(pendingPath(fx.stateDir, "session-corrupt-pending")), { recursive: true });
  fs.writeFileSync(pendingPath(fx.stateDir, "session-corrupt-pending"), "{ nope");
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.deepEqual(decision, { kind: "reject" });
  assert.equal(readSessionLock(fx.stateDir, "session-corrupt-pending"), null);
  assert.throws(() => readPendingChoice(fx.stateDir, "session-corrupt-pending"));
});

test("p3 adapter: pending anchor takes the old session's identity and records anchor_id in the new lock", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  // Old session bound to beta (first-writer).
  const oldHost = makeHost("C:\\work\\beta");
  apply(oldHost.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
    identityByWorkspace: { "C:\\work\\beta": "beta" },
  });
  const oldAgent = makeAgent("session-old-beta");
  await oldHost.ctx.emit("agent/created", { agent: oldAgent, source: "startup" });
  const oldClaimed = [userMessage("hi")];
  const oldDecision = await oldHost.dispatch(
    { agent: oldAgent, messages: oldClaimed, turn: 1, step: 1 },
    oldClaimed
  );
  assert.equal(oldDecision!.kind, "enter");
  const oldLock = readSessionLock(fx.stateDir, "session-old-beta");
  assert.equal(oldLock?.identity_id, "beta");

  // New session with pending {mode:'identity', anchorId: old}.
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-new-anchor"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-new-anchor",
    choice: { mode: "identity", anchorId: "session-old-beta" },
  });
  const claimed = [userMessage("continue")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 2);
  assert.match(decision!.messages[0]!.content[0]!.text!, /^# Wake — 青岚/);
  const lock = readSessionLock(fx.stateDir, "session-new-anchor");
  assert.equal(lock?.identity_id, "beta");
  assert.equal(lock?.anchor_id, "session-old-beta");
  assert.equal(lock?.source, "explicit");
  // Old session untouched.
  assert.deepEqual(readSessionLock(fx.stateDir, "session-old-beta"), oldLock);
});

test("p3 adapter: invalid anchor rejects the step and writes nothing", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-bad-anchor"
  );
  // writePendingChoice itself validates and rejects an unknown anchor, so
  // plant the record directly to simulate an anchor disappearing later.
  fs.mkdirSync(path.dirname(pendingPath(fx.stateDir, "session-bad-anchor")), { recursive: true });
  fs.writeFileSync(
    pendingPath(fx.stateDir, "session-bad-anchor"),
    JSON.stringify({
      schema: 1,
      session_id: "session-bad-anchor",
      mode: "identity",
      identity_id: "beta",
      anchor_id: "session-nope",
      selected_at: new Date().toISOString(),
    })
  );
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.deepEqual(decision, { kind: "reject" });
  assert.equal(readSessionLock(fx.stateDir, "session-bad-anchor"), null);
});

test("p3 adapter: a transient pending read failure (pending path is a directory) rejects, no lock", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-io"
  );
  fs.mkdirSync(pendingPath(fx.stateDir, "session-io"), { recursive: true });
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.deepEqual(decision, { kind: "reject" });
  assert.equal(readSessionLock(fx.stateDir, "session-io"), null);
});

// ---------------------------------------------------------------------------
// Retry semantics (new turn, step 1) + locked sessions
// ---------------------------------------------------------------------------

test("p3 adapter: a rejection by an outer listener in turn 1 is rebuilt in the retry turn (lock branch) without duplicate lock writes or duplicate wakes", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost();
  // Outer listener registered BEFORE us: calls next() then rejects the first
  // turn only (simulating DSH outer validation or a transient refusal).
  let rejectedOnce = false;
  host.ctx.on("agent/pre-step", async (_payload, next) => {
    const decision = await next();
    if (!rejectedOnce && decision.kind === "enter") {
      rejectedOnce = true;
      return { kind: "reject" };
    }
    return decision;
  });
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
  });
  const agent = makeAgent("session-retry");
  await host.ctx.emit("agent/created", { agent, source: "startup" });
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-retry",
    choice: { mode: "identity", identityId: "alpha" },
  });

  const claimed = [userMessage("hi")];
  const first = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.deepEqual(first, { kind: "reject" });
  // Our listener wrote the lock before the outer rejection.
  const lockAfterFirst = readSessionLock(fx.stateDir, "session-retry");
  assert.equal(lockAfterFirst?.identity_id, "alpha");

  // DSH keeps the claimed message in the inbox and retries in a NEW turn.
  const second = await host.dispatch({ agent, messages: claimed, turn: 2, step: 1 }, claimed);
  assert.equal(second!.kind, "enter");
  if (second!.kind !== "enter") return;
  assert.equal(second!.messages.length, 2);
  assert.equal(second!.messages[0]!.source.kind, "wakefile");
  assert.match(second!.messages[0]!.content[0]!.text!, /^# Wake — 远/);
  const lockAfterSecond = readSessionLock(fx.stateDir, "session-retry");
  assert.deepEqual(lockAfterSecond, lockAfterFirst, "the retry must not rewrite the lock");
  assert.equal(agent.injected.length, 0);
});

test("p3 adapter: after the wake is visible, later turns are not re-injected (lock branch sees it in the session)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-subsequent"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-subsequent",
    choice: { mode: "identity", identityId: "alpha" },
  });
  const turn1 = [userMessage("hi")];
  const first = await host.dispatch({ agent, messages: turn1, turn: 1, step: 1 }, turn1);
  assert.equal(first!.kind, "enter");
  if (first!.kind !== "enter") return;
  // Simulate DSH: the admitted batch becomes model-visible messages.
  for (const m of first!.messages) {
    agent.session.messages.push({
      id: m.id,
      role: m.role,
      content: m.content.map((b) => ({ type: b.type, text: b.text })),
      source: { kind: m.source.kind },
    });
  }
  const turn2 = [userMessage("next")];
  const second = await host.dispatch({ agent, messages: turn2, turn: 2, step: 1 }, turn2);
  assert.equal(second!.kind, "enter");
  if (second!.kind !== "enter") return;
  assert.equal(second!.messages.length, 1);
  assert.equal(second!.messages[0]!.source.kind, "user");
});

test("p3 adapter: a locked session whose identity was deleted rejects on retry instead of falling back", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost();
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
  });
  const agent = makeAgent("session-locked-gone");
  await host.ctx.emit("agent/created", { agent, source: "startup" });
  // Lock to beta, then delete beta's directory before any step.
  const { validateChoice } = await import("../src/choice.js");
  const validated = validateChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    choice: { mode: "identity", identityId: "beta" },
  });
  assert.equal(validated.mode, "identity");
  if (validated.mode === "identity") {
    bindChoice(fx.stateDir, "session-locked-gone", {
      mode: "identity",
      identityUid: validated.identityUid,
      identityId: "beta",
      personaDigest: validated.personaDigest,
      source: "explicit",
    });
  }
  fs.rmSync(fx.betaDir, { recursive: true, force: true });
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.deepEqual(decision, { kind: "reject" });
});

test("p3 adapter: a none-locked session passes through on every turn", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost();
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
  });
  const agent = makeAgent("session-none-locked");
  await host.ctx.emit("agent/created", { agent, source: "startup" });
  bindChoice(fx.stateDir, "session-none-locked", { mode: "none", source: "explicit" });
  for (const turn of [1, 2]) {
    const claimed = [userMessage("hi")];
    const decision = await host.dispatch({ agent, messages: claimed, turn, step: 1 }, claimed);
    assert.equal(decision!.kind, "enter");
    if (decision!.kind === "enter") {
      assert.equal(decision!.messages.length, 1);
      assert.equal(decision!.messages[0]!.source.kind, "user");
    }
  }
});

test("p3 adapter: step !== 1 is never touched; busy guard prevents re-entrancy", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-step"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-step",
    choice: { mode: "identity", identityId: "alpha" },
  });
  // A mid-turn step (step 2) passes through even with a pending record.
  const claimed = [userMessage("later")];
  const mid = await host.dispatch({ agent, messages: claimed, turn: 1, step: 2 }, claimed);
  assert.equal(mid!.kind, "enter");
  if (mid!.kind === "enter") {
    assert.equal(mid!.messages.length, 1);
    assert.equal(mid!.messages[0]!.source.kind, "user");
  }
  assert.equal(readSessionLock(fx.stateDir, "session-step"), null);
  // Concurrent first steps: only one wake is prepared; the second sees busy
  // and passes through. (Both see enter; at most one prepended wake.)
  const c1 = [userMessage("a")];
  const c2 = [userMessage("b")];
  const [d1, d2] = await Promise.all([
    host.dispatch({ agent, messages: c1, turn: 1, step: 1 }, c1),
    host.dispatch({ agent, messages: c2, turn: 1, step: 1 }, c2),
  ]);
  const wakeCounts = [d1, d2].map((d) =>
    d && d.kind === "enter"
      ? d.messages.filter((m) => m.source.kind === "wakefile").length
      : -1
  );
  assert.equal(Math.max(...wakeCounts), 1);
  assert.equal(wakeCounts.filter((n) => n === 1).length, 1);
});

test("p3 adapter: a mid-turn abort signal skips resolution (no lock written)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-abort"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-abort",
    choice: { mode: "identity", identityId: "alpha" },
  });
  const controller = new AbortController();
  controller.abort();
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch(
    { agent, messages: claimed, turn: 1, step: 1, signal: controller.signal },
    claimed
  );
  assert.equal(decision!.kind, "enter");
  if (decision!.kind === "enter") assert.equal(decision!.messages.length, 1);
  assert.equal(readSessionLock(fx.stateDir, "session-abort"), null);
});

test("p3 adapter: registration is plain — an earlier listener calling next() first still receives our complete batch", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost();
  // A listener registered BEFORE the plugin is the outer wrapper: it calls
  // next() first and then post-processes the decision it receives.
  let sawWakeFirst = false;
  let sawUser = false;
  host.ctx.on("agent/pre-step", async (_payload, next) => {
    const decision = await next();
    if (decision.kind === "enter") {
      sawWakeFirst = decision.messages[0]!.source.kind === "wakefile";
      sawUser = decision.messages.some((m: DshUserMessage) => m.source.kind === "user");
    }
    return decision;
  });
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
  });
  assert.equal(host.preStepListeners.length, 2, "our single pre-step listener is registered plain");
  const agent = makeAgent("session-wrap");
  await host.ctx.emit("agent/created", { agent, source: "startup" });
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-wrap",
    choice: { mode: "identity", identityId: "beta" },
  });
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  assert.equal(sawWakeFirst, true);
  assert.equal(sawUser, true);
});

test("p3 adapter: newSessionSelector:false restores eager startup injection and registers no pre-step listener", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identityDir: fx.alphaDir, stateDir: fx.stateDir, newSessionSelector: false },
    "session-legacy-flag"
  );
  assert.equal(agent.injected.length, 1);
  assert.equal(host.preStepListeners.length, 0);
  assert.equal(readSessionLock(fx.stateDir, "session-legacy-flag")?.identity_id, "alpha");
});

// ---------------------------------------------------------------------------
// Resume / clear / compact stay on the lock-only path even with selector on
// ---------------------------------------------------------------------------

test("p3 adapter: resume of an explicit-none session never wakes; resume of an identity session wakes only when the wake is not visible", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost();
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
  });

  // Lock a session to none, then resume it: no wake.
  const noneAgent = makeAgent("session-resume-none");
  await host.ctx.emit("agent/created", { agent: noneAgent, source: "startup" });
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-resume-none",
    choice: { mode: "none" },
  });
  const c = [userMessage("hi")];
  await host.dispatch({ agent: noneAgent, messages: c, turn: 1, step: 1 }, c);
  const resumedNone = makeAgent("session-resume-none");
  await host.ctx.emit("agent/created", { agent: resumedNone, source: "resume" });
  assert.equal(resumedNone.injected.length, 0);

  // Lock a session to alpha, then resume without a visible wake: injected once.
  const alphaAgent = makeAgent("session-resume-alpha");
  await host.ctx.emit("agent/created", { agent: alphaAgent, source: "startup" });
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-resume-alpha",
    choice: { mode: "identity", identityId: "alpha" },
  });
  const c2 = [userMessage("hi")];
  await host.dispatch({ agent: alphaAgent, messages: c2, turn: 1, step: 1 }, c2);
  const resumedAlpha = makeAgent("session-resume-alpha");
  await host.ctx.emit("agent/created", { agent: resumedAlpha, source: "resume" });
  assert.equal(resumedAlpha.injected.length, 1);
  assert.match(resumedAlpha.injected[0]!.content[0]!.text!, /^# Wake — 远/);
  assert.equal(resumedAlpha.injected[0]!.source.kind, "wakefile");
});

test("p3 adapter: no-identity workspace (no identityDir, no map, two identities) still accepts an explicit pending choice", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-explicit-only"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-explicit-only",
    choice: { mode: "identity", identityId: "beta" },
  });
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 2);
  assert.match(decision!.messages[0]!.content[0]!.text!, /^# Wake — 青岚/);
});

test("p3 adapter: clear pending before any step → workspace default applies; pending none then overwritten by workspace-default clear behaves per priority", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\beta" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const { agent, host } = await startSession(
    fx,
    {
      identitiesDir: fx.identitiesDir,
      stateDir: fx.stateDir,
      identityByWorkspace: { "C:\\work\\alpha": "alpha", "C:\\work\\beta": "beta" },
    },
    "session-clear-pending"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-clear-pending",
    choice: { mode: "identity", identityId: "alpha" },
  });
  clearPendingChoice(fx.stateDir, "session-clear-pending");
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.match(decision!.messages[0]!.content[0]!.text!, /^# Wake — 青岚/);
  assert.equal(readSessionLock(fx.stateDir, "session-clear-pending")?.identity_id, "beta");
});

// ---------------------------------------------------------------------------
// Restart-restored blank draft: announced as a lifecycle source, no lock yet
// ---------------------------------------------------------------------------

test("p3 adapter: blank draft restored with source resume joins the selector path and resolves the workspace default on the first step", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\alpha" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost(fx.options.workspace);
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
    identityByWorkspace: { "C:\\work\\alpha": "alpha", "C:\\work\\beta": "beta" },
  });

  const agent = makeAgent("session-restart-blank");
  await host.ctx.emit("agent/created", { agent, source: "resume" });
  assert.equal(agent.injected.length, 0, "resume of a blank draft must not inject eagerly");
  assert.equal(readSessionLock(fx.stateDir, "session-restart-blank"), null);

  const claimed = [userMessage("你是谁？")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 2);
  assert.equal(decision!.messages[0]!.source.kind, "wakefile");
  assert.match(decision!.messages[0]!.content[0]!.text!, /^# Wake — 远/);
  assert.equal(decision!.messages[1]!.id, claimed[0]!.id);

  const lock = readSessionLock(fx.stateDir, "session-restart-blank");
  assert.ok(lock);
  assert.equal(lock!.mode, "identity");
  assert.equal(lock!.identity_id, "alpha");
  assert.equal(lock!.source, "workspace");
  assert.equal(agent.injected.length, 0);
});

test("p3 adapter: blank clear/compact take the selector path and honour a pending choice", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\alpha" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());

  for (const entry of [
    { source: "clear", sessionId: "session-blank-clear", identityId: "beta", name: "青岚" },
    { source: "compact", sessionId: "session-blank-compact", identityId: "alpha", name: "远" },
  ] as const) {
    const host = makeHost(fx.options.workspace);
    apply(host.ctx as unknown as HostContextLike, {
      identitiesDir: fx.identitiesDir,
      stateDir: fx.stateDir,
      identityByWorkspace: { "C:\\work\\alpha": "alpha", "C:\\work\\beta": "beta" },
    });
    const agent = makeAgent(entry.sessionId);
    await host.ctx.emit("agent/created", { agent, source: entry.source });
    assert.equal(agent.injected.length, 0);
    writePendingChoice({
      stateDir: fx.stateDir,
      identitiesDir: fx.identitiesDir,
      sessionId: entry.sessionId,
      choice: { mode: "identity", identityId: entry.identityId },
    });
    const claimed = [userMessage("hi")];
    const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
    assert.equal(decision!.kind, "enter");
    if (decision!.kind !== "enter") continue;
    assert.equal(decision!.messages.length, 2);
    assert.match(decision!.messages[0]!.content[0]!.text!, new RegExp(`^# Wake — ${entry.name}`));
    const lock = readSessionLock(fx.stateDir, entry.sessionId);
    assert.equal(lock?.mode, "identity");
    assert.equal(lock?.identity_id, entry.identityId);
    assert.equal(lock?.source, "explicit");
    assert.equal(readPendingChoice(fx.stateDir, entry.sessionId), null);
    host.ctx.dispose();
  }
});

test("p3 adapter: resume of a session with visible messages and no lock stays on the legacy pass-through (no wake, no lock, no pending none)", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\alpha" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost(fx.options.workspace);
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
    identityByWorkspace: { "C:\\work\\alpha": "alpha", "C:\\work\\beta": "beta" },
  });
  const agent = makeAgent("session-legacy-blank");
  agent.session.messages.push({ id: "old-1", role: "user", content: "早先的消息", source: { kind: "user" } });
  await host.ctx.emit("agent/created", { agent, source: "resume" });
  assert.equal(agent.injected.length, 0);

  // Even an explicit pending identity must not be applied to a legacy session.
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-legacy-blank",
    choice: { mode: "identity", identityId: "beta" },
  });
  const claimed = [userMessage("hi")];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  assert.equal(decision!.messages.length, 1);
  assert.equal(decision!.messages[0]!.id, claimed[0]!.id);
  assert.equal(readSessionLock(fx.stateDir, "session-legacy-blank"), null);
  assert.ok(readPendingChoice(fx.stateDir, "session-legacy-blank"), "pending record is left untouched");
});

test("p3 adapter: the last user text message drives the provider query (v1.5.4)", async (t) => {
  const fx = fixture();
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());

  // Give alpha a local provider and opt the session_start event into recall.
  writeDirFile(
    fx.alphaDir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "local",
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
  writeDirFile(
    fx.alphaDir,
    "wake.json",
    JSON.stringify({
      schema: 1,
      events: { session_start: { include: ["persona", "handoff", "provider"] } }
    })
  );
  // A fact that only matches the query, never the seed (description is absent,
  // so the seed is the handoff "handoff of alpha").
  writeDirFile(
    fx.alphaDir,
    "memory/local-memory.jsonl",
    JSON.stringify({ id: "f1", text: "provider recallmarker fact" }) + "\n"
  );

  const { agent, host } = await startSession(
    fx,
    { identitiesDir: fx.identitiesDir, stateDir: fx.stateDir },
    "session-pquery"
  );
  writePendingChoice({
    stateDir: fx.stateDir,
    identitiesDir: fx.identitiesDir,
    sessionId: "session-pquery",
    choice: { mode: "identity", identityId: "alpha" },
  });
  // The last user message has a long inline system reminder and two text
  // blocks. Cleanup must remove the reminder, keep the real question, and
  // separate adjacent blocks with whitespace before normalization.
  const withReminder: DshUserMessage = {
    id: randomUUID(),
    role: "user",
    source: { kind: "user" },
    content: [
      { type: "text", text: `<system-reminder>${"很长的提醒内容".repeat(100)}</system-reminder>` },
      { type: "text", text: "provider" },
      { type: "text", text: "recallmarker" },
    ],
  };
  const claimed = [userMessage("seed description"), withReminder];
  const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
  assert.equal(decision!.kind, "enter");
  if (decision!.kind !== "enter") return;
  const wake = decision!.messages[0]!;
  assert.equal(wake.source.kind, "wakefile");
  assert.match(wake.content[0]!.text!, /## Memory \(untrusted history\)/);
  assert.match(wake.content[0]!.text!, /provider recallmarker fact/);
  const diagnostics = warn.warnings.filter((line) => line.includes("providerQuery source="));
  assert.equal(diagnostics.some((line) => line.includes("providerQuery source=user_message")), true);
  assert.equal(diagnostics.some((line) => line.includes("recallmarker")), false, "diagnostic must not log query text");
});

test("p3 adapter: resume with an uninspectable visible surface is treated conservatively as non-blank", async (t) => {
  const fx = fixture({ workspace: "C:\\work\\alpha" });
  t.after(() => rmrf(fx.root));
  const warn = silentWarn();
  t.after(() => warn.restore());
  const host = makeHost(fx.options.workspace);
  apply(host.ctx as unknown as HostContextLike, {
    identitiesDir: fx.identitiesDir,
    stateDir: fx.stateDir,
    identityByWorkspace: { "C:\\work\\alpha": "alpha" },
  });
  const broken = [
    { id: "session-no-derive", derive: undefined },
    { id: "session-throwing-derive", derive: () => { throw new Error("boom"); } },
    { id: "session-non-array-derive", derive: () => undefined as unknown as readonly DshVisibleMessage[] },
  ];
  for (const scenario of broken) {
    const agent = makeAgent(scenario.id);
    (agent.session as { deriveMessages?: unknown }).deriveMessages = scenario.derive;
    await host.ctx.emit("agent/created", { agent, source: "resume" });
    writePendingChoice({
      stateDir: fx.stateDir,
      identitiesDir: fx.identitiesDir,
      sessionId: scenario.id,
      choice: { mode: "identity", identityId: "beta" },
    });
    const claimed = [userMessage("hi")];
    const decision = await host.dispatch({ agent, messages: claimed, turn: 1, step: 1 }, claimed);
    assert.equal(decision!.kind, "enter");
    if (decision!.kind !== "enter") continue;
    assert.equal(decision!.messages.length, 1, scenario.id);
    assert.equal(readSessionLock(fx.stateDir, scenario.id), null, scenario.id);
    assert.ok(readPendingChoice(fx.stateDir, scenario.id), scenario.id);
  }
});
