import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  apply,
  buildWakeForAgent,
  createWakeMessage,
  inject as pluginInject,
  resolveAdapterIdentityDir,
  resolveIdentityDirForWorkspace,
} from "../src/dsh/index.js";
import type {
  AgentCreatedPayload,
  AgentLike,
  DshWakeMessage,
  DshVisibleMessage,
  HostContextLike,
} from "../src/dsh/index.js";
import { bindSession, readSessionLock } from "../src/session.js";
import {
  makeTempDir,
  rmrf,
  writeDirFile,
  writeIdentity,
} from "./helpers.js";

function makeCtx(): HostContextLike & {
  emit: (event: string, ...args: unknown[]) => Promise<void>;
  dispose: () => void;
} {
  const handlers = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const cleanups: Array<() => void> = [];
  return {
    effect(callback) {
      const cleanup = callback();
      if (typeof cleanup === "function") cleanups.push(cleanup);
      return cleanup;
    },
    on(event, listener) {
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
}

function makeVisibleWake(uid: string, text = "prior wake"): DshVisibleMessage {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text: `${text} <!-- agent-identity: ${uid} -->` }],
    source: { kind: "agent-identity" },
  };
}

function makeSessionAgent(
  id: string,
  injected: DshWakeMessage[],
  options: {
    sessionId?: string;
    messages?: DshVisibleMessage[];
    derive?: () => readonly DshVisibleMessage[];
  } = {}
): AgentLike & {
  session: {
    id: string;
    deriveMessages?: () => readonly DshVisibleMessage[];
    messages?: DshVisibleMessage[];
  };
} {
  const messages = options.messages ?? [];
  const session: {
    id: string;
    deriveMessages?: () => readonly DshVisibleMessage[];
    messages?: DshVisibleMessage[];
  } = {
    id: options.sessionId ?? id,
  };
  if (options.derive) session.deriveMessages = options.derive;
  else {
    session.deriveMessages = () => messages;
    session.messages = messages;
  }
  return {
    id,
    session,
    inject(message: DshWakeMessage): void {
      injected.push(message);
      // Simulate DSH: the injected wake becomes model-visible.
      messages.push({
        id: message.id,
        role: "user",
        content: message.content,
        source: { kind: message.source.kind },
      });
    },
  };
}

function writeIdentityFixture(
  root: string,
  slug: string,
  options: { uid?: string; name?: string; persona?: string } = {}
): string {
  const dir = path.join(root, slug);
  writeIdentity(dir, {
    id: slug,
    uid: options.uid ?? randomUUID(),
    name: options.name ?? slug,
  });
  writeDirFile(dir, "persona/00-base.md", options.persona ?? "你是测试身份。\n");
  writeDirFile(dir, "handoff.md", "上一轮已经完成。\n");
  return dir;
}

