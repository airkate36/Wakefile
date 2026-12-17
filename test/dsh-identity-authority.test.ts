import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { apply } from "../src/dsh/index.js";
import type { HostContextLike } from "../src/dsh/index.js";
import { bindChoice } from "../src/session.js";
import { makeTempDir, rmrf, writeIdentity } from "./helpers.js";

interface CapturedSection {
  name: string;
  order: number;
  text: (context: unknown) => string;
}

function makeAuthorityHost() {
  let section: CapturedSection | undefined;
  const ctx = {
    effect(callback: () => (() => void) | void) {
      return callback();
    },
    on() {
      return () => {};
    },
    workingDirectory: { ensure: async () => "" },
    agents: { get: () => undefined },
    inject(services: string[], callback: (sub: unknown) => unknown) {
      if (services.includes("systemPrompt")) {
        callback({
          systemPrompt: {
            section(def: CapturedSection) {
              section = def;
              return () => {};
            },
          },
          effect(callback2: () => (() => void) | void) {
            return callback2();
          },
        });
      }
    },
  } as unknown as HostContextLike;
  return { ctx, section: () => section };
}

test("system prompt gets a last-word identity directive from the session lock only", () => {
  const root = makeTempDir("wakefile-authority-");
  try {
    const identitiesDir = path.join(root, "identities");
    const stateDir = path.join(root, "state");
    writeIdentity(path.join(identitiesDir, "alpha"), {
      id: "alpha",
      uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11",
      name: "远",
    });
    writeIdentity(path.join(identitiesDir, "beta"), {
      id: "beta",
      uid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d12",
      name: "青岚",
    });

    const host = makeAuthorityHost();
    apply(host.ctx, { identitiesDir, stateDir });
    const section = host.section();
    assert.ok(section, "systemPrompt.section must be called");
    assert.equal(section.name, "wakefile:identity-authority");
    assert.equal(section.order, 10300);

    // No agent / no lock / malformed inputs contribute nothing to the prompt.
    assert.equal(section.text({}), "");
    assert.equal(section.text({ agent: { session: { id: "unlocked" } } }), "");
    assert.equal(section.text(null as never), "");

    // A locked session names only the locked identity, not the workspace default
    // or any earlier memories (which are not read by this section at all).
    bindChoice(stateDir, "s-beta", {
      mode: "identity",
      personaDigest: "test-digest",
      identityId: "beta",
      identityUid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d12",
    });
    const beta = section.text({ agent: { id: "s-beta", session: { id: "s-beta" } } });
    assert.match(beta, /青岚/);
    assert.match(beta, /最高优先/);
    assert.match(beta, /不得用其他名字自称/);
    assert.ok(!beta.includes("远"), "must not mention the workspace default identity");

    bindChoice(stateDir, "s-alpha", {
      mode: "identity",
      personaDigest: "test-digest",
      identityId: "alpha",
      identityUid: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11",
    });
    const alpha = section.text({ agent: { id: "s-alpha", session: { id: "s-alpha" } } });
    assert.match(alpha, /远/);
    assert.ok(!alpha.includes("青岚"));

    // Explicitly "不启用" and a lock to a missing identity add no directive.
    bindChoice(stateDir, "s-none", { mode: "none" });
    assert.equal(section.text({ agent: { id: "s-none", session: { id: "s-none" } } }), "");
    bindChoice(stateDir, "s-ghost", {
      mode: "identity",
      personaDigest: "test-digest",
      identityId: "ghost",
      identityUid: "uid-ghost",
    });
    assert.equal(section.text({ agent: { id: "s-ghost", session: { id: "s-ghost" } } }), "");
  } finally {
    rmrf(root);
  }
});
