import test from "node:test";
import assert from "node:assert/strict";
import { recallForWake } from "../src/provider/index.js";
import { makeTempDir, rmTemp, writeDirFile } from "./helpers.js";

test("local: recalls matching lines with case-insensitive substring", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      providers: { local: { type: "local", data_dir: "memory" } }
    })
  );
  writeDirFile(
    dir,
    "memory/notes.jsonl",
    [
      JSON.stringify({ id: "1", text: "user prefers concise answers" }),
      JSON.stringify({ id: "2", text: "Project DEADLINE is Friday" }),
      JSON.stringify({ id: "3", text: "likes coffee" })
    ].join("\n") + "\n"
  );

  const out = await recallForWake({
    identityDir: dir,
    uid: "u1",
    query: "deadline"
  });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]?.id, "2");
  assert.equal(out.items[0]?.text, "Project DEADLINE is Friday");
  assert.equal(out.text, "Project DEADLINE is Friday");
  assert.deepEqual(out.sources, ["memory/notes.jsonl"]);
  assert.equal(out.providerName, "local");
  assert.deepEqual(out.warnings, []);
});

test("local: limit caps the number of returned items", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { local: { type: "local" } } })
  );
  const lines = Array.from({ length: 10 }, (_, i) =>
    JSON.stringify({ id: String(i), text: `memory note number ${i}` })
  );
  writeDirFile(dir, "memory/m.jsonl", lines.join("\n") + "\n");

  const out = await recallForWake({
    identityDir: dir,
    uid: "u1",
    query: "memory",
    limit: 3
  });
  assert.equal(out.items.length, 3);
  assert.equal(out.items[0]?.id, "0");
  assert.equal(out.items[2]?.id, "2");
});

test("local: default data_dir is `memory`", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { local: { type: "local" } } })
  );
  writeDirFile(dir, "memory/a.jsonl", JSON.stringify({ text: "hello world" }) + "\n");

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "hello" });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]?.text, "hello world");
});

test("local: malformed and non-text lines are skipped", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { local: { type: "local" } } })
  );
  writeDirFile(
    dir,
    "memory/a.jsonl",
    [
      "not-valid-json",
      JSON.stringify({ text: "" }),
      JSON.stringify(42),
      JSON.stringify({ id: "ok", text: "a valid note" })
    ].join("\n") + "\n"
  );

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "valid" });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]?.id, "ok");
});

test("local: empty query matches everything up to limit", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { local: { type: "local" } } })
  );
  writeDirFile(
    dir,
    "memory/a.jsonl",
    [
      JSON.stringify({ text: "alpha" }),
      JSON.stringify({ text: "beta" })
    ].join("\n") + "\n"
  );

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "", limit: 1 });
  assert.equal(out.items.length, 1);
});

test("local: missing memory directory yields no items", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { local: { type: "local" } } })
  );

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "x" });
  assert.equal(out.items.length, 0);
  assert.equal(out.text, "");
});

test("local: item source is a relative path, never absolute", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: { local: { type: "local" } } })
  );
  writeDirFile(dir, "memory/a.jsonl", JSON.stringify({ text: "keep me" }) + "\n");

  const out = await recallForWake({ identityDir: dir, uid: "u1", query: "keep" });
  assert.equal(out.items.length, 1);
  assert.equal(out.sources.length, 1);
  assert.ok(!out.sources[0]!.includes(":\\"));
  assert.ok(!out.sources[0]!.startsWith("/"));
});
