import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentIdentityError } from "../src/errors.js";
import { recallForWake } from "../src/provider/index.js";
import { applyProviderTrust, providerConfigFingerprint, providerTrustState } from "../src/provider/trust.js";
import { run as trustRun } from "../src/commands/trust.js";

const FIXTURE = fileURLToPath(new URL("./fixtures/mcp-memory-fixture.js", import.meta.url));
const UID = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";

function code(expected: string) {
  return (err: unknown): boolean =>
    err instanceof AgentIdentityError && err.code === expected;
}

function makeHome(t: { after(fn: () => void): void }): string {
  const home = mkdtempSync(join(tmpdir(), "ai-trust-fp-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "identities", "nova"), { recursive: true });
  writeFileSync(
    join(home, "identities", "nova", "identity.json"),
    JSON.stringify({ schema: 1, uid: UID, id: "nova", name: "Nova" }) + "\n"
  );
  const prev = process.env.AGENT_IDENTITY_HOME;
  process.env.AGENT_IDENTITY_HOME = home;
  t.after(() => {
    if (prev === undefined) delete process.env.AGENT_IDENTITY_HOME;
    else process.env.AGENT_IDENTITY_HOME = prev;
  });
  return home;
}

function mcpProvider(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    type: "mcp",
    command: process.execPath,
    args: [FIXTURE, "normal"],
    tools: { recall: { tool: "memory_search", args: { query: "$query", limit: "$limit" } } },
    ...overrides
  };
}

function writeProviders(dir: string, provider: Record<string, unknown>): void {
  writeFileSync(
    join(dir, "providers.json"),
    JSON.stringify({ schema: 1, providers: { mcp: provider } }, null, 2) + "\n"
  );
}

function readProvider(dir: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(join(dir, "providers.json"), "utf8")) as {
    providers: Record<string, Record<string, unknown>>;
  };
  return parsed.providers.mcp!;
}

async function captureLog<T>(fn: () => Promise<T>): Promise<{ result: T; lines: string[] }> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => lines.push(a.join(" "));
  try {
    const result = await fn();
    return { result, lines };
  } finally {
    console.log = orig;
  }
}

test("trust fingerprint: bare trusted:true without fingerprint is rejected and nothing spawns", async (t) => {
  const home = makeHome(t);
  const dir = join(home, "identities", "nova");
  const pidPath = join(home, "spawned.pid");
  writeProviders(dir, mcpProvider({ trusted: true, env: { FIXTURE_PID_FILE: pidPath } }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: UID, query: "deadline" }),
    (err: unknown) => code("PROVIDER_UNTRUSTED")(err) && /trust/.test((err as Error).message)
  );
  assert.equal(existsSync(pidPath), false, "unfingerprinted provider must not be spawned");
});

test("trust fingerprint: trust stamps fingerprint, config edit invalidates, re-trust re-confirms", async (t) => {
  const home = makeHome(t);
  const dir = join(home, "identities", "nova");
  const pidPath = join(home, "spawned.pid");
  writeProviders(dir, mcpProvider({ trusted: false, env: { FIXTURE_PID_FILE: pidPath } }));

  await trustRun(["nova", "mcp"]);
  const stamped = readProvider(dir);
  assert.equal(stamped.trusted, true);
  assert.equal(typeof stamped.trusted_fingerprint, "string");
  assert.match(String(stamped.trusted_fingerprint), /^[0-9a-f]{64}$/);
  assert.equal(providerTrustState(stamped as never), "trusted");

  const ok = await recallForWake({ identityDir: dir, uid: UID, query: "deadline" });
  assert.equal(ok.items.length, 1);
  assert.equal(ok.providerName, "mcp");

  // Tamper with args: trust must no longer cover the new command line.
  rmSync(pidPath, { force: true });
  const edited = readProvider(dir);
  edited.args = [FIXTURE, "normal", "--extra"];
  writeProviders(dir, edited);
  assert.equal(providerTrustState(edited as never), "config_changed");

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: UID, query: "deadline" }),
    (err: unknown) => code("PROVIDER_UNTRUSTED")(err) && /changed/.test((err as Error).message)
  );
  assert.equal(existsSync(pidPath), false, "modified provider must not be spawned");

  const listed = await captureLog(() => trustRun(["nova"]));
  assert.ok(listed.lines.some((l) => l.includes("mcp") && l.includes("untrusted") && l.includes("changed")));

  // Running trust again reviews and stamps the new config.
  await trustRun(["nova", "mcp"]);
  const after = readProvider(dir);
  assert.equal(after.trusted, true);
  assert.notEqual(after.trusted_fingerprint, stamped.trusted_fingerprint);
  const again = await recallForWake({ identityDir: dir, uid: UID, query: "deadline" });
  assert.equal(again.items.length, 1);

  // Toggling off clears the fingerprint too.
  await trustRun(["nova", "mcp"]);
  const off = readProvider(dir);
  assert.equal(off.trusted, false);
  assert.equal(off.trusted_fingerprint, undefined);
});

test("trust fingerprint: changing env/command/tools/timeout all invalidate a trusted config", async (t) => {
  const home = makeHome(t);
  const dir = join(home, "identities", "nova");
  const edits: Array<Record<string, unknown>> = [
    { env: { FIXTURE_DATA: "x" } },
    { command: process.execPath + " " },
    { tools: { recall: { tool: "other_tool", args: { query: "$query" } } } },
    { timeout_ms: 9999 }
  ];
  for (const edit of edits) {
    const provider = mcpProvider({ trusted: false, ...edit });
    applyProviderTrust(provider, true);
    // Stamp was computed for the edited config, so this one is valid...
    writeProviders(dir, provider);
    assert.equal(providerTrustState(readProvider(dir) as never), "trusted");
    // ...until any field is changed after the stamp.
    const tampered = readProvider(dir);
    if ("env" in edit) tampered.env = { FIXTURE_DATA: "y" };
    else if ("command" in edit) tampered.command = process.execPath + "!";
    else if ("tools" in edit) {
      (tampered.tools as { recall: { tool: string } }).recall.tool = "tampered_tool";
    } else tampered.timeout_ms = 1;
    writeProviders(dir, tampered);
    assert.equal(providerTrustState(tampered as never), "config_changed", JSON.stringify(Object.keys(edit)));
    await assert.rejects(
      () => recallForWake({ identityDir: dir, uid: UID, query: "x" }),
      code("PROVIDER_UNTRUSTED")
    );
  }
});

test("trust fingerprint: canonical digest ignores key order and trust fields only", () => {
  const a = mcpProvider({ trusted: true }) as Record<string, unknown>;
  const b: Record<string, unknown> = {
    tools: { recall: { args: { limit: "$limit", query: "$query" }, tool: "memory_search" } },
    args: [FIXTURE, "normal"],
    command: process.execPath,
    type: "mcp"
  };
  assert.equal(providerConfigFingerprint(a as never), providerConfigFingerprint(b as never));
  assert.equal(providerTrustState({ ...b, trusted: true } as never), "config_changed");
  assert.equal(providerTrustState({ ...b, trusted: true, trusted_fingerprint: providerConfigFingerprint(b as never) } as never), "trusted");
  // Array order is meaningful (argv).
  const reordered = { ...b, args: ["normal", FIXTURE] };
  assert.notEqual(providerConfigFingerprint(b as never), providerConfigFingerprint(reordered as never));
});
