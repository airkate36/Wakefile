import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LocalProvider } from "../src/provider/local.js";
import {
  recallForWake,
  rememberWithProvider
} from "../src/provider/index.js";
import { AgentIdentityError } from "../src/errors.js";
import { applyProviderTrust } from "../src/provider/trust.js";
import { VERSION } from "../src/version.js";
import { bindSession, readSessionLock } from "../src/session.js";
import {
  TEST_UID,
  makeTempDir,
  rmTemp,
  writeDirFile,
  writeIdentity
} from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const FIXTURE = fileURLToPath(
  new URL("./fixtures/mcp-memory-fixture.js", import.meta.url)
);
const ROOT_PACKAGE = JSON.parse(
  readFileSync(new URL("../../package.json", import.meta.url), "utf8")
) as { version: string };

function code(expected: string) {
  return (err: unknown): boolean =>
    err instanceof AgentIdentityError && err.code === expected;
}

function opts(key: string, signal?: AbortSignal) {
  const controller = new AbortController();
  return {
    idempotencyKey: key,
    signal: signal ?? controller.signal
  };
}

const ns = { identity_uid: TEST_UID, scope: "private" as const };

function writeLocalProviders(dir: string): void {
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "local",
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
}

// ---------------------------------------------------------------------------
// LocalProvider.remember
// ---------------------------------------------------------------------------

test("local: remember creates the data dir, appends JSONL, and recall reads it back", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeLocalProviders(dir);
  const provider = new LocalProvider(dir, "memory");
  const info = await provider.info();
  assert.ok(info.capabilities.includes("remember"));
  assert.ok(info.capabilities.includes("recall"));

  const result = await provider.remember(
    ns,
    { text: "Remember the rollout checklist" },
    opts("key-1")
  );
  assert.ok(result && typeof result.id === "string" && result.id.length > 0);

  const file = path.join(dir, "memory", "local-memory.jsonl");
  assert.ok(existsSync(file), "remember should create memory/local-memory.jsonl");
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const record = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(record.id, result.id);
  assert.equal(record.text, "Remember the rollout checklist");
  assert.equal(record.source, "local");
  assert.equal(record.idempotency_key, "key-1");
  assert.ok(typeof record.created_at === "string" && !Number.isNaN(Date.parse(record.created_at)));
  assert.deepEqual(record.meta, {});

  const recalled = await recallForWake({
    identityDir: dir,
    uid: TEST_UID,
    query: "rollout"
  });
  assert.equal(recalled.items.length, 1);
  assert.equal(recalled.items[0]?.id, result.id);
  assert.equal(recalled.items[0]?.text, "Remember the rollout checklist");
  assert.deepEqual(recalled.sources, ["local"]);
});

test("local: remember keeps item source/created_at/meta and a second call appends", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const provider = new LocalProvider(dir, "memory");

  await provider.remember(
    ns,
    {
      text: "first fact",
      source: "manual",
      created_at: "2026-01-02T03:04:05.000Z",
      meta: { tag: "ops", nested: { n: 1 } }
    },
    opts("key-a")
  );
  await provider.remember(ns, { text: "second fact" }, opts("key-b"));

  const lines = readFileSync(
    path.join(dir, "memory", "local-memory.jsonl"),
    "utf8"
  )
    .trim()
    .split("\n");
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(first.source, "manual");
  assert.equal(first.created_at, "2026-01-02T03:04:05.000Z");
  assert.deepEqual(first.meta, { tag: "ops", nested: { n: 1 } });
  const second = JSON.parse(lines[1]!) as Record<string, unknown>;
  assert.equal(second.text, "second fact");
  assert.equal(second.source, "local");
});

test("local: remember is idempotent for the same idempotencyKey (returns the same id, no duplicate line)", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const provider = new LocalProvider(dir, "memory");

  const first = await provider.remember(ns, { text: "stable fact" }, opts("same-key"));
  const second = await provider.remember(ns, { text: "stable fact" }, opts("same-key"));
  const third = await provider.remember(ns, { text: "another fact" }, opts("other-key"));

  assert.ok(first && typeof first.id === "string");
  assert.deepEqual(second, { id: first.id });
  assert.ok(third && typeof third.id === "string" && third.id !== first.id);
  const lines = readFileSync(
    path.join(dir, "memory", "local-memory.jsonl"),
    "utf8"
  )
    .trim()
    .split("\n");
  assert.equal(lines.length, 2);

  // Idempotency survives a fresh provider instance (it is file-based).
  const again = new LocalProvider(dir, "memory");
  const fourth = await again.remember(ns, { text: "stable fact" }, opts("same-key"));
  assert.deepEqual(fourth, { id: first.id });
});

