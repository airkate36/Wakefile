import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  apply,
  buildWakeForAgent,
  createWakeMessage,
  resolveAdapterIdentityDir,
  resolveIdentityDirForWorkspace,
} from "../src/dsh/index.js";
import type {
  AgentCreatedPayload,
  DshWakeMessage,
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
  emit: (event: string, payload: unknown) => Promise<void>;
} {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  return {
    effect(callback) {
      return callback();
    },
    on(event, listener) {
      handlers.set(event, listener);
      return () => handlers.delete(event);
    },
    async emit(event, payload) {
      const listener = handlers.get(event);
      if (listener) await listener(payload);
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
    apply(ctx, { identityDir, stateDir });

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

test("adapter skips non-startup session sources", async () => {
  const home = makeTempDir();
  try {
    const identityDir = writeIdentityFixture(path.join(home, "identities"), "nova");
    const stateDir = path.join(home, "state");
    const ctx = makeCtx();
    apply(ctx, { identityDir, stateDir });

    const injected: DshWakeMessage[] = [];
    const agent = {
      id: "session-resume",
      inject(message: DshWakeMessage): void {
        injected.push(message);
      },
    };
    for (const source of ["resume", "clear", "compact"]) {
      await ctx.emit("agent/created", { agent, source });
    }
    assert.equal(injected.length, 0);
    assert.equal(readSessionLock(stateDir, "session-resume"), null);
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
    apply(ctx, { identityDir: betaDir, stateDir });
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
