import test from "node:test";
import assert from "node:assert/strict";
import { AgentIdentityError } from "../src/errors.js";
import { recallForWake } from "../src/provider/index.js";
import { makeTempDir, rmTemp, writeDirFile } from "./helpers.js";

function code(code: string) {
  return (err: unknown): boolean =>
    err instanceof AgentIdentityError && err.code === code;
}

test("no providers.json → empty result + warning, not an error", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "x" });
  assert.equal(out.items.length, 0);
  assert.equal(out.text, "");
  assert.deepEqual(out.sources, []);
  assert.deepEqual(out.warnings, ["未配置 provider"]);
  assert.equal(out.providerName, undefined);
});

test("empty providers map → empty result + warning", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(dir, "providers.json", JSON.stringify({ schema: 1, providers: {} }));

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "x" });
  assert.deepEqual(out.warnings, ["未配置 provider"]);
  assert.equal(out.providerName, undefined);
});

test("single provider needs no default", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { only: { type: "local", data_dir: "mem" } } })
  );
  writeDirFile(dir, "mem/a.jsonl", JSON.stringify({ text: "hello there" }) + "\n");

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "hello" });
  assert.equal(out.providerName, "only");
  assert.equal(out.items.length, 1);
});

test("multiple providers without default → PROVIDER_DEFAULT_MISSING", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: {
        a: { type: "local" },
        b: { type: "local" }
      }
    })
  );

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("PROVIDER_DEFAULT_MISSING")
  );
});

test("default selects the named provider", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "second",
      providers: {
        first: { type: "local", data_dir: "m1" },
        second: { type: "local", data_dir: "m2" }
      }
    })
  );
  writeDirFile(dir, "m1/a.jsonl", JSON.stringify({ text: "from first" }) + "\n");
  writeDirFile(dir, "m2/a.jsonl", JSON.stringify({ text: "from second" }) + "\n");

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "second" });
  assert.equal(out.providerName, "second");
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]?.text, "from second");
});

test("invalid JSON → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(dir, "providers.json", "{ not json");

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("unsupported schema → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 2, providers: { a: { type: "local" } } })
  );

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("default naming an unknown provider → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "ghost",
      providers: { a: { type: "local" } }
    })
  );

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("providers not an object → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(dir, "providers.json", JSON.stringify({ schema: 1, providers: [] }));

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("local data_dir with `..` escape → SCHEMA_INVALID", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { a: { type: "local", data_dir: "../outside" } } })
  );

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("SCHEMA_INVALID")
  );
});

test("local data_dir absolute → SCHEMA_INVALID", async (t) => {
  const paths = [
    "C:\\abs\\path",
    "C:/abs/path",
    "\\\\server\\share\\memory",
    "\\rooted\\memory",
    "/posix/absolute/memory"
  ];
  for (const dataDir of paths) {
    await t.test(dataDir, async (t) => {
      const dir = makeTempDir();
      t.after(() => rmTemp(dir));
      writeDirFile(
        dir,
        "providers.json",
        JSON.stringify({ schema: 1, providers: { a: { type: "local", data_dir: dataDir } } })
      );

      await assert.rejects(
        () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
        code("SCHEMA_INVALID")
      );
    });
  }
});

test("local isolation other than per-identity-dir → ISOLATION_UNSUPPORTED", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { a: { type: "local", isolation: "none" } } })
  );

  await assert.rejects(
    () => recallForWake({ identityDir: dir, uid: "u1", query: "x" }),
    code("ISOLATION_UNSUPPORTED")
  );
});
