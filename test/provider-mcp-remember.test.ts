import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AgentIdentityError } from "../src/errors.js";
import { recallForWake, rememberWithProvider } from "../src/provider/index.js";
import { buildProvider, loadProvidersFile } from "../src/provider/registry.js";
import { McpProvider } from "../src/provider/mcp.js";
import { applyProviderTrust } from "../src/provider/trust.js";
import { VERSION } from "../src/version.js";
import {
  TEST_UID,
  makeTempDir,
  rmTemp,
  sleep,
  writeDirFile
} from "./helpers.js";

const FIXTURE = fileURLToPath(
  new URL("./fixtures/mcp-memory-fixture.js", import.meta.url)
);
const NODE = process.execPath;

function code(expected: string) {
  return (err: unknown): boolean =>
    err instanceof AgentIdentityError && err.code === expected;
}

function writeMcp(dir: string, provider: Record<string, unknown>): void {
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { mcp: provider } })
  );
}

function baseProvider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const provider: Record<string, unknown> = {
    type: "mcp",
    command: NODE,
    args: [FIXTURE, "normal"],
    trusted: true,
    tools: {
      recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
      remember: { tool: "memory_remember", args: { text: "$text" } }
    },
    ...overrides
  };
  applyProviderTrust(provider, provider.trusted === true);
  return provider;
}

function readLines(file: string): string[] {
  return readFileSync(file, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForDeath(pid: number, maxMs = 2000): Promise<boolean> {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await sleep(50);
  }
  return !isAlive(pid);
}

test("mcp remember: tools/call memory_remember receives the mapped text, and clientInfo uses the package version", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  const initPath = `${dir}/init.jsonl`;
  writeMcp(
    dir,
    baseProvider({
      tools: {
        recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
        remember: {
          tool: "memory_remember",
          args: { text: "$text", tag: "note", dir: "${IDENTITY_DIR}" }
        }
      },
      env: { FIXTURE_REMEMBER_FILE: recordPath, FIXTURE_INIT_FILE: initPath }
    })
  );

  const provider = buildProvider(dir, "mcp", loadProvidersFile(dir)!);
  const info = await provider.info();
  assert.deepEqual(info.capabilities, ["recall", "remember"]);

  const out = await rememberWithProvider({
    identityDir: dir,
    uid: TEST_UID,
    text: 'remember "this" exactly'
  });
  assert.deepEqual(out, { providerName: "mcp" });

  assert.ok(existsSync(recordPath), "fixture should have recorded the remember call");
  const calls = readLines(recordPath).map(
    (l) => JSON.parse(l) as { name: string; arguments: Record<string, unknown> }
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.name, "memory_remember");
  assert.deepEqual(calls[0]!.arguments, {
    text: 'remember "this" exactly',
    tag: "note",
    dir
  });
  // Recall placeholders must never leak into a remember call.
  assert.equal("query" in calls[0]!.arguments, false);
  assert.equal("limit" in calls[0]!.arguments, false);

  const init = JSON.parse(readLines(initPath)[0]!) as { name: string; version: string };
  assert.equal(init.name, "wakefile");
  assert.equal(init.version, VERSION);
  assert.equal(VERSION, "1.5.6");
});

test("mcp remember: recall still works when a remember binding is configured (and vice versa)", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  writeMcp(dir, baseProvider({ env: { FIXTURE_REMEMBER_FILE: recordPath } }));

  const recalled = await recallForWake({ identityDir: dir, uid: "u1", query: "deadline" });
  assert.equal(recalled.providerName, "mcp");
  assert.equal(recalled.text, "project deadline is Friday");
  assert.equal(existsSync(recordPath), false, "recall must not call memory_remember");

  await rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "stored via mcp" });
  const calls = readLines(recordPath).map(
    (l) => JSON.parse(l) as { name: string; arguments: Record<string, unknown> }
  );
  assert.deepEqual(calls, [{ name: "memory_remember", arguments: { text: "stored via mcp" } }]);
});

test("mcp remember: tools/list without the remember tool → PROVIDER_ERROR", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  writeMcp(
    dir,
    baseProvider({
      args: [FIXTURE, "missing-remember-tool"],
      env: { FIXTURE_REMEMBER_FILE: recordPath }
    })
  );

  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "PROVIDER_ERROR" &&
      /does not expose tool "memory_remember"/.test(err.message)
  );
  assert.equal(existsSync(recordPath), false);
});

