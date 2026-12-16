import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readFileSync } from "node:fs";
import { loadIdentity } from "../src/identity.js";
import { recallForWake, rememberWithProvider } from "../src/provider/index.js";
import type { ProviderWakeInput, ProviderWakeOutput } from "../src/provider/index.js";
import { applyProviderTrust } from "../src/provider/trust.js";
import type { WakeConfig } from "../src/types.js";
import { bindSession, resolveAnchorChain, sessionLockPath } from "../src/session.js";
import { runWake } from "../src/wake.js";
import {
  TEST_UID,
  makeTempDir,
  rmTemp,
  writeDirFile,
  writeIdentity,
} from "./helpers.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-memory-fixture.js", import.meta.url));

function trustedMcp(provider: Record<string, unknown>): Record<string, unknown> {
  applyProviderTrust(provider, true);
  return provider;
}

function setup(t: { after(fn: () => void): void }): { dir: string; stateDir: string } {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeIdentity(dir, { uid: TEST_UID, id: "test", name: "Test", description: "alpha" });
  writeDirFile(dir, "persona/00-base.md", "Persona body");
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: { local: { type: "local", data_dir: "memory", trusted: true } },
    })
  );
  const stateDir = path.join(dir, "state");
  return { dir, stateDir };
}

test("anchor chain includes self and ancestors, bounded and read-only", (t) => {
  const { stateDir } = setup(t);
  bindSession(stateDir, "s0", TEST_UID, "test", "digest");
  bindSession(stateDir, "s1", TEST_UID, "test", "digest", { anchorId: "s0" });
  bindSession(stateDir, "s2", TEST_UID, "test", "digest", { anchorId: "s1" });
  assert.deepEqual(resolveAnchorChain(stateDir, "s2"), ["s2", "s1", "s0"]);
  assert.deepEqual(resolveAnchorChain(stateDir, "s2", 2), ["s2", "s1"]);
  assert.deepEqual(resolveAnchorChain(stateDir, "missing"), ["missing"]);
});

test("local provider stores session provenance and filters recall by anchor scope", async (t) => {
  const { dir, stateDir } = setup(t);
  const { rememberWithProvider } = await import("../src/provider/index.js");
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: { local: { type: "local", data_dir: "memory", trusted: true } },
    })
  );
  await rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "alpha from s0", sessionId: "s0" });
  await rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "alpha general", sessionId: "other" });
  const all = await recallForWake({ identityDir: dir, uid: TEST_UID, query: "alpha" });
  assert.equal(all.items.length, 2);
  assert.equal(all.items[0]?.meta?.["session_id"], "s0");
  const scoped = await recallForWake({
    identityDir: dir,
    uid: TEST_UID,
    query: "alpha",
    anchorScope: ["s0"],
  });
  assert.deepEqual(scoped.items.map((i) => i.text), ["alpha from s0"]);
  void stateDir;
});

test("runWake puts anchor memories in a separate section, dedupes anchor-first, and degrades when unsupported", async (t) => {
  const { dir, stateDir } = setup(t);
  bindSession(stateDir, "s0", TEST_UID, "test", "digest");
  bindSession(stateDir, "s1", TEST_UID, "test", "digest", { anchorId: "s0" });
  const cfg = loadIdentity(dir);
  const wakeConfig: WakeConfig = {
    schema: 1,
    events: { session_start: { include: ["persona", "handoff", "provider"] } },
  };
  const common = {
    identityDir: dir,
    cfg,
    stateDir,
    sessionId: "s1",
    wakeConfig,
  };
  const calls: (string[] | undefined)[] = [];
  const recall = async (input: ProviderWakeInput): Promise<ProviderWakeOutput> => {
    calls.push(input.anchorScope);
    if (input.anchorScope !== undefined) {
      return {
        text: "alpha from anchor",
        items: [{ id: "a1", text: "alpha from anchor" }],
        sources: [],
        warnings: [],
      };
    }
    return {
      text: "alpha from anchor\nalpha general",
      items: [
        { id: "a1", text: "alpha from anchor" },
        { id: "g1", text: "alpha general" },
      ],
      sources: [],
      warnings: [],
    };
  };
  const result = await runWake({ ...common, recallFn: recall });
  assert.deepEqual(calls, [undefined, ["s1", "s0"]]);
  assert.ok(result.text.includes("## Anchor Memory (untrusted history)"));
  assert.equal(result.text.split("alpha from anchor").length - 1, 1);
  assert.ok(result.text.includes("alpha general"));
  assert.ok(result.sections.some((s) => s.kind === "anchor"));

  const unsupported = await runWake({
    ...common,
    recallFn: async (input) => input.anchorScope === undefined
      ? { text: "alpha general", items: [{ id: "g1", text: "alpha general" }], sources: [], warnings: [] }
      : { text: "", items: [], sources: [], warnings: [], anchorSupported: false },
  });
  assert.ok(!unsupported.text.includes("## Anchor Memory"));
  assert.ok(unsupported.warnings.some((w) => w.includes("不支持锚点过滤")));
  assert.ok(unsupported.text.includes("alpha general"));

  const off = await runWake({
    ...common,
    cfg: { ...cfg, anchor_memory: "off" },
    recallFn: async () => ({ text: "alpha general", items: [{ id: "g1", text: "alpha general" }], sources: [], warnings: [] }),
  });
  assert.ok(!off.text.includes("## Anchor Memory"));
  assert.ok(!off.warnings.some((w) => w.includes("锚点")));
});