test("adapter startup injects a wake message and binds the session", async () => {
  const home = makeTempDir();
  try {
    const identitiesDir = path.join(home, "identities");
    const stateDir = path.join(home, "state");
    const identityDir = writeIdentityFixture(identitiesDir, "nova", {
      name: "Nova",
      persona: "你叫 Nova。\n",
    });
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });

    const injected: DshWakeMessage[] = [];
    const agent = {
      id: "session-1",
      inject(message: DshWakeMessage): void {
        injected.push(message);
      },
    };
    const payload: AgentCreatedPayload = { agent, source: "startup" };
    await ctx.emit("agent/created", payload);

    assert.equal(injected.length, 1);
    const message = injected[0]!;
    assert.equal(message.role, "user");
    assert.equal(message.source.kind, "agent-identity");
    assert.equal(message.source.form, "instructions");
    assert.equal(message.content.length, 1);
    assert.equal(message.content[0]!.type, "text");
    assert.match(message.content[0]!.text, /^# Wake — Nova/);
    assert.match(message.content[0]!.text, /Identity precedence/);
    assert.match(message.content[0]!.text, /## Persona/);
    assert.match(message.content[0]!.text, /你叫 Nova。/);
    assert.match(message.content[0]!.text, /## Handoff/);
    assert.ok(readSessionLock(stateDir, "session-1"));
    assert.equal(readSessionLock(stateDir, "session-1")!.identity_id, "nova");
  } finally {
    rmrf(home);
  }
});

test("adapter auto-selects the only identity when no identity is configured", () => {
  const home = makeTempDir();
  try {
    const identitiesDir = path.join(home, "identities");
    const identityDir = writeIdentityFixture(identitiesDir, "solo");
    const resolved = resolveAdapterIdentityDir(
      { identitiesDir },
      { ...process.env, AGENT_IDENTITY_HOME: home }
    );
    assert.equal(path.resolve(resolved), path.resolve(identityDir));
  } finally {
    rmrf(home);
  }
});

test("workspace mapping selects the identity for a workspace and skips others", () => {
  const home = makeTempDir();
  try {
    const identitiesDir = path.join(home, "identities");
    const alphaDir = writeIdentityFixture(identitiesDir, "alpha");
    writeIdentityFixture(identitiesDir, "beta");
    const workspaceRoot = path.join(home, "workspaces");
    const alphaWorkspace = path.join(workspaceRoot, "alpha");
    const otherWorkspace = path.join(workspaceRoot, "other");
    const env = { ...process.env, AGENT_IDENTITY_HOME: home };
    const config = {
      identitiesDir,
      identityByWorkspace: {
        [alphaWorkspace]: "alpha",
        [path.join(workspaceRoot, "beta")]: "beta",
      },
    };
    assert.equal(
      path.resolve(resolveIdentityDirForWorkspace(config, alphaWorkspace, env)!),
      path.resolve(alphaDir)
    );
    assert.equal(
      path.resolve(resolveIdentityDirForWorkspace(config, path.join(alphaWorkspace, "nested"), env)!),
      path.resolve(alphaDir)
    );
    assert.equal(resolveIdentityDirForWorkspace(config, otherWorkspace, env), null);
  } finally {
    rmrf(home);
  }
});

test("adapter uses workingDirectory.ensure when a workspace map is configured", async () => {
  const home = makeTempDir();
  try {
    const identitiesDir = path.join(home, "identities");
    writeIdentityFixture(identitiesDir, "alpha", {
      name: "远",
      persona: "你叫远。\n",
    });
    const workspaceRoot = path.join(home, "workspaces");
    const alphaWorkspace = path.join(workspaceRoot, "alpha");
    const otherWorkspace = path.join(workspaceRoot, "other");
    const workspaceById = new Map([
      ["session-alpha", alphaWorkspace],
      ["session-other", otherWorkspace],
    ]);
    const ctx = makeCtx();
    let ensureCalls = 0;
    ctx.workingDirectory = {
      async ensure(agent: unknown): Promise<string> {
        ensureCalls += 1;
        const id = (agent as { id: string }).id;
        const workspace = workspaceById.get(id);
        if (!workspace) throw new Error("no workspace");
        return workspace;
      },
    };
    apply(ctx, {
      identitiesDir,
      stateDir: path.join(home, "state"),
      identityByWorkspace: { [alphaWorkspace]: "alpha", [path.join(workspaceRoot, "beta")]: "beta" },
      newSessionSelector: false,
    });

    const injected: DshWakeMessage[] = [];
    const makeAgent = (id: string) => ({
      id,
      inject(message: DshWakeMessage): void {
        injected.push(message);
      },
    });
    await ctx.emit("agent/created", { agent: makeAgent("session-alpha"), source: "startup" });
    await ctx.emit("agent/created", { agent: makeAgent("session-other"), source: "startup" });

    assert.equal(ensureCalls, 2);
    assert.equal(injected.length, 1);
    assert.match(injected[0]!.content[0]!.text, /# Wake — 远/);
    assert.match(injected[0]!.content[0]!.text, /你叫远。/);
    assert.ok(!injected[0]!.content[0]!.text.includes("nova"));
    assert.equal(
      (await import("../src/session.js")).readSessionLock(path.join(home, "state"), "session-alpha")
        ?.identity_id,
      "alpha"
    );
  } finally {
    rmrf(home);
  }
});

test("adapter lifecycle sources inject once when no wake is visible", async () => {
  const home = makeTempDir();
  try {
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova", {
      uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11",
    });
    const stateDir = path.join(home, "state");
    for (const source of ["resume", "clear", "compact"]) {
      const ctx = makeCtx();
      apply(ctx, { identityDir, stateDir, newSessionSelector: false });
      const injected: DshWakeMessage[] = [];
      const agent = makeSessionAgent(`session-${source}`, injected);
      await ctx.emit("agent/created", { agent, source });
      assert.equal(injected.length, 1, `${source} should inject once`);
      assert.equal(injected[0]!.source.kind, "agent-identity");
      assert.match(
        injected[0]!.content[0]!.text,
        /<!-- agent-identity: 0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11 -->/
      );
      const lock = readSessionLock(stateDir, `session-${source}`);
      assert.ok(lock, `${source} should bind the session lock`);
      assert.equal(lock!.identity_id, "nova");
      ctx.dispose();
    }
  } finally {
    rmrf(home);
  }
});

