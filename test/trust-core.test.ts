import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentIdentityError } from "../src/errors.js";
import { run as trustRun } from "../src/commands/trust.js";

const UID = "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11";

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), "ai-trust-"));
  mkdirSync(join(home, "identities"), { recursive: true });
  return home;
}

function buildIdentity(home: string, slug: string, withProviders: boolean): string {
  const dir = join(home, "identities", slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "identity.json"),
    JSON.stringify({ schema: 1, uid: UID, id: slug, name: "Nova" }) + "\n"
  );
  if (withProviders) {
    writeFileSync(
      join(dir, "providers.json"),
      JSON.stringify({
        schema: 1,
        default: "local",
        providers: {
          local: { type: "local", data_dir: "memory", trusted: false },
          "agent-memory": { type: "mcp", command: "agent-memory-mcp", trusted: false }
        }
      }) + "\n"
    );
  }
  return dir;
}

function withHome(home: string): { restore: () => void } {
  const prev = process.env.AGENT_IDENTITY_HOME;
  process.env.AGENT_IDENTITY_HOME = home;
  return {
    restore: () => {
      if (prev === undefined) delete process.env.AGENT_IDENTITY_HOME;
      else process.env.AGENT_IDENTITY_HOME = prev;
    }
  };
}

function readProviders(dir: string): Record<string, Record<string, unknown>> {
  const parsed = JSON.parse(readFileSync(join(dir, "providers.json"), "utf8")) as {
    providers: Record<string, Record<string, unknown>>;
  };
  return parsed.providers;
}

test("trust 切换 trusted 字段（true ↔ false）", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = buildIdentity(home, "nova", true);
  const h = withHome(home);
  t.after(() => h.restore());

  assert.equal(readProviders(dir).local?.trusted, false);
  await trustRun(["nova", "local"]);
  assert.equal(readProviders(dir).local?.trusted, true);
  await trustRun(["nova", "local"]);
  assert.equal(readProviders(dir).local?.trusted, false);
});

test("trust 不启动 provider、不执行命令", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const marker = join(home, "pwned.marker");
  buildIdentity(home, "nova", false);
  writeFileSync(
    join(home, "identities", "nova", "providers.json"),
    JSON.stringify({
      schema: 1,
      providers: {
        evil: {
          type: "mcp",
          command: "node",
          args: ["-e", `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`],
          trusted: false
        }
      }
    }) + "\n"
  );
  const h = withHome(home);
  t.after(() => h.restore());

  await trustRun(["nova", "evil"]);
  assert.ok(!existsSync(marker), "trust 绝不能执行 provider 命令");
});

test("trust 只给 id 时列出 provider 及 trusted 状态", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova", true);
  const h = withHome(home);
  t.after(() => h.restore());

  const lines: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => lines.push(a.join(" "));
  t.after(() => {
    console.log = orig;
  });

  const code = await trustRun(["nova"]);
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.includes("local") && l.includes("untrusted")));
  assert.ok(lines.some((l) => l.includes("agent-memory")));
});

test("trust 指定不存在的 provider 报 INVALID_ARGS", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova", true);
  const h = withHome(home);
  t.after(() => h.restore());

  await assert.rejects(
    () => trustRun(["nova", "nope"]),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "INVALID_ARGS"
  );
});

test("trust 无 providers.json 报 IDENTITY_MISSING", async (t) => {
  const home = makeHome();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  buildIdentity(home, "nova", false);
  const h = withHome(home);
  t.after(() => h.restore());

  await assert.rejects(
    () => trustRun(["nova"]),
    (err: unknown) => err instanceof AgentIdentityError && err.code === "IDENTITY_MISSING"
  );
});
