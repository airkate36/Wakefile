import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { AgentIdentityError } from "../src/errors.js";
import { recallForWake } from "../src/provider/index.js";
import { applyProviderTrust } from "../src/provider/trust.js";
import { makeTempDir, rmTemp, sleep, writeDirFile } from "./helpers.js";

const FIXTURE = fileURLToPath(
  new URL("./fixtures/mcp-memory-fixture.js", import.meta.url)
);
const NODE = process.execPath;

function code(code: string) {
  return (err: unknown): boolean =>
    err instanceof AgentIdentityError && err.code === code;
}

function writeMcp(dir: string, provider: Record<string, unknown>): void {
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: { mcp: provider }
    })
  );
}

function baseProvider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const provider: Record<string, unknown> = {
    type: "mcp",
    command: NODE,
    args: [FIXTURE, "normal"],
    trusted: true,
    tools: { recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } } },
    ...overrides
  };
  applyProviderTrust(provider, provider.trusted === true);
  return provider;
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
    if (!isAlive(pid)) {
      return true;
    }
    await sleep(50);
  }
  return !isAlive(pid);
}

test("mcp: untrusted provider is rejected before spawn", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider({ trusted: false }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("PROVIDER_UNTRUSTED")
  );
});

test("mcp: missing trusted flag is rejected", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const provider = baseProvider();
  delete (provider as Record<string, unknown>).trusted;
  writeMcp(dir, provider);

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("PROVIDER_UNTRUSTED")
  );
});

test("mcp: isolation `none` → ISOLATION_UNSUPPORTED", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider({ isolation: "none" }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("ISOLATION_UNSUPPORTED")
  );
});

test("mcp: isolation `namespace-arg` → ISOLATION_UNSUPPORTED", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider({ isolation: "namespace-arg" }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("ISOLATION_UNSUPPORTED")
  );
});

test("mcp: missing command → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const provider = baseProvider();
  delete (provider as Record<string, unknown>).command;
  applyProviderTrust(provider, true);
  writeMcp(dir, provider);

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("mcp: missing tools.recall.tool → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const provider = baseProvider();
  delete (provider as Record<string, unknown>).tools;
  applyProviderTrust(provider, true);
  writeMcp(dir, provider);

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("mcp: host variable in env → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider({ env: { LEAKED: "${HOME}" } }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("mcp: successful recall with $query/$limit substitution", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider());

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "deadline" });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]?.text, "project deadline is Friday");
  assert.equal(out.text, "project deadline is Friday");
  assert.deepEqual(out.sources, ["mcp:memory_search"]);
  assert.equal(out.providerName, "mcp");
  assert.deepEqual(out.warnings, []);
});

test("mcp: echo_args maps query string, limit number and literal", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(
    dir,
    baseProvider({
      tools: {
        recall: {
          tool: "echo_args",
          args: { q: "$query", n: "$limit", lit: "fixed-value" }
        }
      }
    })
  );

  const out = await recallForWake({
    identityDir: dir,
    uid: "u1",
    query: "hello world",
    limit: 7
  });
  assert.equal(out.items.length, 1);
  assert.equal(
    out.items[0]?.text,
    JSON.stringify({ q: "hello world", n: 7, lit: "fixed-value" })
  );
  assert.deepEqual(out.sources, ["mcp:echo_args"]);
});

test("mcp: env whitelist lets through OS vars, drops secrets, expands ${IDENTITY_DIR}", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const probePath = `${dir}/probe.json`;
  writeMcp(
    dir,
    baseProvider({
      env: {
        FIXTURE_DATA: "${IDENTITY_DIR}",
        FIXTURE_PROBE_FILE: probePath
      }
    })
  );

  const previous = process.env.AGENT_IDENTITY_LEAK_TEST;
  process.env.AGENT_IDENTITY_LEAK_TEST = "top-secret";
  try {
    await recallForWake({ identityDir: dir, uid: "u1", query: "deadline" });
  } finally {
    if (previous === undefined) {
      delete process.env.AGENT_IDENTITY_LEAK_TEST;
    } else {
      process.env.AGENT_IDENTITY_LEAK_TEST = previous;
    }
  }

  const probe = JSON.parse(readFileSync(probePath, "utf8")) as {
    fixture_data: string | null;
    leaked: string | null;
    has_path: boolean;
  };
  assert.equal(probe.fixture_data, dir);
  assert.equal(probe.leaked, null);
  assert.equal(probe.has_path, true);
});