test("resume with an existing same-uid visible wake does not inject or rewrite the lock", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova", { uid });
    const stateDir = path.join(home, "state");
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });

    const injected: DshWakeMessage[] = [];
    const messages: DshVisibleMessage[] = [makeVisibleWake(uid)];
    const agent = makeSessionAgent("session-resume-with-wake", injected, { messages });
    await ctx.emit("agent/created", { agent, source: "resume" });

    assert.equal(injected.length, 0);
    // No build → no lock write either.
    assert.equal(readSessionLock(stateDir, "session-resume-with-wake"), null);
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("resume with a visible wake for another identity is skipped with a warning", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";
    const otherUid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d12";
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova", { uid });
    const stateDir = path.join(home, "state");
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });

    const injected: DshWakeMessage[] = [];
    const agent = makeSessionAgent("session-resume-other", injected, {
      messages: [makeVisibleWake(otherUid)],
    });
    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      await ctx.emit("agent/created", { agent, source: "resume" });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(injected.length, 0);
    assert.equal(readSessionLock(stateDir, "session-resume-other"), null);
    assert.ok(warnings.some((line) => line.startsWith("[agent-identity]")));
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("resume skips when the session lock already belongs to another identity, and unknown sources are ignored", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d13";
    const identitiesDir = path.join(home, "identities");
    const identityDir = writeIdentityFixture(identitiesDir, "nova", { uid });
    const stateDir = path.join(home, "state");
    const { loadIdentity } = await import("../src/identity.js");
    const alphaDir = writeIdentityFixture(identitiesDir, "alpha", {
      uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d14",
    });
    bindSession(stateDir, "session-locked", loadIdentity(alphaDir).uid, "alpha", "digest-a");

    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });
    const injected: DshWakeMessage[] = [];
    const locked = makeSessionAgent("session-locked", injected);
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      await ctx.emit("agent/created", { agent: locked, source: "resume" });
      const unknown = makeSessionAgent("session-unknown", injected);
      await ctx.emit("agent/created", { agent: unknown, source: "restore" });
      await ctx.emit("agent/created", { agent: unknown, source: undefined });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(injected.length, 0);
    assert.equal(readSessionLock(stateDir, "session-locked")!.identity_id, "alpha");
    assert.equal(readSessionLock(stateDir, "session-unknown"), null);
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("non-startup sources skip when deriveMessages is missing or throws", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova", { uid });
    const stateDir = path.join(home, "state");
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });

    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      // Missing deriveMessages.
      const injectedMissing: DshWakeMessage[] = [];
      const missingAgent = {
        id: "session-no-derive",
        inject(message: DshWakeMessage): void {
          injectedMissing.push(message);
        },
      };
      await ctx.emit("agent/created", { agent: missingAgent, source: "resume" });
      assert.equal(injectedMissing.length, 0);
      assert.equal(readSessionLock(stateDir, "session-no-derive"), null);

      // The same agent on startup still injects (v0.1 behavior preserved).
      await ctx.emit("agent/created", { agent: missingAgent, source: "startup" });
      assert.equal(injectedMissing.length, 1);

      // Throwing deriveMessages.
      const injectedThrow: DshWakeMessage[] = [];
      const throwing = makeSessionAgent("session-derive-throws", injectedThrow, {
        derive: () => {
          throw new Error("boom");
        },
      });
      await ctx.emit("agent/created", { agent: throwing, source: "resume" });
      assert.equal(injectedThrow.length, 0);
      assert.equal(readSessionLock(stateDir, "session-derive-throws"), null);
    } finally {
      console.warn = originalWarn;
    }
    assert.ok(warnings.some((line) => line.includes("deriveMessages")));
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("resume honors the workspace map: unmatched skips, matched injects, existing wake is not duplicated", async () => {
  const home = makeTempDir();
  try {
    const alphaUid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d21";
    const identitiesDir = path.join(home, "identities");
    const alphaDir = writeIdentityFixture(identitiesDir, "alpha", {
      uid: alphaUid,
      name: "远",
      persona: "你叫远。\n",
    });
    writeIdentityFixture(identitiesDir, "beta", {
      uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d22",
      name: "青岚",
      persona: "你叫青岚。\n",
    });
    const workspaceRoot = path.join(home, "workspaces");
    const alphaWorkspace = path.join(workspaceRoot, "alpha");
    const otherWorkspace = path.join(workspaceRoot, "other");
    const stateDir = path.join(home, "state");
    const workspaces = new Map([
      ["resume-alpha", alphaWorkspace],
      ["resume-other", otherWorkspace],
      ["resume-alpha-has-wake", alphaWorkspace],
    ]);
    const ctx = makeCtx();
    ctx.workingDirectory = {
      async ensure(agent: unknown): Promise<string> {
        const id = (agent as { id: string }).id;
        const workspace = workspaces.get(id);
        if (!workspace) throw new Error("no workspace");
        return workspace;
      },
    };
    apply(ctx, {
      identitiesDir,
      stateDir,
      identityByWorkspace: { [alphaWorkspace]: "alpha", [path.join(workspaceRoot, "beta")]: "beta" },
      newSessionSelector: false,
    });

    const injected: DshWakeMessage[] = [];
    const alphaAgent = makeSessionAgent("resume-alpha", injected);
    const otherAgent = makeSessionAgent("resume-other", injected);
    const alphaWithWake = makeSessionAgent("resume-alpha-has-wake", injected, {
      messages: [makeVisibleWake(alphaUid)],
    });
    await ctx.emit("agent/created", { agent: otherAgent, source: "resume" });
    await ctx.emit("agent/created", { agent: alphaAgent, source: "resume" });
    await ctx.emit("agent/created", { agent: alphaWithWake, source: "resume" });

    assert.equal(injected.length, 1);
    assert.match(injected[0]!.content[0]!.text, /# Wake — 远/);
    assert.match(injected[0]!.content[0]!.text, /你叫远。/);
    assert.ok(!injected[0]!.content[0]!.text.includes("青岚"));
    assert.equal(readSessionLock(stateDir, "resume-other"), null);
    assert.equal(readSessionLock(stateDir, "resume-alpha")!.identity_id, "alpha");
    assert.equal(readSessionLock(stateDir, "resume-alpha-has-wake"), null);
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("real compaction path: successful compaction/end re-injects the same identity after the wake is compacted away", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d31";
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova", {
      uid,
      name: "Nova",
      persona: "你叫 Nova。\n",
    });
    const stateDir = path.join(home, "state");
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });

    const injected: DshWakeMessage[] = [];
    const agent = makeSessionAgent("session-compact", injected);
    await ctx.emit("agent/created", { agent, source: "startup" });
    assert.equal(injected.length, 1);
    const lockBefore = readSessionLock(stateDir, "session-compact");
    assert.ok(lockBefore);

    // Compaction replaces the visible history (wake is shadowed/gone).
    agent.session.messages!.splice(0, agent.session.messages!.length);
    await ctx.emit("session/event", agent.session, {
      type: "compaction/end",
      data: { compactionId: "c1", turn: null },
    });

    assert.equal(injected.length, 2);
    const second = injected[1]!;
    assert.equal(second.source.kind, "agent-identity");
    assert.match(second.content[0]!.text, new RegExp(`<!-- agent-identity: ${uid} -->`));
    assert.match(second.content[0]!.text, /你叫 Nova。/);
    const lockAfter = readSessionLock(stateDir, "session-compact");
    assert.equal(lockAfter!.identity_uid, lockBefore!.identity_uid);
    assert.equal(lockAfter!.bound_at, lockBefore!.bound_at);

    // A second compaction while the wake is still visible must not inject again.
    await ctx.emit("session/event", agent.session, {
      type: "compaction/end",
      data: { compactionId: "c2", turn: null },
    });
    assert.equal(injected.length, 2);
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("compaction/end ignores failures, non-end events, retained wakes, unregistered sessions, disposed agents and unmapped workspaces", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d41";
    const identitiesDir = path.join(home, "identities");
    const alphaDir = writeIdentityFixture(identitiesDir, "alpha", {
      uid,
      name: "远",
      persona: "你叫远。\n",
    });
    writeIdentityFixture(identitiesDir, "beta", {
      uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d42",
      name: "青岚",
    });
    const workspaceRoot = path.join(home, "workspaces");
    const alphaWorkspace = path.join(workspaceRoot, "alpha");
    const otherWorkspace = path.join(workspaceRoot, "other");
    const stateDir = path.join(home, "state");

    const ctx = makeCtx();
    let currentWorkspaceFor: (agent: unknown) => string = () => alphaWorkspace;
    ctx.workingDirectory = {
      async ensure(agent: unknown): Promise<string> {
        return currentWorkspaceFor(agent);
      },
    };
    apply(ctx, {
      identitiesDir,
      stateDir,
      identityByWorkspace: { [alphaWorkspace]: "alpha" },
      newSessionSelector: false,
    });

    // Registered startup agent.
    const injected: DshWakeMessage[] = [];
    const agent = makeSessionAgent("session-a", injected);
    await ctx.emit("agent/created", { agent, source: "startup" });
    assert.equal(injected.length, 1);

    // Failed compaction: error present.
    agent.session.messages!.splice(0);
    await ctx.emit("session/event", agent.session, {
      type: "compaction/end",
      data: { compactionId: "c1", turn: null, error: "boom" },
    });
    assert.equal(injected.length, 1);

    // Non-end events.
    await ctx.emit("session/event", agent.session, {
      type: "compaction/summary",
      data: { compactionId: "c1" },
    });
    await ctx.emit("session/event", agent.session, {
      type: "user/message",
      data: {},
    });
    assert.equal(injected.length, 1);

    // Wake still visible.
    agent.session.messages!.push(makeVisibleWake(uid));
    await ctx.emit("session/event", agent.session, {
      type: "compaction/end",
      data: { compactionId: "c2", turn: null, error: "" },
    });
    assert.equal(injected.length, 1);

    // Unregistered session.
    const stranger = makeSessionAgent("session-stranger", injected);
    await ctx.emit("session/event", stranger.session, {
      type: "compaction/end",
      data: { compactionId: "c3", turn: null },
    });
    assert.equal(injected.length, 1);

    // Unmapped workspace agent: startup skipped, compaction ignored.
    currentWorkspaceFor = () => otherWorkspace;
    const unmapped: DshWakeMessage[] = [];
    const unmappedAgent = makeSessionAgent("session-unmapped", unmapped);
    await ctx.emit("agent/created", { agent: unmappedAgent, source: "startup" });
    assert.equal(unmapped.length, 0);
    await ctx.emit("session/event", unmappedAgent.session, {
      type: "compaction/end",
      data: { compactionId: "c4", turn: null },
    });
    assert.equal(unmapped.length, 0);

    // Disposed agent: compaction ignored.
    agent.session.messages!.splice(0);
    await ctx.emit("agent/disposed", { agent });
    await ctx.emit("session/event", agent.session, {
      type: "compaction/end",
      data: { compactionId: "c5", turn: null },
    });
    assert.equal(injected.length, 1);

    // Session disposal also clears the live entry.
    currentWorkspaceFor = () => alphaWorkspace;
    const bySession: DshWakeMessage[] = [];
    const sessionAgent = makeSessionAgent("session-b", bySession);
    await ctx.emit("agent/created", { agent: sessionAgent, source: "startup" });
    assert.equal(bySession.length, 1);
    sessionAgent.session.messages!.splice(0);
    await ctx.emit("session/disposed", sessionAgent.session);
    await ctx.emit("session/event", sessionAgent.session, {
      type: "compaction/end",
      data: { compactionId: "c6", turn: null },
    });
    assert.equal(bySession.length, 1);
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("duplicate concurrent compaction/end events do not double-inject", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d51";
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova", {
      uid,
      name: "Nova",
      persona: "你叫 Nova。\n",
    });
    const stateDir = path.join(home, "state");
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });

    const injected: DshWakeMessage[] = [];
    const agent = makeSessionAgent("session-concurrent", injected);
    await ctx.emit("agent/created", { agent, source: "startup" });
    assert.equal(injected.length, 1);
    agent.session.messages!.splice(0);

    const event = {
      type: "compaction/end",
      data: { compactionId: "c1", turn: null },
    };
    // A surface that stays empty while the rebuild is in flight: without the
    // per-entry busy flag both handlers would observe "no wake" and inject.
    const first = ctx.emit("session/event", agent.session, event);
    const second = ctx.emit("session/event", agent.session, event);
    await Promise.all([first, second]);
    assert.equal(injected.length, 2);

    // Once the in-flight rebuild finishes, a later compaction can replenish again.
    agent.session.messages!.splice(0);
    await ctx.emit("session/event", agent.session, event);
    assert.equal(injected.length, 3);
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("compaction rebuild failures only warn and never throw", async () => {
  const home = makeTempDir();
  try {
    const uid = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d61";
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova", { uid });
    const stateDir = path.join(home, "state");
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir, newSessionSelector: false });

    const injected: DshWakeMessage[] = [];
    const agent = makeSessionAgent("session-fail", injected);
    await ctx.emit("agent/created", { agent, source: "startup" });
    assert.equal(injected.length, 1);
    agent.session.messages!.splice(0);

    const originalWarn = console.warn;
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      // inject throws
      const badInject = agent.inject;
      agent.inject = () => {
        throw new Error("inject failed");
      };
      await ctx.emit("session/event", agent.session, {
        type: "compaction/end",
        data: { compactionId: "c1", turn: null },
      });
      // deriveMessages throws
      agent.inject = badInject;
      agent.session.deriveMessages = () => {
        throw new Error("derive failed");
      };
      await ctx.emit("session/event", agent.session, {
        type: "compaction/end",
        data: { compactionId: "c2", turn: null },
      });
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(injected.length, 1);
    assert.ok(warnings.some((line) => line.includes("inject failed")));
    assert.ok(warnings.some((line) => line.includes("derive failed")));
    ctx.dispose();
  } finally {
    rmrf(home);
  }
});

