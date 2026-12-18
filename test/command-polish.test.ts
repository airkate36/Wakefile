import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  makeTempDir,
  rmTemp,
  writeIdentity,
  writeDirFile,
  captureOutput,
} from "./helpers.js";
import { run as showRun } from "../src/commands/show.js";
import { run as wakeRun } from "../src/commands/wake.js";
import { run as recallRun } from "../src/commands/recall.js";

test("show: 0-byte handoff is (empty); missing handoff and missing providers.json are (missing)", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeIdentity(dir, { id: "nova", name: "Nova" });

  let { stdout } = await captureOutput(() => showRun([dir]));
  assert.match(stdout, /handoff: handoff\.md \(missing\)/);
  assert.match(stdout, /providers: providers\.json \(missing\)/);

  writeDirFile(dir, "handoff.md", "");
  ({ stdout } = await captureOutput(() => showRun([dir])));
  assert.match(stdout, /handoff: handoff\.md \(empty\)/);
  assert.doesNotMatch(stdout, /handoff: handoff\.md \(missing\)/);
});

test("show: a present providers.json is not marked (missing)", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeIdentity(dir, { id: "nova", name: "Nova" });
  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({ schema: 1, providers: {} })
  );
  const { stdout } = await captureOutput(() => showRun([dir]));
  assert.match(stdout, /providers: providers\.json\n/);
  assert.doesNotMatch(stdout, /providers: providers\.json \(missing\)/);
});

test("wake --dry-run prints a neutral preview notice, not a scary private-content warning", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeIdentity(dir, { id: "nova", name: "Nova" });
  writeDirFile(dir, path.join("persona", "00-base.md"), "You are Nova.");
  const { stderr } = await captureOutput(() => wakeRun([dir, "--dry-run"]));
  assert.match(stderr, /dry-run: preview only; nothing was written\./);
  assert.doesNotMatch(stderr, /output contains private content/);
});

test("recall: no provider exits non-zero; provider configured but no hit exits 0", async (t) => {
  const dir = makeTempDir();
  t.after(() => rmTemp(dir));
  writeIdentity(dir, { id: "nova", name: "Nova" });

  let code: number | void = 0;
  const noProv = await captureOutput(async () => {
    code = await recallRun([dir, "anything"]);
  });
  assert.equal(code, 1);
  assert.equal(noProv.stdout, "");
  assert.match(noProv.stderr, /未配置 provider/);

  writeDirFile(
    dir,
    "providers.json",
    JSON.stringify({
      schema: 1,
      default: "local",
      providers: { local: { type: "local", data_dir: "memory", trusted: true } }
    })
  );
  const miss = await captureOutput(async () => {
    code = await recallRun([dir, "no such memory"]);
  });
  assert.equal(code, 0);
  assert.match(miss.stdout, /No memory matched\./);
  assert.equal(miss.stderr, "");
});