test("local: remember appends cleanly when the existing file has no trailing newline", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeLocalProviders(dir);
  writeDirFile(
    dir,
    "memory/local-memory.jsonl",
    JSON.stringify({ id: "legacy-1", text: "old note without newline" })
  );
  const provider = new LocalProvider(dir, "memory");
  await provider.remember(ns, { text: "fresh note" }, opts("k-newline"));

  const raw = readFileSync(path.join(dir, "memory", "local-memory.jsonl"), "utf8");
  assert.ok(raw.endsWith("\n"));
  const lines = raw.trim().split("\n");
  assert.equal(lines.length, 2);
  const legacy = JSON.parse(lines[0]!) as Record<string, unknown>;
  assert.equal(legacy.id, "legacy-1");
  const fresh = JSON.parse(lines[1]!) as Record<string, unknown>;
  assert.equal(fresh.text, "fresh note");

  const recalled = await recallForWake({ identityDir: dir, uid: TEST_UID, query: "fresh" });
  assert.equal(recalled.items.length, 1);
  assert.equal(recalled.items[0]?.text, "fresh note");
});

test("local: remember rejects empty/whitespace text with INVALID_ARGS", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const provider = new LocalProvider(dir, "memory");
  await assert.rejects(() => provider.remember(ns, { text: "" }, opts("k1")), code("INVALID_ARGS"));
  await assert.rejects(
    () => provider.remember(ns, { text: "   \t\n" }, opts("k2")),
    code("INVALID_ARGS")
  );
  assert.ok(!existsSync(path.join(dir, "memory", "local-memory.jsonl")));
});

test("local: remember rejects an already-aborted signal with PROVIDER_TIMEOUT", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const provider = new LocalProvider(dir, "memory");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => provider.remember(ns, { text: "never written" }, opts("k-abort", controller.signal)),
    code("PROVIDER_TIMEOUT")
  );
  assert.ok(!existsSync(path.join(dir, "memory")));
});

test("local: remember write failure is reported as PROVIDER_ERROR, never silent", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  // Make `memory` a regular file so mkdirSync(dir/memory) fails.
  writeFileSync(path.join(dir, "memory"), "not a directory", "utf8");
  const provider = new LocalProvider(dir, "memory");
  await assert.rejects(
    () => provider.remember(ns, { text: "cannot be stored" }, opts("k-fail")),
    code("PROVIDER_ERROR")
  );
});

// ---------------------------------------------------------------------------
// rememberWithProvider facade
// ---------------------------------------------------------------------------

test("facade: missing providers.json → clear PROVIDER_ERROR", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "PROVIDER_ERROR" &&
      err.message.includes("未配置 provider")
  );
});

test("facade: empty text → INVALID_ARGS", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeLocalProviders(dir);
  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "  " }),
    code("INVALID_ARGS")
  );
});

test("facade: multiple providers without default → PROVIDER_DEFAULT_MISSING", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: {
        local: { type: "local", data_dir: "memory" },
        mcp: applyProviderTrust(
          { type: "mcp", command: process.execPath, args: [FIXTURE, "normal"], trusted: true },
          true
        )
      }
    })
  );
  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    code("PROVIDER_DEFAULT_MISSING")
  );
});

test("facade: only the selected default provider is written — no dual write to a second MCP provider", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const pidPath = path.join(dir, "mcp-spawned.pid");
  const rememberPath = path.join(dir, "mcp-remember.jsonl");
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "local",
      providers: {
        local: { type: "local", data_dir: "memory", trusted: true },
        mcp: applyProviderTrust({
          type: "mcp",
          command: process.execPath,
          args: [FIXTURE, "normal"],
          trusted: true,
          env: {
            FIXTURE_PID_FILE: pidPath,
            FIXTURE_REMEMBER_FILE: rememberPath
          }
        }, true)
      }
    })
  );

  const out = await rememberWithProvider({
    identityDir: dir,
    uid: TEST_UID,
    text: "single active provider fact"
  });
  assert.equal(out.providerName, "local");
  assert.ok(typeof out.id === "string" && out.id.length > 0);

  const localLines = readFileSync(
    path.join(dir, "memory", "local-memory.jsonl"),
    "utf8"
  )
    .trim()
    .split("\n");
  assert.equal(localLines.length, 1);
  assert.equal((JSON.parse(localLines[0]!) as Record<string, unknown>).text, "single active provider fact");

  assert.equal(existsSync(pidPath), false, "the non-default MCP provider must not be spawned");
  assert.equal(existsSync(rememberPath), false, "the non-default MCP provider must not receive the write");

  const recalled = await recallForWake({
    identityDir: dir,
    uid: TEST_UID,
    query: "single active"
  });
  assert.equal(recalled.providerName, "local");
  assert.equal(recalled.items.length, 1);
});