test("adapter skips with a warning when no identity exists", async () => {
  const home = makeTempDir();
  try {
    const ctx = makeCtx();
    const stateDir = path.join(home, "state");
    apply(ctx, {
      identitiesDir: path.join(home, "identities"),
      stateDir,
      newSessionSelector: false,
    });
    const injected: DshWakeMessage[] = [];
    const agent = {
      id: "session-none",
      inject(message: DshWakeMessage): void {
        injected.push(message);
      },
    };
    await ctx.emit("agent/created", { agent, source: "startup" });
    assert.equal(injected.length, 0);
    assert.equal(readSessionLock(stateDir, "session-none"), null);
  } finally {
    rmrf(home);
  }
});

test("adapter catches a session identity lock conflict instead of failing creation", async () => {
  const home = makeTempDir();
  try {
    const identitiesDir = path.join(home, "identities");
    const stateDir = path.join(home, "state");
    writeIdentityFixture(identitiesDir, "alpha", { uid: randomUUID() });
    const betaDir = writeIdentityFixture(identitiesDir, "beta", { uid: randomUUID() });
    bindSession(stateDir, "session-shared", (await import("../src/identity.js")).loadIdentity(
      path.join(identitiesDir, "alpha")
    ).uid, "alpha", "digest-a");

    const ctx = makeCtx();
    apply(ctx, { identityDir: betaDir, stateDir, newSessionSelector: false });
    const injected: DshWakeMessage[] = [];
    const agent = {
      id: "session-shared",
      inject(message: DshWakeMessage): void {
        injected.push(message);
      },
    };
    await ctx.emit("agent/created", { agent, source: "startup" });
    assert.equal(injected.length, 0);
  } finally {
    rmrf(home);
  }
});

test("buildWakeForAgent and createWakeMessage produce a DSH-shaped message", async () => {
  const home = makeTempDir();
  try {
    const identitiesDir = path.join(home, "identities");
    const stateDir = path.join(home, "state");
    const identityDir = writeIdentityFixture(identitiesDir, "nova", {
      persona: "你叫 Nova。\n",
    });
    const result = await buildWakeForAgent(
      "session-build",
      { identityDir, stateDir },
      { ...process.env, AGENT_IDENTITY_HOME: home }
    );
    assert.equal(result.identity_id, "nova");
    const message = createWakeMessage(result);
    assert.equal(message.role, "user");
    assert.match(message.content[0]!.text, /你叫 Nova。/);
    assert.equal(typeof message.id, "string");
    assert.ok(message.id.length > 0);
  } finally {
    rmrf(home);
  }
});

test("host plugin declares the agents service consumed by the picker RPC", () => {
  // Regression: P3-beta read ctx.agents.get(sessionId) inside the RPC
  // service, but the plugin only injected workingDirectory. Cordis exposes
  // undeclared services as unavailable, so every state request reported
  // "Unknown session" even though the session existed.
  assert.ok(pluginInject.includes("agents"));
  assert.ok(pluginInject.includes("workingDirectory"));
});