test("mcp provider declares anchor_scope binding but lacks the tool parameter → ANCHOR_UNSUPPORTED degrade", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: {
        mcp: trustedMcp({
          type: "mcp",
          command: process.execPath,
          args: [FIXTURE, "normal"],
          trusted: true,
          tools: {
            recall: {
              tool: "memory_search",
              args: { query: "$query", limit: "$limit", anchor_scope: "$anchor_scope" },
            },
          },
        }),
      },
    })
  );
  const out = await recallForWake({
    identityDir: dir,
    uid: TEST_UID,
    query: "user",
    anchorScope: ["s1"],
  });
  assert.equal(out.anchorSupported, false);
  assert.deepEqual(out.items, []);
  assert.equal(out.text, "");
  assert.ok(out.warnings.some((w) => w.includes("不支持锚点过滤")));
});

test("corrupt ancestor lock drops only the anchor section with a warning and keeps the base wake", async (t) => {
  const { dir, stateDir } = setup(t);
  bindSession(stateDir, "s0", TEST_UID, "test", "digest");
  bindSession(stateDir, "s1", TEST_UID, "test", "digest", { anchorId: "s0" });
  const rel = path.relative(stateDir, sessionLockPath(stateDir, "s0"));
  writeDirFile(stateDir, rel, "{ not json");
  const cfg = loadIdentity(dir);
  const wakeConfig: WakeConfig = {
    schema: 1,
    events: { session_start: { include: ["persona", "provider"] } },
  };
  let calls = 0;
  const result = await runWake({
    identityDir: dir,
    cfg,
    stateDir,
    sessionId: "s1",
    wakeConfig,
    recallFn: async () => {
      calls += 1;
      return {
        text: "general memory",
        items: [{ id: "g1", text: "general memory" }],
        sources: [],
        warnings: [],
      };
    },
  });
  assert.equal(calls, 1);
  assert.ok(result.text.includes("Persona body"));
  assert.ok(result.text.includes("general memory"));
  assert.ok(!result.text.includes("## Anchor Memory"));
  assert.ok(result.warnings.some((w) => w.startsWith("ANCHOR_CHAIN_UNAVAILABLE:")));
});

test("mcp anchor-aware schema receives $anchor_scope and $meta, and unsupported $meta falls back with a warning", async (t) => {
  const { dir } = setup(t);
  const recordPath = path.join(dir, "remember.jsonl");
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: {
        mcp: trustedMcp({
          type: "mcp",
          command: process.execPath,
          args: [FIXTURE, "anchor-aware"],
          trusted: true,
          tools: {
            recall: {
              tool: "echo_args",
              args: { query: "$query", limit: "$limit", anchor_scope: "$anchor_scope" },
            },
            remember: {
              tool: "memory_remember",
              args: { text: "$text", meta: "$meta" },
            },
          },
          env: { FIXTURE_REMEMBER_FILE: recordPath },
        }),
      },
    })
  );
  const recalled = await recallForWake({
    identityDir: dir,
    uid: TEST_UID,
    query: "hello",
    anchorScope: ["s1", "s0"],
  });
  assert.notEqual(recalled.anchorSupported, false);
  const echoed = JSON.parse(recalled.text) as { anchor_scope?: string };
  assert.deepEqual(JSON.parse(String(echoed.anchor_scope)), ["s1", "s0"]);
  const remembered = await rememberWithProvider({
    identityDir: dir,
    uid: TEST_UID,
    text: "new fact",
    sessionId: "s1",
  });
  assert.equal(remembered.providerName, "mcp");
  const recorded = JSON.parse(readFileSync(recordPath, "utf8").trim()) as {
    arguments: Record<string, unknown>;
  };
  assert.deepEqual(JSON.parse(String(recorded.arguments.meta)), { session_id: "s1" });
});

test("mcp remember with $meta binding but no meta schema param retries without meta", async (t) => {
  const { dir } = setup(t);
  const recordPath = path.join(dir, "remember.jsonl");
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: {
        mcp: trustedMcp({
          type: "mcp",
          command: process.execPath,
          args: [FIXTURE, "normal"],
          trusted: true,
          tools: {
            recall: {
              tool: "memory_search",
              args: { query: "$query", limit: "$limit" },
            },
            remember: {
              tool: "memory_remember",
              args: { text: "$text", meta: "$meta" },
            },
          },
          env: { FIXTURE_REMEMBER_FILE: recordPath },
        }),
      },
    })
  );
  const remembered = await rememberWithProvider({
    identityDir: dir,
    uid: TEST_UID,
    text: "fallback fact",
    sessionId: "s1",
  });
  assert.equal(remembered.providerName, "mcp");
  const recorded = JSON.parse(readFileSync(recordPath, "utf8").trim()) as {
    arguments: Record<string, unknown>;
  };
  assert.equal(recorded.arguments.meta, undefined);
});
