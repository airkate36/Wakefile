/**
 * S2 — `wakefile soul` CLI (show / history / revert), plus the candidate
 * accept -> soul store round-trip exercised through the CLI.
 * Pure unit tests: temp homes under tests/.tmp, no DSH / Client.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { appendSoulVersion } from "../src/soul.js";
import { rmrf, writeFile, writeIdentity } from "./helpers.js";

const CLI = fileURLToPath(new URL("../src/cli.js", import.meta.url));
const REPO_ROOT = path.resolve(path.dirname(CLI), "..", "..");
const TMP_ROOT = path.join(REPO_ROOT, "tests", ".tmp");

function makeTmp(t: { after: (fn: () => void) => void }): string {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "soulcli-"));
  t.after(() => rmrf(dir));
  return dir;
}

/** Identity dir addressable through the CLI: <home>/identities/<id>. */
function makeHome(t: { after: (fn: () => void) => void }): { home: string; dir: string } {
  const home = makeTmp(t);
  const dir = path.join(home, "identities", "nova");
  fs.mkdirSync(dir, { recursive: true });
  writeIdentity(dir, { id: "nova", name: "Nova" });
  return { home, dir };
}

function runCli(home: string, args: string[]) {
  const res = spawnSync(process.execPath, [CLI, ...args], {
    env: { ...process.env, AGENT_IDENTITY_HOME: home },
    encoding: "utf8",
    timeout: 30000,
  });
  return { status: res.status, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
}

test("S2 soul show on an empty soul prints v0", async (t) => {
  const { home } = makeHome(t);
  const r = runCli(home, ["soul", "show", "nova"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "(no soul) v0\n");
});

test("S2 soul show --json on an empty soul returns a stable shape", async (t) => {
  const { home } = makeHome(t);
  const r = runCli(home, ["soul", "show", "nova", "--json"]);
  assert.equal(r.status, 0);
  const obj = JSON.parse(r.stdout);
  assert.equal(obj.identity_id, "nova");
  assert.equal(obj.version, 0);
  assert.equal(obj.at, "");
  assert.deepEqual(obj.entries, []);
});

test("S2 soul show reflects the accepted version, and history records the append", async (t) => {
  const { home, dir } = makeHome(t);
  await appendSoulVersion(dir, {
    id: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11",
    text: "回答先给结论再给理由",
    source: "candidate",
    candidate_id: "0195d0e0-7a5a-7a40-9f42-3e9b0a3c8d11",
    at: "2026-12-18T12:00:00.000Z",
  });

  const show = runCli(home, ["soul", "show", "nova"]);
  assert.equal(show.status, 0);
  assert.match(show.stdout, /^soul v1 at 2026-12-18T12:00:00\.000Z \(1 entries\)\n/);
  assert.match(show.stdout, /回答先给结论再给理由/);

  const hist = runCli(home, ["soul", "history", "nova"]);
  assert.equal(hist.status, 0);
  assert.match(hist.stdout, /v1  2026-12-18T12:00:00\.000Z  accept  author=user/);
  assert.match(hist.stdout, /回答先给结论再给理由/);
});

test("S2 soul history --json returns append-only records", async (t) => {
  const { home, dir } = makeHome(t);
  await appendSoulVersion(dir, {
    id: "e1",
    text: "t1",
    source: "candidate",
    candidate_id: "c1",
    at: "2026-12-18T12:00:00.000Z",
  });
  await appendSoulVersion(dir, {
    id: "e2",
    text: "t2",
    source: "candidate",
    candidate_id: "c2",
    at: "2026-12-18T12:01:00.000Z",
  });
  const r = runCli(home, ["soul", "history", "nova", "--json"]);
  assert.equal(r.status, 0);
  const obj = JSON.parse(r.stdout);
  assert.equal(obj.identity_id, "nova");
  assert.equal(obj.history.length, 2);
  assert.equal(obj.history[0].version, 1);
  assert.equal(obj.history[1].version, 2);
  assert.equal(obj.history[0].action, "accept");
});

test("S2 soul revert restores a prior version and records a revert history line", async (t) => {
  const { home, dir } = makeHome(t);
  await appendSoulVersion(dir, { id: "e1", text: "t1", at: "2026-12-18T12:00:00.000Z" });
  await appendSoulVersion(dir, { id: "e2", text: "t2", at: "2026-12-18T12:01:00.000Z" });

  const r = runCli(home, ["soul", "revert", "nova", "1", "--expect-version", "2", "--reason", "撤销第二条"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, "soul reverted: nova version 3 (restored from v1)\n");

  const show = JSON.parse(runCli(home, ["soul", "show", "nova", "--json"]).stdout);
  assert.equal(show.version, 3);
  assert.deepEqual(show.entries.map((e: { id: string }) => e.id), ["e1"]);

  const hist = JSON.parse(runCli(home, ["soul", "history", "nova", "--json"]).stdout);
  assert.equal(hist.history.length, 3);
  assert.equal(hist.history[2].action, "revert");
  assert.equal(hist.history[2].version, 3);
  assert.equal(hist.history[2].reverted_from, 1);
  assert.equal(hist.history[2].reason, "撤销第二条");
});

test("S2 soul revert --json returns version and restored_from", async (t) => {
  const { home, dir } = makeHome(t);
  await appendSoulVersion(dir, { id: "e1", text: "t1", at: "2026-12-18T12:00:00.000Z" });
  const r = runCli(home, ["soul", "revert", "nova", "0", "--expect-version", "1", "--json"]);
  assert.equal(r.status, 0);
  const obj = JSON.parse(r.stdout);
  assert.equal(obj.identity_id, "nova");
  assert.equal(obj.version, 2);
  assert.equal(obj.restored_from, 0);
  assert.deepEqual(obj.entries, []);
  // entries cleared but the store is still versioned (append-only history)
  const show = JSON.parse(runCli(home, ["soul", "show", "nova", "--json"]).stdout);
  assert.equal(show.version, 2);
  assert.deepEqual(show.entries, []);
});

test("S2 soul revert with a stale --expect-version fails with SOUL_VERSION_CONFLICT and writes nothing", async (t) => {
  const { home, dir } = makeHome(t);
  await appendSoulVersion(dir, { id: "e1", text: "t1", at: "2026-12-18T12:00:00.000Z" });
  const r = runCli(home, ["soul", "revert", "nova", "0", "--expect-version", "3"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^SOUL_VERSION_CONFLICT:/);
  // unchanged
  assert.equal(JSON.parse(runCli(home, ["soul", "show", "nova", "--json"]).stdout).version, 1);
});

test("S2 soul revert without --expect-version is rejected", async (t) => {
  const { home } = makeHome(t);
  const r = runCli(home, ["soul", "revert", "nova", "0"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /--expect-version <n> is required/);
});

test("S2 soul show on a missing identity fails with IDENTITY_MISSING", async (t) => {
  const { home } = makeHome(t);
  const r = runCli(home, ["soul", "show", "ghost"]);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /^IDENTITY_MISSING:/);
});

test("S4 soul migrate --json turns legacy soul/*.md into version 1", async (t) => {
  const { home, dir } = makeHome(t);
  writeFile(
    path.join(dir, "soul", "a.md"),
    "<!-- candidate a | accepted at 2026-12-18T12:00:00.000Z | evidence: 2 quotes (transcript) -->\n回答先给结论\n"
  );
  writeFile(path.join(dir, "soul", "b.md"), "坏头，不该被猜\n");

  const r = runCli(home, ["soul", "migrate", "nova", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const obj = JSON.parse(r.stdout);
  assert.equal(obj.identity_id, "nova");
  assert.equal(obj.dry_run, false);
  assert.equal(obj.version, 1);
  assert.equal(obj.migrated, 1);
  assert.equal(obj.skipped, 1);
  assert.deepEqual(obj.entries.map((e: { id: string }) => e.id), ["a"]);
  assert.equal(obj.entries[0].source, "legacy");
  assert.equal(obj.warnings.length, 1);

  // 旧 md 仍在，store 已版本化
  assert.ok(fs.existsSync(path.join(dir, "soul", "a.md")));
  assert.ok(fs.existsSync(path.join(dir, "soul", "b.md")));
  const show = JSON.parse(runCli(home, ["soul", "show", "nova", "--json"]).stdout);
  assert.equal(show.version, 1);
});

test("S4 soul migrate --dry-run writes nothing and reports a preview", async (t) => {
  const { home, dir } = makeHome(t);
  writeFile(
    path.join(dir, "soul", "a.md"),
    "<!-- candidate a | accepted at 2026-12-18T12:00:00.000Z | evidence: 2 quotes (transcript) -->\n回答先给结论\n"
  );

  const r = runCli(home, ["soul", "migrate", "nova", "--dry-run"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^dry-run: 将迁移 1 条 soul（跳过 0 个坏文件）\n/);
  assert.ok(!fs.existsSync(path.join(dir, "soul", "active.json")));
  assert.ok(!fs.existsSync(path.join(dir, "soul", "history.jsonl")));
});