test("mcp: child env forces PYTHONUTF8/PYTHONIOENCODING for Python children", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const probePath = `${dir}/probe.json`;
  writeMcp(
    dir,
    baseProvider({ env: { FIXTURE_PROBE_FILE: probePath } })
  );

  await recallForWake({ identityDir: dir, uid: "u1", query: "deadline" });

  const probe = JSON.parse(readFileSync(probePath, "utf8")) as {
    python_utf8: string | null;
    python_io_encoding: string | null;
  };
  assert.equal(probe.python_utf8, "1");
  assert.equal(probe.python_io_encoding, "utf-8");
});

test("mcp: explicit config.env overrides the UTF-8 defaults", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const probePath = `${dir}/probe.json`;
  writeMcp(
    dir,
    baseProvider({
      env: {
        FIXTURE_PROBE_FILE: probePath,
        PYTHONUTF8: "0",
        PYTHONIOENCODING: "latin-1"
      }
    })
  );

  await recallForWake({ identityDir: dir, uid: "u1", query: "deadline" });

  const probe = JSON.parse(readFileSync(probePath, "utf8")) as {
    python_utf8: string | null;
    python_io_encoding: string | null;
  };
  assert.equal(probe.python_utf8, "0");
  assert.equal(probe.python_io_encoding, "latin-1");
});

test("mcp: hang → PROVIDER_TIMEOUT and child process is killed", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const pidPath = `${dir}/pid.txt`;
  writeMcp(
    dir,
    baseProvider({
      args: [FIXTURE, "hang"],
      env: { FIXTURE_PID_FILE: pidPath }
    })
  );

  await assert.rejects(
    () =>
      recallForWake({
        identityDir: dir,
        uid: "u1",
        query: "x",
        timeoutMs: 300
      }),
    code("PROVIDER_TIMEOUT")
  );

  // The fixture writes its PID synchronously on startup, so it must exist.
  assert.ok(existsSync(pidPath), "fixture should have written its PID");
  const pid = Number(readFileSync(pidPath, "utf8").trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  assert.equal(await waitForDeath(pid), true, "child should be killed after timeout");
});

test("mcp: non-JSON response → PROVIDER_ERROR", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider({ args: [FIXTURE, "bad-json"] }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("PROVIDER_ERROR")
  );
});

test("mcp: malformed response after handshake → PROVIDER_ERROR with no retry", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const countPath = `${dir}/init-count.txt`;
  writeMcp(
    dir,
    baseProvider({
      args: [FIXTURE, "bad-after-init"],
      env: { FIXTURE_COUNT_FILE: countPath }
    })
  );

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("PROVIDER_ERROR")
  );

  // Exactly one `initialize` was sent: a retry loop would produce more lines.
  assert.ok(existsSync(countPath), "fixture should have recorded initialize");
  assert.equal(readFileSync(countPath, "utf8").trim(), "init");
});

test("mcp: non-zero exit → PROVIDER_ERROR", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(dir, baseProvider({ args: [FIXTURE, "exit-nonzero"] }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("PROVIDER_ERROR")
  );
});

test("mcp: tool missing from tools/list → PROVIDER_ERROR", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeMcp(
    dir,
    baseProvider({
      tools: { recall: { tool: "does_not_exist", args: { query: "$query" } } }
    })
  );

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("PROVIDER_ERROR")
  );
});