test("facade: selected default mcp without remember binding → clear PROVIDER_ERROR", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  const pidPath = path.join(dir, "spawned.pid");
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "mcp",
      providers: {
        local: { type: "local", data_dir: "memory", trusted: true },
        mcp: applyProviderTrust({
          type: "mcp",
          command: process.execPath,
          args: [FIXTURE, "normal"],
          trusted: true,
          env: { FIXTURE_PID_FILE: pidPath },
          tools: { recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } } }
        }, true)
      }
    })
  );

  await assert.rejects(
    () => rememberWithProvider({ identityDir: dir, uid: TEST_UID, text: "hello" }),
    (err: unknown) =>
      err instanceof AgentIdentityError &&
      err.code === "PROVIDER_ERROR" &&
      /does not support remember/.test(err.message)
  );
  // The facade checks capabilities before calling the provider: nothing spawns and local is not touched.
  assert.equal(existsSync(pidPath), false);
  assert.equal(existsSync(path.join(dir, "memory", "local-memory.jsonl")), false);
});

// ---------------------------------------------------------------------------
// CLI `wakefile remember` and `--version`
// ---------------------------------------------------------------------------

function runCliProcess(
  args: string[],
  home: string
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AGENT_IDENTITY_HOME: home },
    encoding: "utf8",
    timeout: 30000
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

