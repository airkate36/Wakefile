import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  makeTempDir,
  rmrf,
  captureOutput,
} from "./helpers.js";
import { run as initRun } from "../src/commands/init.js";
import { run as listRun } from "../src/commands/list.js";
import { run as showRun } from "../src/commands/show.js";
import { loadIdentity, listIdentities } from "../src/identity.js";

const UUIDV7_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function withHome(root: string, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.AGENT_IDENTITY_HOME;
  process.env.AGENT_IDENTITY_HOME = root;
  return fn().finally(() => {
    process.env.AGENT_IDENTITY_HOME = prev;
  });
}

test("init generates identity.json + persona/00-base.md + handoff.md", async () => {
  const root = makeTempDir();
  await withHome(root, async () => {
    await initRun(["demo"]);
    const dir = path.join(root, "identities", "demo");
    assert.ok(fs.existsSync(path.join(dir, "identity.json")));
    assert.ok(fs.existsSync(path.join(dir, "persona", "00-base.md")));
    assert.ok(fs.existsSync(path.join(dir, "handoff.md")));
    const cfg = loadIdentity(dir);
    assert.equal(cfg.id, "demo");
    assert.equal(cfg.name, "demo");
    assert.match(cfg.uid, UUIDV7_RE);
    assert.ok(cfg.created_at);
  });
  rmrf(root);
});

test("init --dir writes to an explicit path", async () => {
  const root = makeTempDir();
  const custom = path.join(root, "custom");
  await initRun(["demo", "--dir", custom]);
  assert.ok(fs.existsSync(path.join(custom, "identity.json")));
  assert.equal(loadIdentity(custom).id, "demo");
  rmrf(root);
});

test("init rejects an invalid slug", async () => {
  await assert.rejects(
    () => initRun(["Bad_Slug"]),
    (err: { code?: string }) => err.code === "INVALID_ARGS"
  );
});

test("init refuses to overwrite an existing identity", async () => {
  const root = makeTempDir();
  await withHome(root, async () => {
    await initRun(["demo"]);
    await assert.rejects(
      () => initRun(["demo"]),
      (err: { code?: string }) => err.code === "IDENTITY_ID_CONFLICT"
    );
  });
  rmrf(root);
});

test("list returns sorted slugs and prints one per line", async () => {
  const root = makeTempDir();
  await withHome(root, async () => {
    await initRun(["zeta"]);
    await initRun(["alpha"]);
    assert.deepEqual(listIdentities(path.join(root, "identities")), [
      "alpha",
      "zeta",
    ]);
    const { stdout } = await captureOutput(() => listRun([]));
    assert.deepEqual(stdout.trim().split("\n"), ["alpha", "zeta"]);
  });
  rmrf(root);
});

test("show prints uid/id/name", async () => {
  const root = makeTempDir();
  await withHome(root, async () => {
    await initRun(["nova"]);
    const { stdout } = await captureOutput(() => showRun(["nova"]));
    assert.match(stdout, /id: nova/);
    assert.match(stdout, /name: nova/);
    assert.match(stdout, /uid: [0-9a-f-]{36}/);
  });
  rmrf(root);
});
