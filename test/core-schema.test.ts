import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  makeTempDir,
  rmrf,
  makeIdentityDir,
  writeIdentity,
  writeFile,
  TEST_UID,
  wakeCfg,
} from "./helpers.js";
import { loadIdentity, parseIdentityJson } from "../src/identity.js";
import { runWake, parseWakeJson } from "../src/wake.js";

test("identity.json unknown field rejected", () => {
  assert.throws(
    () =>
      parseIdentityJson(
        JSON.stringify({ schema: 1, uid: TEST_UID, id: "x", name: "X", bogus: 1 })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("identity.json bad schema version rejected", () => {
  assert.throws(
    () =>
      parseIdentityJson(
        JSON.stringify({ schema: 2, uid: TEST_UID, id: "x", name: "X" })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("identity.json bad uid rejected", () => {
  assert.throws(
    () =>
      parseIdentityJson(
        JSON.stringify({ schema: 1, uid: "not-a-uuid", id: "x", name: "X" })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("identity.json bad slug rejected", () => {
  assert.throws(
    () =>
      parseIdentityJson(
        JSON.stringify({ schema: 1, uid: TEST_UID, id: "Bad_Slug", name: "X" })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("identity.json persona must be an array", () => {
  assert.throws(
    () =>
      parseIdentityJson(
        JSON.stringify({ schema: 1, uid: TEST_UID, id: "x", name: "X", persona: "00-base.md" })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("persona path escaping identity dir rejected", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { persona: ["../evil.md"] });
  assert.throws(
    () => loadIdentity(dir),
    (err: { code?: string }) => err.code === "PATH_OUTSIDE_IDENTITY"
  );
  rmrf(root);
});

test("persona absolute path rejected", () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir, { persona: ["/etc/passwd"] });
  assert.throws(
    () => loadIdentity(dir),
    (err: { code?: string }) => err.code === "PATH_OUTSIDE_IDENTITY"
  );
  rmrf(root);
});

test("wake.json unknown field rejected", () => {
  assert.throws(
    () => parseWakeJson(JSON.stringify({ schema: 1, bogus: true })),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("wake.json bad include value rejected", () => {
  assert.throws(
    () =>
      parseWakeJson(
        JSON.stringify({
          schema: 1,
          events: { session_start: { include: ["bogus"] } },
        })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("wake.json bad on_error rejected", () => {
  assert.throws(
    () =>
      parseWakeJson(
        JSON.stringify({ schema: 1, defaults: { on_error: "explode" } })
      ),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
});

test("wake.json max_chars must be a positive integer", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  const cfg = loadIdentity(dir);
  await assert.rejects(
    () =>
      runWake({
        identityDir: dir,
        cfg,
        wakeConfig: wakeCfg({ defaults: { max_chars: -1 } }),
        stateDir: root,
      }),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
  rmrf(root);
});

test("unknown wake event warns, --strict fails", async () => {
  const root = makeTempDir();
  const dir = makeIdentityDir(root);
  writeIdentity(dir);
  writeFile(path.join(dir, "persona", "00-base.md"), "P");
  const cfg = loadIdentity(dir);
  const wc = wakeCfg({
    events: { session_start: {}, after_compaction: {} },
  });
  const r = await runWake({ identityDir: dir, cfg, wakeConfig: wc, stateDir: root });
  assert.ok(r.warnings.some((w) => w.includes("UNKNOWN_EVENT")));
  await assert.rejects(
    () =>
      runWake({ identityDir: dir, cfg, wakeConfig: wc, stateDir: root, strict: true }),
    (err: { code?: string }) => err.code === "SCHEMA_INVALID"
  );
  rmrf(root);
});