test("cli: init → remember → wake shows the memory; a new session id recalls it; locks are respected", async (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const identitiesDir = path.join(home, "identities");
  const stateDir = path.join(home, "state");
  const common = ["--identities-dir", identitiesDir, "--state-dir", stateDir];
  const identityDir = path.join(identitiesDir, "nova");

  const init = runCliProcess(["init", "nova"], home);
  assert.equal(init.status, 0, init.stderr);
  assert.ok(existsSync(path.join(identityDir, "identity.json")));

  // Give the identity a seed description matched by local substring recall,
  // and enable provider recall in wake.json.
  const identityFile = path.join(identityDir, "identity.json");
  const cfg = JSON.parse(readFileSync(identityFile, "utf8")) as Record<string, unknown>;
  cfg.description = "deploy checklist";
  cfg.wake = "wake.json";
  writeFileSync(identityFile, JSON.stringify(cfg, null, 2) + "\n", "utf8");
  writeDirFile(
    identityDir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "local",
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
  writeDirFile(
    identityDir,
    "wake.json",
    JSON.stringify({
      schema: 1,
      events: { session_start: { include: ["persona", "handoff", "provider"] } }
    })
  );

  const memoryFile = path.join(identityDir, "memory", "local-memory.jsonl");
  assert.equal(existsSync(memoryFile), false);

  const remember = runCliProcess(
    ["remember", "nova", "deploy checklist item alpha", ...common],
    home
  );
  assert.equal(remember.status, 0, remember.stderr);
  assert.match(remember.stdout, /Remembered via provider local, id: [0-9a-f-]{36}/);
  assert.ok(existsSync(memoryFile));
  assert.equal(readFileSync(memoryFile, "utf8").trim().split("\n").length, 1);

  // Real wake binds session s1 to nova and must include the just-written fact.
  const wakeS1 = runCliProcess(["wake", "nova", "--session", "s1", ...common], home);
  assert.equal(wakeS1.status, 0, wakeS1.stderr);
  assert.match(wakeS1.stdout, /## Persona/);
  assert.match(wakeS1.stdout, /## Memory \(untrusted history\)/);
  assert.match(wakeS1.stdout, /deploy checklist item alpha/);
  assert.equal(readSessionLock(stateDir, "s1")?.identity_uid, cfg.uid);

  // A brand-new session id still recalls the stored fact.
  const wakeS2 = runCliProcess(
    ["wake", "nova", "--dry-run", "--session", "s2", ...common],
    home
  );
  assert.equal(wakeS2.status, 0, wakeS2.stderr);
  assert.match(wakeS2.stdout, /## Memory \(untrusted history\)/);
  assert.match(wakeS2.stdout, /deploy checklist item alpha/);
  assert.match(wakeS2.stdout, /## Persona/);

  // Same identity + session lock: remember is allowed and appends.
  const rememberSame = runCliProcess(
    ["remember", "nova", "deploy checklist item beta", "--session", "s1", ...common],
    home
  );
  assert.equal(rememberSame.status, 0, rememberSame.stderr);
  assert.equal(readFileSync(memoryFile, "utf8").trim().split("\n").length, 2);

  // A lock bound to another uid must reject the write before anything is persisted.
  bindSession(stateDir, "foreign-session", "0195d0e0-1111-7a40-9f42-3e9b0a3c8d11", "other", "abc123");
  const rememberLocked = runCliProcess(
    ["remember", "nova", "deploy checklist item gamma", "--session", "foreign-session", ...common],
    home
  );
  assert.notEqual(rememberLocked.status, 0);
  assert.match(rememberLocked.stderr, /SESSION_IDENTITY_LOCKED/);
  assert.equal(readFileSync(memoryFile, "utf8").trim().split("\n").length, 2);
});

test("cli: remember also resolves an explicit identity directory path", async (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const dir = path.join(home, "identities", "nova");
  writeIdentity(dir, { uid: TEST_UID, id: "nova", name: "Nova" });
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
  const res = runCliProcess(["remember", dir, "path addressed fact"], home);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Remembered via provider local, id: /);
  assert.match(
    readFileSync(path.join(dir, "memory", "local-memory.jsonl"), "utf8"),
    /path addressed fact/
  );
});

test("cli: remember with no provider exits non-zero and writes nothing", async (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const identitiesDir = path.join(home, "identities");
  const stateDir = path.join(home, "state");
  const init = runCliProcess(["init", "bare"], home);
  assert.equal(init.status, 0, init.stderr);

  const res = runCliProcess(
    ["remember", "bare", "must not persist", "--identities-dir", identitiesDir, "--state-dir", stateDir],
    home
  );
  assert.notEqual(res.status, 0);
  assert.equal(res.stdout, "");
  assert.match(res.stderr, /PROVIDER_ERROR/);
  assert.match(res.stderr, /未配置 provider/);
  assert.equal(existsSync(path.join(identitiesDir, "bare", "memory")), false);
});

test("cli: remember missing text / blank text → INVALID_ARGS non-zero", async (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const init = runCliProcess(["init", "nova"], home);
  assert.equal(init.status, 0, init.stderr);
  for (const args of [
    ["remember", "nova"],
    ["remember", "nova", "   "],
    ["remember", "nova", "one", "two"]
  ]) {
    const res = runCliProcess(args, home);
    assert.notEqual(res.status, 0, `expected failure for ${JSON.stringify(args)}`);
    assert.match(res.stderr, /INVALID_ARGS/);
  }
});

test("cli: wake --query drives provider recall and --json never echoes it", async (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const dir = path.join(home, "identities", "nova");
  writeIdentity(dir, { uid: TEST_UID, id: "nova", name: "Nova", description: "seed" });
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "local",
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
  writeDirFile(
    dir,
    "wake.json",
    JSON.stringify({
      schema: 1,
      events: { session_start: { include: ["persona", "handoff", "provider"] } }
    })
  );
  // Store a fact whose substring the query will match (local recall is substring).
  const remember = runCliProcess(["remember", dir, "dynamic query marker fact"], home);
  assert.equal(remember.status, 0, remember.stderr);

  // --query drives recall: a query matching the stored fact pulls it in, even
  // though the identity description ("seed") would not.
  const query = "query marker";
  const plain = runCliProcess(["wake", dir, "--dry-run", "--query", query], home);
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /dynamic query marker fact/);

  // --json output must not echo the query text (the query is not part of the
  // WakeResult and is never logged).
  const secret = "SUPERSECRETQUERYX";
  const json = runCliProcess(["wake", dir, "--dry-run", "--query", secret, "--json"], home);
  assert.equal(json.status, 0, json.stderr);
  assert.ok(!json.stdout.includes(secret));
  assert.ok(!json.stderr.includes(secret));
});

test("cli: remember --keywords/--importance with a local provider → MEMORY_FIELD_UNSUPPORTED, zero write", async (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const dir = path.join(home, "identities", "nova");
  writeIdentity(dir, { uid: TEST_UID, id: "nova", name: "Nova" });
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
  const memoryFile = path.join(dir, "memory", "local-memory.jsonl");

  const withKeywords = runCliProcess(
    ["remember", dir, "fact", "--keywords", "alpha,beta"],
    home
  );
  assert.notEqual(withKeywords.status, 0);
  assert.equal(withKeywords.stdout, "");
  assert.match(withKeywords.stderr, /MEMORY_FIELD_UNSUPPORTED/);
  assert.equal(existsSync(memoryFile), false);

  const withImportance = runCliProcess(
    ["remember", dir, "fact", "--importance", "0.9"],
    home
  );
  assert.notEqual(withImportance.status, 0);
  assert.match(withImportance.stderr, /MEMORY_FIELD_UNSUPPORTED/);
  assert.equal(existsSync(memoryFile), false);
});

test("cli: remember invalid --keywords/--importance → INVALID_ARGS, zero write", async (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const dir = path.join(home, "identities", "nova");
  writeIdentity(dir, { uid: TEST_UID, id: "nova", name: "Nova" });
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
  const memoryFile = path.join(dir, "memory", "local-memory.jsonl");

  // 0 keywords after trimming separators; 9/10/11 exceed memory's 8-keyword
  // normalization limit; >20 code points each.
  for (const bad of [
    "",
    ",,,",
    Array.from({ length: 9 }, (_, i) => `k${i}`).join(","),
    Array.from({ length: 10 }, (_, i) => `k${i}`).join(","),
    Array.from({ length: 11 }, (_, i) => `k${i}`).join(","),
    "a".repeat(21)
  ]) {
    const res = runCliProcess(["remember", dir, "fact", "--keywords", bad], home);
    assert.notEqual(res.status, 0, `keywords=${JSON.stringify(bad)}`);
    assert.match(res.stderr, /INVALID_ARGS/);
    assert.equal(existsSync(memoryFile), false);
  }

  // NaN, Infinity, below 0.05, above 1.0.
  for (const bad of ["abc", "Infinity", "0.04", "1.01"]) {
    const res = runCliProcess(["remember", dir, "fact", "--importance", bad], home);
    assert.notEqual(res.status, 0, `importance=${JSON.stringify(bad)}`);
    assert.match(res.stderr, /INVALID_ARGS/);
    assert.equal(existsSync(memoryFile), false);
  }
});

test("cli: remember accepts eight keywords and sends bound metadata to a capable MCP server", (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  const dir = path.join(home, "identities", "nova");
  writeIdentity(dir, { uid: TEST_UID, id: "nova", name: "Nova" });
  const recordPath = path.join(dir, "remember.jsonl");
  const provider = applyProviderTrust(
    {
      type: "mcp",
      command: process.execPath,
      args: [FIXTURE, "normal"],
      trusted: true,
      env: { FIXTURE_REMEMBER_FILE: recordPath },
      tools: {
        recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } },
        remember: {
          tool: "memory_remember",
          args: { text: "$text", keywords: "$keywords", importance: "$importance" }
        }
      }
    },
    true
  );
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, default: "mcp", providers: { mcp: provider } })
  );
  const res = runCliProcess(
    [
      "remember",
      dir,
      "--keywords",
      "k1,k2,k3,k4,k5,k6,k7,k8",
      "--importance",
      "0.9",
      "bound through cli"
    ],
    home
  );
  assert.equal(res.status, 0, res.stderr);
  const calls = readFileSync(recordPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line) as { arguments: Record<string, unknown> });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0]!.arguments, {
    text: "bound through cli",
    keywords: "k1,k2,k3,k4,k5,k6,k7,k8",
    importance: 0.9
  });
});

test("version: --version matches package.json and VERSION, and help lists remember", (t) => {
  const home = makeTempDir();
  t.after(() => rmTemp(home));
  assert.equal(ROOT_PACKAGE.version, "1.5.6");
  assert.equal(VERSION, ROOT_PACKAGE.version);

  const version = runCliProcess(["--version"], home);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), ROOT_PACKAGE.version);

  const help = runCliProcess(["--help"], home);
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /wakefile remember <id\|path>/);
});