test("mcp remember: tool result isError:true → PROVIDER_ERROR", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider({ args: [FIXTURE, "remember-iserror"] }));

  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "PROVIDER_ERROR" &&
      /reported an error/.test(err.message)
  );
});

test("mcp remember: timeout → PROVIDER_TIMEOUT and the child is killed", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const pidPath = `${dir}/pid.txt`;
  writeMcp(
    dir,
    baseProvider({
      args: [FIXTURE, "hang"],
      timeout_ms: 300,
      env: { FIXTURE_PID_FILE: pidPath }
    })
  );

  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    code("PROVIDER_TIMEOUT")
  );
  assert.ok(existsSync(pidPath), "fixture should have written its PID");
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(await waitForDeath(pid), true, "child should be killed after timeout");
});

test("mcp remember: untrusted provider → PROVIDER_UNTRUSTED and nothing is spawned", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const pidPath = `${dir}/pid.txt`;
  const recordPath = `${dir}/remember.jsonl`;
  writeMcp(
    dir,
    baseProvider({
      trusted: false,
      env: { FIXTURE_PID_FILE: pidPath, FIXTURE_REMEMBER_FILE: recordPath }
    })
  );

  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    code("PROVIDER_UNTRUSTED")
  );
  await sleep(100);
  assert.equal(existsSync(pidPath), false);
  assert.equal(existsSync(recordPath), false);
});

test("mcp remember: no remember binding → clear PROVIDER_ERROR; capabilities stay recall-only", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(
    dir,
    baseProvider({
      tools: { recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } } }
    })
  );
  const provider = new McpProvider(dir, "mcp", loadProvidersFile(dir)!.providers.mcp!);
  assert.deepEqual((await provider.info()).capabilities, ["recall"]);

  const controller = new AbortController();
  await assert.rejects(
    () =>
      provider.remember!(
        { identity_uid: TEST_UID, scope: "private" },
        { text: "hello" },
        { idempotencyKey: "k", signal: controller.signal }
      ),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "PROVIDER_ERROR" &&
      /no "tools\.remember" binding/.test(err.message)
  );
  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    code("PROVIDER_ERROR")
  );

  // Existing recall-only configuration keeps working unchanged.
  const recalled = await recallForWake({ identityDir: dir, uid: "u1", query: "deadline" });
  assert.equal(recalled.items[0]?.text, "project deadline is Friday");
  assert.deepEqual(recalled.sources, ["mcp:memory_search"]);
});

test("mcp remember: invalid remember bindings are rejected with SCHEMA_INVALID", async (t) => {
  const cases: Array<[string, Record<string, unknown>]> = [
    ["empty tool", { tool: "", args: { text: "$text" } }],
    ["whitespace tool", { tool: "   " }],
    ["missing tool", { args: { text: "$text" } }],
    ["recall placeholder in remember args", { tool: "memory_remember", args: { text: "$query" } }],
    ["limit placeholder in remember args", { tool: "memory_remember", args: { n: "$limit" } }],
    ["host env placeholder in remember args", { tool: "memory_remember", args: { text: "${HOME}" } }],
    ["unknown $-variable in remember args", { tool: "memory_remember", args: { text: "$text", tag: "$foo" } }]
  ];
  for (const [label, binding] of cases) {
    const dir = makeTempDir();
    try {
      writeMcp(
        dir,
        baseProvider({
          tools: {
            recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
            remember: binding as { tool: string; args?: Record<string, string> }
          }
        })
      );
      await assert.rejects(
        () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
        code("SCHEMA_INVALID"),
        label
      );
    } finally {
      rmTemp(dir);
    }
  }
});

test("mcp remember: $keywords/$importance bind to comma string and number", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  writeMcp(
    dir,
    baseProvider({
      tools: {
        recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
        remember: {
          tool: "memory_remember",
          args: { text: "$text", keywords: "$keywords", importance: "$importance" }
        }
      },
      env: { FIXTURE_REMEMBER_FILE: recordPath }
    })
  );

  await rememberWithProvider({
    identityDir: dir,
    uid: TEST_UID,
    text: "pinned fact",
    keywords: ["alpha", "beta"],
    importance: 0.9
  });

  const calls = readLines(recordPath).map(
    (l) => JSON.parse(l) as { name: string; arguments: Record<string, unknown> }
  );
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.arguments, {
    text: "pinned fact",
    keywords: "alpha,beta",
    importance: 0.9
  });
});

test("mcp remember: keywords/importance provided but not bound → MEMORY_FIELD_UNSUPPORTED", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  // Default binding only maps $text.
  writeMcp(dir, baseProvider({ env: { FIXTURE_REMEMBER_FILE: recordPath } }));

  await assert.rejects(
    () =>
      rememberWithProvider({
        identityDir: dir,
        uid: TEST_UID,
        text: "hello",
        keywords: ["alpha"]
      }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "MEMORY_FIELD_UNSUPPORTED" &&
      /\$keywords/.test(err.message)
  );
  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello", importance: 0.8 }),
    code("MEMORY_FIELD_UNSUPPORTED")
  );
  assert.equal(existsSync(recordPath), false);
});

test("mcp remember: keywords/importance omitted are not sent when the binding exists", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  writeMcp(
    dir,
    baseProvider({
      tools: {
        recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
        remember: {
          tool: "memory_remember",
          args: { text: "$text", keywords: "$keywords", importance: "$importance" }
        }
      },
      env: { FIXTURE_REMEMBER_FILE: recordPath }
    })
  );

  await rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "plain fact" });

  const calls = readLines(recordPath).map(
    (l) => JSON.parse(l) as { name: string; arguments: Record<string, unknown> }
  );
  assert.deepEqual(calls[0]!.arguments, { text: "plain fact" });
  assert.equal("keywords" in calls[0]!.arguments, false);
  assert.equal("importance" in calls[0]!.arguments, false);
});

test("mcp remember: bound metadata not declared by the server schema is rejected before tools/call", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  writeMcp(
    dir,
    baseProvider({
      args: [FIXTURE, "remember-text-only"],
      tools: {
        recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
        remember: {
          tool: "memory_remember",
          args: { text: "$text", keywords: "$keywords", importance: "$importance" }
        }
      },
      env: { FIXTURE_REMEMBER_FILE: recordPath }
    })
  );
  await assert.rejects(
    () =>
      rememberWithProvider({
        identityDir: dir,
        uid: TEST_UID,
        text: "hello",
        keywords: ["alpha"]
      }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "MEMORY_FIELD_UNSUPPORTED" &&
      /does not declare "keywords"/.test(err.message)
  );
  await assert.rejects(
    () =>
      rememberWithProvider({
        identityDir: dir,
        uid: TEST_UID,
        text: "hello",
        importance: 0.8
      }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "MEMORY_FIELD_UNSUPPORTED" &&
      /does not declare "importance"/.test(err.message)
  );
  assert.equal(existsSync(recordPath), false, "unsupported metadata must make zero write calls");
});

test("mcp remember: each bound metadata field is checked independently against the server schema", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const recordPath = `${dir}/remember.jsonl`;
  writeMcp(
    dir,
    baseProvider({
      args: [FIXTURE, "remember-keywords-only"],
      tools: {
        recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
        remember: {
          tool: "memory_remember",
          args: { text: "$text", keywords: "$keywords", importance: "$importance" }
        }
      },
      env: { FIXTURE_REMEMBER_FILE: recordPath }
    })
  );
  await assert.rejects(
    () =>
      rememberWithProvider({
        identityDir: dir,
        uid: TEST_UID,
        text: "must not partially store",
        keywords: ["alpha"],
        importance: 0.8
      }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "MEMORY_FIELD_UNSUPPORTED" &&
      /does not declare "importance"/.test(err.message)
  );
  assert.equal(existsSync(recordPath), false, "importance rejection happens before keywords are sent");

  await rememberWithProvider({
    identityDir: dir,
    uid: TEST_UID,
    text: "declared field is allowed",
    keywords: ["alpha", "beta"]
  });
  const calls = readLines(recordPath).map(
    (l) => JSON.parse(l) as { name: string; arguments: Record<string, unknown> }
  );
  assert.deepEqual(calls, [
    { name: "memory_remember", arguments: { text: "declared field is allowed", keywords: "alpha,beta" } }
  ]);
});
